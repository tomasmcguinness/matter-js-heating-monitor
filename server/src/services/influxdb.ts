// The InfluxDB export. The firmware has no counterpart (README, "Differences
// from the firmware").
//
// InfluxDB is sent the history as it is recorded: every series' record on every
// history tick, in plain units, through the v2 write API (InfluxDB 2, and 1.8
// and 3 through their v2 compatibility endpoints):
//
//   heating_home                                   heat_output_w, electrical_input_w, flow_temp_c, ...
//   heating_room,room=<name>,room_id=<id>          temperature_c, target_temp_c
//   heating_radiator,radiator=<name>,radiator_id=<id>  flow_temp_c, return_temp_c
//
// Live points also carry the figures worked out from the readings and not
// recorded in the history (emitter output, heat input, heat loss; see
// homeLiveFields and friends). Points read back from the files lack them, so
// those fields cover only the stretches sent live. Writing a file point over a
// live one keeps them: InfluxDB merges a point's fields.
//   heating_weather                                temperature_c, wind_speed_ms, solar_radiation_wm2, ... (Open-Meteo)
//   heating_sun                                    sunrise, sunset, daylight_s: one point per local day, at its midnight
//
// A missing reading is left out of its line, and a record with no reading at
// all is not sent. Flags (heating, hot water, defrost) are integers 0/1 so they
// average into a duty fraction; everything else is a float.
//
// What has been written is a cursor, saved with the settings: every sample at
// or before `exportedUntil` is in InfluxDB. Live records queue in memory and
// are written every few seconds. Anything the queue cannot supply -- after a
// restart, an outage long enough to overflow it, a period with the export
// turned off, or a backfill, which only moves the cursor back -- is read from
// the history day files, one local day at a time, before the queue is drained.
// Writing a point again overwrites it, so a re-sent stretch does no harm.
//
// The weather series has a cursor of its own and is only ever read from its
// files: its samples carry the weather model's times, which can be behind the
// history's, and a weather backfill writes days long behind both cursors.

import { gzipSync } from 'node:zlib'
import {
  H,
  KIND_HOME,
  KIND_RADIATOR,
  KIND_ROOM,
  KIND_WEATHER,
  R,
  type ConfigStore,
  type HistoryStore,
  type InfluxDbCursor,
  type InfluxDbSettings,
  type SeriesKind,
} from '../storage/index.js'
import type { HomeLive } from '../domain/home.js'
import type { RadiatorLive, RoomLive } from '../domain/rooms.js'
import { homeRow, type SampledRecord } from '../domain/history.js'
import { WEATHER_FIELDS } from '../domain/weather.js'
import { sunTimes, type SunTimes } from '../domain/sun.js'
import { addDays, clockIsSet, dayStart, isValidDate, localDate, nowUnix } from '../util/time.js'
import { log } from '../util/log.js'

export const DEFAULT_INFLUXDB: InfluxDbSettings = {
  enabled: false,
  url: 'http://localhost:8086',
  org: '',
  bucket: 'heating',
  token: '',
}

const PUMP_MS = 10_000
const BATCH_LINES = 5000
/** About three hours of a large house at 5 s; past this the queue is dropped and the files fill in. */
const QUEUE_MAX_LINES = 200_000
const BACKOFF_MIN_MS = 5000
const BACKOFF_MAX_MS = 300_000
const CURSOR_SAVE_MS = 60_000
const HTTP_TIMEOUT_MS = 30_000
const RESPONSE_MAX = 200

export const MEASUREMENT_HOME = 'heating_home'
export const MEASUREMENT_ROOM = 'heating_room'
export const MEASUREMENT_RADIATOR = 'heating_radiator'
export const MEASUREMENT_WEATHER = 'heating_weather'
export const MEASUREMENT_SUN = 'heating_sun'

interface FieldDef {
  /** Position in the history record. */
  field: number
  name: string
  /** stored value / divisor = value in the field's unit. */
  divisor: number
  /** Written as an integer 0/1. */
  flag?: boolean
}

/** Named as the MCP series are. */
const HOME_FIELDS: readonly FieldDef[] = [
  { field: H.heatPowerW, name: 'heat_output_w', divisor: 1 },
  { field: H.elecPowerW, name: 'electrical_input_w', divisor: 1 },
  { field: H.flowTempC100, name: 'flow_temp_c', divisor: 100 },
  { field: H.returnTempC100, name: 'return_temp_c', divisor: 100 },
  { field: H.flowLph, name: 'flow_rate_lph', divisor: 1 },
  { field: H.outdoorTempC100, name: 'outdoor_temp_c', divisor: 100 },
  { field: H.outdoorHumidityC100, name: 'outdoor_humidity_pct', divisor: 100 },
  { field: H.averageInternalTempC100, name: 'indoor_temp_c', divisor: 100 },
  { field: H.copX100, name: 'cop', divisor: 100 },
  { field: H.elecVoltageDv, name: 'voltage_v', divisor: 10 },
  { field: H.elecCurrentCa, name: 'current_a', divisor: 100 },
  { field: H.heatingRunning, name: 'heating_running', divisor: 1, flag: true },
  { field: H.dhwRunning, name: 'dhw_running', divisor: 1, flag: true },
  { field: H.defrosting, name: 'defrosting', divisor: 1, flag: true },
]
const ROOM_FIELDS: readonly FieldDef[] = [
  { field: R.currentTempC100, name: 'temperature_c', divisor: 100 },
  { field: R.targetTempC100, name: 'target_temp_c', divisor: 100 },
]
const RADIATOR_FIELDS: readonly FieldDef[] = [
  { field: 0, name: 'flow_temp_c', divisor: 100 },
  { field: 1, name: 'return_temp_c', divisor: 100 },
]

/** Line protocol tag value: commas, equals signs and spaces escaped; no backslashes or line breaks. */
const escapeTag = (v: string) => v.replace(/[\r\n]+/g, ' ').replace(/\\/g, '/').replace(/([,= ])/g, '\\$1')

/** Figures worked out live, by field name, in plain units; an absent figure is left out. */
export type LiveFields = Record<string, number>

/**
 * The home's emitter totals and heat loss, as /api/home gives them. The totals
 * add up what is known: an emitter with no reading is left out of them.
 * `radiatorOutputs` are the radiators' outputs (not the manifolds').
 */
export function homeLiveFields(h: HomeLive, radiatorOutputs: (number | null)[], anyRoomMeasured: boolean): LiveFields {
  const f: LiveFields = {}
  const radiators = radiatorOutputs.some(o => o !== null) ? h.totalRadiatorOutput : null
  if (radiators !== null) f.radiator_output_w = radiators
  if (h.totalUfhOutput !== null) f.ufh_output_w = h.totalUfhOutput
  if (radiators !== null || h.totalUfhOutput !== null) f.emitter_output_w = (radiators ?? 0) + (h.totalUfhOutput ?? 0)
  if (h.ufhUnassignedOutput !== null) f.ufh_unassigned_w = h.ufhUnassignedOutput
  if (h.outdoorTemperature !== null) {
    f.predicted_heat_loss_w = h.totalPredictedHeatLossAtCurrentTemperature
    if (anyRoomMeasured) f.measured_heat_loss_w = h.totalMeasuredHeatLossAtCurrentTemperature
  }
  return f
}

/** A room's heat input (as /api/rooms) and its heat loss at its current temperature. */
export function roomLiveFields(l: RoomLive, radiatorOutputs: (number | null)[]): LiveFields {
  const f: LiveFields = {}
  const known = radiatorOutputs.filter((o): o is number => o !== null)
  const radiators = known.length ? known.reduce((a, b) => a + b, 0) : null
  if (radiators !== null) f.radiator_input_w = radiators
  if (l.ufhInput !== null) f.ufh_input_w = l.ufhInput
  if (radiators !== null || l.ufhInput !== null) f.heat_input_w = (radiators ?? 0) + (l.ufhInput ?? 0)
  const hl = l.heatLoss
  if (hl.hasPredicted && l.currentTemperature !== null) f.predicted_heat_loss_w = hl.predictedAtCurrent
  if (hl.hasMeasured) {
    f.measured_heat_loss_w = hl.measuredAtCurrent
    f.measured_w_per_k = hl.measuredPerDegree
  }
  return f
}

/** A radiator's or manifold's output, and a manifold's flow. */
export function radiatorLiveFields(l: RadiatorLive): LiveFields {
  const f: LiveFields = {}
  if (l.heatOutput !== null) f.output_w = l.heatOutput
  if (l.ufhFlowLph !== null) f.ufh_flow_lph = l.ufhFlowLph
  return f
}

/** One record as a line of line protocol at unix second `ts`, or null when it holds no reading. */
export function lineFor(
  kind: SeriesKind,
  id: number,
  name: string | null,
  ts: number,
  row: (number | null)[],
  live?: LiveFields | null,
): string | null {
  let head: string
  let defs: readonly FieldDef[]
  const nameTag = (key: string) => (name && name.trim() ? `,${key}=${escapeTag(name.trim())}` : '')
  if (kind === KIND_HOME) {
    head = MEASUREMENT_HOME
    defs = HOME_FIELDS
  } else if (kind === KIND_ROOM) {
    head = `${MEASUREMENT_ROOM}${nameTag('room')},room_id=${id}`
    defs = ROOM_FIELDS
  } else if (kind === KIND_RADIATOR) {
    head = `${MEASUREMENT_RADIATOR}${nameTag('radiator')},radiator_id=${id}`
    defs = RADIATOR_FIELDS
  } else {
    head = MEASUREMENT_WEATHER
    defs = WEATHER_FIELDS
  }
  const fields: string[] = []
  for (const d of defs) {
    const v = row[d.field]
    if (v === null || v === undefined) continue
    fields.push(d.flag ? `${d.name}=${v ? 1 : 0}i` : `${d.name}=${v / d.divisor}`)
  }
  for (const [k, v] of Object.entries(live ?? {})) if (Number.isFinite(v)) fields.push(`${k}=${v}`)
  return fields.length ? `${head} ${fields.join(',')} ${ts}` : null
}

/** A local day's sunrise and sunset, at its midnight. */
export function sunLineFor(dayStartTs: number, t: SunTimes): string {
  const fields = [`daylight_s=${t.daylightS}i`]
  if (t.sunrise !== null) fields.unshift(`sunrise=${t.sunrise}i`)
  if (t.sunset !== null) fields.push(`sunset=${t.sunset}i`)
  return `${MEASUREMENT_SUN} ${fields.join(',')} ${dayStartTs}`
}

export function validInfluxDb(c: InfluxDbSettings): boolean {
  return /^https?:\/\/[^\s]+$/.test(c.url) && c.bucket.trim() !== '' && !/[\r\n]/.test(c.bucket + c.org)
}

export interface InfluxDbResult {
  success: boolean
  http_status: number
  response: string
}

export interface InfluxDbSources {
  history: HistoryStore
  /** The history logger's newest written sample (HistoryLogger.flushedUntil). */
  flushedUntil(): number
  /** The history interval today's files are written at. */
  interval(): number
  /** A room's or radiator's current name, for its tag. */
  name(kind: SeriesKind, id: number): string | null
  home(): HomeLive
  /** The figures worked out live for a series (homeLiveFields and friends), or null. */
  live?(kind: SeriesKind, id: number): LiveFields | null
  /** The weather location, for the sun's daily times. */
  weatherLocation(): { latitude: number; longitude: number } | null
}

type Outcome = 'ok' | 'rejected' | 'failed'

export class InfluxDbExporter {
  #config: InfluxDbSettings = { ...DEFAULT_INFLUXDB }
  #cursor = 0
  #weatherCursor = 0
  /** Weather files may hold samples after the weather cursor. */
  #weatherDirty = true
  #cursorSavedAt = 0
  #queue: { ts: number; lines: string[] }[] = []
  #queuedLines = 0
  /** Read the files from the cursor before draining the queue. */
  #catchUp = true
  #timer: NodeJS.Timeout | undefined
  #wake: NodeJS.Timeout | undefined
  #pumping: Promise<void> | null = null
  #generation = 0
  #backoffMs = 0
  #retryAt = 0
  #testing = false
  #status = {
    lastSuccess: 0,
    lastError: null as (InfluxDbResult & { time: number }) | null,
    writesOk: 0,
    writesFailed: 0,
    pointsWritten: 0,
    /** Points InfluxDB refused as malformed (HTTP 400/422); skipped, not retried. */
    rejected: 0,
    /** Queue overflows; the points were then read back from the files. */
    overflows: 0,
  }

  constructor(
    private store: ConfigStore,
    private sources: InfluxDbSources,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async load(): Promise<void> {
    const s = await this.store.getSettings<InfluxDbSettings>('influxdb')
    if (s) this.#config = { ...DEFAULT_INFLUXDB, ...s }
    const c = await this.store.getSettings<InfluxDbCursor>('influxdb-cursor')
    if (c && Number.isFinite(c.exportedUntil)) this.#cursor = c.exportedUntil
    if (c && Number.isFinite(c.weatherExportedUntil)) this.#weatherCursor = c.weatherExportedUntil!
  }

  get exportedUntil(): number {
    return this.#cursor
  }

  get weatherExportedUntil(): number {
    return this.#weatherCursor
  }

  /** The configuration without the token. */
  configJson(): Record<string, unknown> {
    const c = this.#config
    return { enabled: c.enabled, url: c.url, org: c.org, bucket: c.bucket, token_set: c.token !== '' }
  }

  /** Absent fields are kept; an empty token keeps the stored one and clearToken removes it. Returns false if invalid. */
  async update(patch: Partial<InfluxDbSettings>, clearToken = false): Promise<boolean> {
    const next = { ...this.#config }
    if (patch.url !== undefined) next.url = patch.url.trim()
    if (patch.org !== undefined) next.org = patch.org.trim()
    if (patch.bucket !== undefined) next.bucket = patch.bucket.trim()
    if (patch.token) next.token = patch.token
    if (clearToken) next.token = ''
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (!validInfluxDb(next)) return false
    this.#config = next
    await this.store.putSettings('influxdb', next)
    // The first time on, the export starts from now; older days are a backfill.
    if (next.enabled && this.#cursor === 0 && clockIsSet()) {
      if (this.#weatherCursor === 0) this.#weatherCursor = nowUnix()
      await this.#saveCursor(nowUnix())
    }
    this.#apply()
    return true
  }

  statusJson(): Record<string, unknown> {
    const s = this.#status
    return {
      exported_until: this.#cursor || null,
      weather_exported_until: this.#weatherCursor || null,
      catching_up: this.#active() && this.#catchUp,
      queued: this.#queuedLines,
      last_success: s.lastSuccess || null,
      last_error: s.lastError,
      writes_ok: s.writesOk,
      writes_failed: s.writesFailed,
      points_written: s.pointsWritten,
      rejected: s.rejected,
      overflows: s.overflows,
      measurements: [MEASUREMENT_HOME, MEASUREMENT_ROOM, MEASUREMENT_RADIATOR, MEASUREMENT_WEATHER, MEASUREMENT_SUN],
    }
  }

  start(): void {
    this.#apply()
  }

  async stop(): Promise<void> {
    this.#halt()
    await this.#pumping
    if (this.#cursor) await this.#saveCursor(this.#cursor)
  }

  #halt(): void {
    this.#generation++
    clearInterval(this.#timer)
    clearTimeout(this.#wake)
    this.#timer = this.#wake = undefined
  }

  #active(): boolean {
    const c = this.#config
    return c.enabled && c.url !== '' && c.bucket !== ''
  }

  #apply(): void {
    this.#halt()
    // Whatever was queued is read back from the files.
    this.#queue = []
    this.#queuedLines = 0
    this.#catchUp = true
    this.#weatherDirty = true
    this.#backoffMs = 0
    this.#retryAt = 0
    if (!this.#active()) return
    if (this.#cursor === 0 && clockIsSet()) this.#cursor = nowUnix()
    if (this.#weatherCursor === 0 && clockIsSet()) this.#weatherCursor = nowUnix()
    this.#timer = setInterval(() => this.kick(), PUMP_MS)
    log.info('influxdb', `Writing history to ${this.#config.url}, bucket ${this.#config.bucket}`)
    this.kick()
  }

  /** HistoryLogger.onRecord: queue a tick's records. */
  record(now: number, records: SampledRecord[]): void {
    if (!this.#active()) return
    const lines: string[] = []
    for (const r of records) {
      const name = r.kind === KIND_HOME ? null : this.sources.name(r.kind, r.id)
      const line = lineFor(r.kind, r.id, name, now, r.row, this.sources.live?.(r.kind, r.id))
      if (line) lines.push(line)
    }
    if (!lines.length) return
    this.#queue.push({ ts: now, lines })
    this.#queuedLines += lines.length
    if (this.#queuedLines > QUEUE_MAX_LINES) {
      this.#queue = []
      this.#queuedLines = 0
      this.#catchUp = true
      this.#status.overflows++
      log.warn('influxdb', 'Write queue overflowed; the backlog will be read from the history files')
    }
  }

  /**
   * POST /api/influxdb/backfill: write the history again from the start of
   * `from` (a local date; the earliest day recorded when absent). The cursor
   * only ever moves back here, so nothing after it is skipped.
   */
  async backfill(from?: string): Promise<{ ok: true; from: string | null } | { ok: false; reason: string }> {
    if (!this.#active()) return { ok: false, reason: 'The InfluxDB export is not enabled' }
    if (from !== undefined && !isValidDate(from)) return { ok: false, reason: 'The date must be YYYY-MM-DD' }
    const start = from ?? (await this.#datesWithData())[0]
    if (!start) return { ok: true, from: null }
    const cursor = dayStart(start) - 1
    if (cursor < this.#weatherCursor) this.#weatherCursor = cursor
    if (cursor < this.#cursor) await this.#saveCursor(cursor)
    else await this.#saveCursor(this.#cursor)
    this.#catchUp = true
    this.#weatherDirty = true
    this.#retryAt = 0
    log.info('influxdb', `Backfilling from ${start}`)
    this.kick()
    return { ok: true, from: start }
  }

  /** The weather service appended samples. */
  kickWeather(): Promise<void> {
    this.#weatherDirty = true
    return this.kick()
  }

  /** The weather service wrote whole days from `date`: send them, moving only the weather cursor back. */
  async rewindWeather(date: string): Promise<void> {
    if (!isValidDate(date)) return
    const cursor = dayStart(date) - 1
    if (cursor < this.#weatherCursor) {
      this.#weatherCursor = cursor
      if (this.#cursor) await this.#saveCursor(this.#cursor)
    }
    await this.kickWeather()
  }

  /** Run the writer now unless it is running or backing off. Resolves when this run is done. */
  kick(): Promise<void> {
    if (this.#pumping) return this.#pumping
    if (!this.#active() || Date.now() < this.#retryAt) return Promise.resolve()
    const generation = this.#generation
    this.#pumping = (async () => {
      try {
        for (;;) {
          if (generation !== this.#generation) return
          let step: 'more' | 'idle' | 'wait' | 'failed'
          if (this.#weatherDirty) {
            this.#weatherDirty = false
            if (!(await this.#fillWeather(generation))) this.#weatherDirty = true
            step = this.#weatherDirty ? 'failed' : 'more'
          } else {
            step = await this.#step(generation)
          }
          if (step === 'more') continue
          if (step === 'failed') {
            this.#backoffMs = this.#backoffMs ? Math.min(this.#backoffMs * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS
            this.#retryAt = Date.now() + this.#backoffMs
            clearTimeout(this.#wake)
            this.#wake = setTimeout(() => void this.kick(), this.#backoffMs)
          } else {
            this.#backoffMs = 0
          }
          return
        }
      } catch (e) {
        log.warn('influxdb', `Export failed: ${(e as Error).message}`)
      } finally {
        this.#pumping = null
        // Weather that arrived while this run was finishing.
        if (this.#weatherDirty && generation === this.#generation) setImmediate(() => void this.kick())
      }
    })()
    return this.#pumping
  }

  async #step(generation: number): Promise<'more' | 'idle' | 'wait' | 'failed'> {
    const fileEnd = this.sources.flushedUntil()
    const head = this.#queue[0]?.ts
    const gap = head !== undefined && head - this.#cursor > 2 * this.sources.interval()
    if (this.#catchUp || gap) {
      // The files must hold everything before the queue's first record. They do
      // once that record has been flushed (within a minute).
      if (head === undefined ? fileEnd === 0 : fileEnd < head) return 'wait'
      const target = head === undefined ? fileEnd : head - 1
      if (target > this.#cursor) return (await this.#fillOneDay(target, generation)) ? 'more' : 'failed'
      this.#catchUp = false
    }

    while (this.#queue.length && this.#queue[0].ts <= this.#cursor) this.#dequeue()
    if (!this.#queue.length) return 'idle'
    let n = 0
    let lines: string[] = []
    while (n < this.#queue.length && (lines.length === 0 || lines.length + this.#queue[n].lines.length <= BATCH_LINES)) {
      lines = lines.concat(this.#queue[n].lines)
      n++
    }
    const last = this.#queue[n - 1].ts
    if ((await this.#write(lines)) === 'failed') return 'failed'
    if (generation !== this.#generation) return 'idle'
    // The queue may have been dropped meanwhile; only take what was sent.
    while (this.#queue.length && this.#queue[0].ts <= last) this.#dequeue()
    if (last > this.#cursor) {
      this.#cursor = last
      if (Date.now() - this.#cursorSavedAt >= CURSOR_SAVE_MS) await this.#saveCursor(last)
    }
    return this.#queue.length ? 'more' : 'idle'
  }

  #dequeue(): void {
    const e = this.#queue.shift()
    if (e) this.#queuedLines -= e.lines.length
  }

  /** Every local date with a history file of any series, ascending. */
  async #datesWithData(): Promise<string[]> {
    const h = this.sources.history
    const all = new Set(await h.listDates(KIND_HOME, 0))
    for (const kind of [KIND_ROOM, KIND_RADIATOR] as const) {
      for (const id of await h.listIds(kind)) for (const d of await h.listDates(kind, id)) all.add(d)
    }
    return [...all].sort()
  }

  /** Write the files' samples after the cursor, up to `target` or the end of the first day with any. */
  async #fillOneDay(target: number, generation: number): Promise<boolean> {
    const from = this.#cursor + 1
    const date = (await this.#datesWithData()).find(d => d >= localDate(from))
    if (!date || date > localDate(target)) {
      await this.#saveCursor(target)
      return true
    }
    const upTo = Math.min(target, dayStart(addDays(date, 1)) - 1)
    const h = this.sources.history
    const series: [SeriesKind, number][] = [[KIND_HOME, 0]]
    for (const kind of [KIND_ROOM, KIND_RADIATOR] as const) for (const id of await h.listIds(kind)) series.push([kind, id])
    for (const [kind, id] of series) {
      const day = await h.readDay(kind, id, date)
      if (!day) continue
      const name = kind === KIND_HOME ? null : this.sources.name(kind, id)
      let lines: string[] = []
      for (let i = 0; i < day.rows.length; i++) {
        const ts = day.baseTs + i * day.interval
        if (ts < from || ts > upTo) continue
        const line = lineFor(kind, id, name, ts, day.rows[i])
        if (!line) continue
        lines.push(line)
        if (lines.length >= BATCH_LINES) {
          if ((await this.#write(lines)) === 'failed') return false
          if (generation !== this.#generation) return true
          lines = []
        }
      }
      if (lines.length && (await this.#write(lines)) === 'failed') return false
      if (generation !== this.#generation) return true
    }
    await this.#saveCursor(upTo)
    return true
  }

  /** Write the weather files' samples after the weather cursor, with each new day's sun times. */
  async #fillWeather(generation: number): Promise<boolean> {
    const h = this.sources.history
    const from = this.#weatherCursor + 1
    const dates = (await h.listDates(KIND_WEATHER, 0)).filter(d => d >= localDate(from))
    const loc = this.sources.weatherLocation()
    for (const date of dates) {
      const day = await h.readDay(KIND_WEATHER, 0, date)
      if (!day) continue
      const lines: string[] = []
      const start = dayStart(date)
      if (loc && start >= from) lines.push(sunLineFor(start, sunTimes(date, loc.latitude, loc.longitude)))
      let last = 0
      for (let i = 0; i < day.rows.length; i++) {
        const ts = day.baseTs + i * day.interval
        if (ts < from) continue
        const line = lineFor(KIND_WEATHER, 0, null, ts, day.rows[i])
        if (!line) continue
        lines.push(line)
        last = ts
      }
      for (let i = 0; i < lines.length; i += BATCH_LINES) {
        if ((await this.#write(lines.slice(i, i + BATCH_LINES))) === 'failed') return false
        if (generation !== this.#generation) return true
      }
      if (last > this.#weatherCursor) this.#weatherCursor = last
    }
    if (dates.length) await this.#saveCursor(this.#cursor)
    return true
  }

  async #saveCursor(ts: number): Promise<void> {
    this.#cursor = ts
    this.#cursorSavedAt = Date.now()
    try {
      const cursor: InfluxDbCursor = { exportedUntil: ts, weatherExportedUntil: this.#weatherCursor }
      await this.store.putSettings('influxdb-cursor', cursor)
    } catch (e) {
      log.warn('influxdb', `Could not save the export position: ${(e as Error).message}`)
    }
  }

  async #write(lines: string[]): Promise<Outcome> {
    const result = await this.#post(lines)
    const now = nowUnix()
    if (result.success) {
      this.#status.writesOk++
      this.#status.pointsWritten += lines.length
      this.#status.lastSuccess = now
      return 'ok'
    }
    this.#status.writesFailed++
    this.#status.lastError = { time: now, ...result }
    // Malformed data is refused for good; retrying it would stop the export.
    if (result.http_status === 400 || result.http_status === 422) {
      this.#status.rejected += lines.length
      log.warn('influxdb', `InfluxDB refused ${lines.length} points (HTTP ${result.http_status}): ${result.response}`)
      return 'rejected'
    }
    // The token is never logged.
    log.warn('influxdb', `Write failed (HTTP ${result.http_status}): ${result.response}`)
    return 'failed'
  }

  async #post(lines: string[]): Promise<InfluxDbResult> {
    const c = this.#config
    const params = new URLSearchParams({ bucket: c.bucket, precision: 's' })
    if (c.org) params.set('org', c.org)
    const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Encoding': 'gzip' }
    if (c.token) headers.Authorization = `Token ${c.token}`
    try {
      const res = await this.fetchImpl(`${c.url.replace(/\/+$/, '')}/api/v2/write?${params}`, {
        method: 'POST',
        headers,
        body: gzipSync(lines.join('\n')),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      const text = (await res.text()).slice(0, RESPONSE_MAX)
      return { success: res.status === 204 || res.status === 200, http_status: res.status, response: text }
    } catch (e) {
      return { success: false, http_status: 0, response: (e as Error).message.slice(0, RESPONSE_MAX) }
    }
  }

  /**
   * POST /api/influxdb/test: write the home's current readings once, even while
   * disabled, so the settings can be checked first. `sent` false means nothing was sent.
   */
  async test(): Promise<{ sent: boolean; result: InfluxDbResult }> {
    const fail = (response: string) => ({ sent: false, result: { success: false, http_status: 0, response } })
    if (this.#testing) return fail('A test is already in progress')
    if (!clockIsSet()) return fail('The clock has not been set yet')
    const ts = nowUnix()
    const line = lineFor(KIND_HOME, 0, null, ts, homeRow(this.sources.home()), this.sources.live?.(KIND_HOME, 0))
    if (!line) return fail('There are no readings to send')
    this.#testing = true
    try {
      const result = await this.#post([line])
      if (result.success) this.#status.lastSuccess = ts
      else this.#status.lastError = { time: ts, ...result }
      return { sent: true, result }
    } finally {
      this.#testing = false
    }
  }
}
