// Per-day history: the sampler and flush (port of storage/history_logger.cpp),
// the read side (stream_file in storage/history_api.c) and the energy totals by
// mode (storage/history_totals.c).
//
// Every series -- the home, each room, each radiator -- is sampled on one tick,
// so slot i means the same instant in every file of a day and the series join on
// index alone. The interval can change only at local midnight, so a day's slot
// arithmetic stays true; before the logger starts it applies at once.

import {
  FIELDS,
  H,
  KIND_HOME,
  KIND_RADIATOR,
  KIND_ROOM,
  fieldCount,
  type CacheStore,
  type DefrostTotals,
  type EnergyPair,
  type HistoryStore,
  type SeriesDay,
  type SeriesKind,
  type Totals,
} from '../storage/index.js'
import type { HomeLive } from './home.js'
import { clockIsSet, dayStart, localDate, nowUnix, today } from '../util/time.js'
import { log } from '../util/log.js'

export const HISTORY_INTERVAL_DEFAULT_S = 5
export const HISTORY_INTERVAL_MIN_S = 1
export const HISTORY_INTERVAL_MAX_S = 3600
export const FLUSH_INTERVAL_MS = 60_000
export const DEFAULT_POINTS = 500
export const MAX_POINTS = 2000

const I16_MAX = 32767
const I16_NULL = -32768
const U16_NULL = 65535

/** Narrow to int16 with the firmware's sentinel reserved. */
export function clampI16(v: number): number {
  v = Math.trunc(v)
  if (v > I16_MAX) return I16_MAX
  if (v <= I16_NULL) return I16_NULL + 1
  return v
}

export function clampU16(v: number): number {
  v = Math.trunc(v)
  if (v < 0) return 0
  if (v >= U16_NULL) return U16_NULL - 1
  return v
}

/** The heat pump's and the price's readings the home record keeps (this port only); each null without a reading. */
export interface HomeExtras {
  /** 0.01 degC. */
  heatingSetpoint?: number | null
  dhwSetpoint?: number | null
  dhwTemperature?: number | null
  /** WaterHeaterHeatSourceBitmap. */
  dhwHeatDemand?: number | null
  /** mW. */
  heatPumpPower?: number | null
  /** 0.0001 of the currency per tariff unit. */
  priceE4?: number | null
}

/** rec_home_t from the home's live readings (build_record), then this port's columns. */
export function homeRow(h: HomeLive, x: HomeExtras = {}): (number | null)[] {
  const r: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
  if (h.heatMeterPower !== null) r[H.heatPowerW] = clampI16(h.heatMeterPower / 1000)
  if (h.electricalPower !== null) r[H.elecPowerW] = clampI16(h.electricalPower / 1000)
  if (h.heatMeterFlowTemperature !== null) r[H.flowTempC100] = clampI16(h.heatMeterFlowTemperature)
  if (h.heatMeterReturnTemperature !== null) r[H.returnTempC100] = clampI16(h.heatMeterReturnTemperature)
  if (h.heatMeterFlow !== null) r[H.flowLph] = clampU16(h.heatMeterFlow)
  if (h.outdoorTemperature !== null) r[H.outdoorTempC100] = clampI16(h.outdoorTemperature)
  if (h.averageInternalTemperature !== null) r[H.averageInternalTempC100] = clampI16(h.averageInternalTemperature)
  if (h.cop !== null) r[H.copX100] = clampI16(h.cop)
  if (h.dhwRunning !== null) r[H.dhwRunning] = h.dhwRunning ? 1 : 0
  if (h.heatingRunning !== null) r[H.heatingRunning] = h.heatingRunning ? 1 : 0
  if (h.electricalVoltage !== null) r[H.elecVoltageDv] = clampU16(h.electricalVoltage / 100)
  if (h.electricalCurrent !== null) r[H.elecCurrentCa] = clampU16(h.electricalCurrent / 10)
  if (h.outdoorHumidity !== null) r[H.outdoorHumidityC100] = clampI16(h.outdoorHumidity)
  // Null with no defrost endpoint, so a day without the flag reads as unknown, not "no defrosts".
  if (h.defrosting !== null) r[H.defrosting] = h.defrosting ? 1 : 0
  const set = (field: number, v: number | null | undefined) => {
    if (v !== null && v !== undefined && Number.isFinite(v)) r[field] = Math.trunc(v)
  }
  set(H.heatingSetpointC100, x.heatingSetpoint)
  set(H.dhwSetpointC100, x.dhwSetpoint)
  set(H.dhwTempC100, x.dhwTemperature)
  set(H.dhwHeatDemand, x.dhwHeatDemand)
  set(H.heatPumpPowerW, x.heatPumpPower === null || x.heatPumpPower === undefined ? null : x.heatPumpPower / 1000)
  set(H.priceE4, x.priceE4)
  return r
}

/**
 * rec_room_t: the measurement and the target it was set to, then (this port
 * only) the room's UFH input; other derived figures are replayed at read time
 * (domain/derived.ts).
 */
export const roomRow = (temp: number | null, target: number | null = null, ufhInput: number | null = null): (number | null)[] => [
  temp === null ? null : clampI16(temp),
  null,
  target === null ? null : clampI16(target),
  null,
  ufhInput === null ? null : clampU16(ufhInput),
]

/** rec_radiator_t, then (this port only) a manifold's calibrated flow. */
export const radiatorRow = (flow: number | null, ret: number | null, ufhFlow: number | null = null): (number | null)[] => [
  flow === null ? null : clampI16(flow),
  ret === null ? null : clampI16(ret),
  null,
  null,
  ufhFlow === null ? null : clampU16(ufhFlow),
]

export interface Sources {
  home(): HomeLive
  /** The heat pump's and price's readings for the home record. */
  homeExtras?(): HomeExtras
  /** [roomId, temperature, target, UFH input] for every room; temperature null when it has no sensor or no reading. */
  rooms(): [number, number | null, number | null, (number | null)?][]
  /** [radiatorId, flow, return, UFH flow] for every radiator. */
  radiators(): [number, number | null, number | null, (number | null)?][]
}

/** One series' record from a tick: what is appended to its day file. */
export interface SampledRecord {
  kind: SeriesKind
  id: number
  row: (number | null)[]
}

interface Pending {
  kind: SeriesKind
  id: number
  baseTs: number
  ts: number
  row: (number | null)[]
}

export class HistoryLogger {
  #interval = HISTORY_INTERVAL_DEFAULT_S
  #pendingInterval = HISTORY_INTERVAL_DEFAULT_S
  #activeDayBase = 0
  #started = false
  #pending: Pending[] = []
  #sampleTimer: NodeJS.Timeout | undefined
  #flushTimer: NodeJS.Timeout | undefined
  #flushing: Promise<void> = Promise.resolve()
  /** Run after each flush (subscription log, totals backfill). */
  afterFlush: (() => Promise<void>)[] = []
  /** Run on each tick that records, with the tick's time and length (the heat balance). */
  onSample: ((now: number, seconds: number) => void)[] = []
  /** Run on each tick that records, with every series' record (the InfluxDB export). */
  onRecord: ((now: number, records: SampledRecord[]) => void)[] = []
  #flushedUntil = 0

  constructor(
    private store: HistoryStore,
    private sources: Sources,
  ) {}

  /** The configured interval (applies from the next local midnight). */
  get interval(): number {
    return this.#pendingInterval
  }

  /** The interval today's files are being written at. */
  get activeInterval(): number {
    return this.#interval
  }

  /**
   * The newest sample this process has written to the day files; 0 before the
   * first flush. Every sample at or before it is readable from the store.
   */
  get flushedUntil(): number {
    return this.#flushedUntil
  }

  setInterval(seconds: number): void {
    const s = Math.min(HISTORY_INTERVAL_MAX_S, Math.max(HISTORY_INTERVAL_MIN_S, Math.trunc(seconds)))
    if (s === this.#pendingInterval) return
    this.#pendingInterval = s
    if (!this.#started) this.#interval = s
    else log.info('history', `History interval will change to ${s} s at midnight (now ${this.#interval} s)`)
  }

  start(): void {
    if (this.#started) return
    this.#started = true
    this.#arm()
    this.#flushTimer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS)
  }

  async stop(): Promise<void> {
    clearInterval(this.#sampleTimer)
    clearInterval(this.#flushTimer)
    this.#sampleTimer = this.#flushTimer = undefined
    this.#started = false
    await this.flush()
  }

  #arm(): void {
    clearInterval(this.#sampleTimer)
    this.#sampleTimer = setInterval(() => this.sample(), this.#interval * 1000)
  }

  /** One tick: a record for the home, each room and each radiator. */
  sample(now: number = nowUnix()): void {
    // Before the clock is set every dated file would be wrong.
    if (!clockIsSet()) return
    const date = localDate(now)
    const baseTs = dayStart(date)
    if (baseTs !== this.#activeDayBase) {
      this.#activeDayBase = baseTs
      if (this.#interval !== this.#pendingInterval) {
        this.#interval = this.#pendingInterval
        if (this.#started) this.#arm()
      }
    }
    const records: SampledRecord[] = []
    const push = (kind: SeriesKind, id: number, row: (number | null)[]) => {
      this.#pending.push({ kind, id, baseTs, ts: now, row })
      records.push({ kind, id, row })
    }
    push(KIND_HOME, 0, homeRow(this.sources.home(), this.sources.homeExtras?.()))
    for (const [id, t, target, ufh] of this.sources.rooms()) push(KIND_ROOM, id, roomRow(t, target, ufh ?? null))
    for (const [id, f, r, ufh] of this.sources.radiators()) push(KIND_RADIATOR, id, radiatorRow(f, r, ufh ?? null))
    for (const fn of this.onSample) fn(now, this.#interval)
    for (const fn of this.onRecord) {
      try {
        fn(now, records)
      } catch (e) {
        log.warn('history', `Record listener failed: ${(e as Error).message}`)
      }
    }
  }

  /** Write what has been sampled; each (series, day) is one append. */
  flush(): Promise<void> {
    this.#flushing = this.#flushing.then(async () => {
      const batch = this.#pending
      this.#pending = []
      const groups = new Map<string, Pending[]>()
      for (const p of batch) {
        const k = `${p.kind}/${p.id}/${p.baseTs}`
        const g = groups.get(k)
        if (g) g.push(p)
        else groups.set(k, [p])
      }
      for (const g of groups.values()) {
        const { kind, id, baseTs } = g[0]
        try {
          await this.store.appendSamples(
            kind,
            id,
            localDate(baseTs),
            { kind, interval: this.#interval, baseTs },
            g.map(p => ({ ts: p.ts, row: p.row })),
          )
        } catch (e) {
          log.warn('history', `History write failed for kind ${kind} id ${id}: ${(e as Error).message}`)
        }
      }
      for (const p of batch) if (p.ts > this.#flushedUntil) this.#flushedUntil = p.ts
      for (const fn of this.afterFlush) {
        try {
          await fn()
        } catch (e) {
          log.warn('history', `After-flush task failed: ${(e as Error).message}`)
        }
      }
    })
    return this.#flushing
  }
}

// ---- totals (history_totals.c) ------------------------------------------------------

export const emptyTotals = (): Totals => ({
  overall: { heatWs: 0, elecWs: 0 },
  heating: { heatWs: 0, elecWs: 0 },
  hotWater: { heatWs: 0, elecWs: 0 },
})

/** history_totals_add: a missing mode is "not in that mode", leaving the slot in overall only. */
export function totalsAdd(t: Totals, row: (number | null)[], interval: number): void {
  const heat = row[H.heatPowerW]
  const elec = row[H.elecPowerW]
  const mode = row[H.dhwRunning] === 1 ? t.hotWater : row[H.heatingRunning] === 1 ? t.heating : null
  if (heat !== null) {
    const ws = heat * interval
    t.overall.heatWs += ws
    if (mode) mode.heatWs += ws
  }
  if (elec !== null) {
    const ws = elec * interval
    t.overall.elecWs += ws
    if (mode) mode.elecWs += ws
  }
}

export const emptyDefrost = (): DefrostTotals => ({
  knownSlots: 0,
  defrostSlots: 0,
  seconds: 0,
  events: 0,
  inDefrost: false,
  heatWs: 0,
  elecWs: 0,
})

/**
 * history_defrost_add: a slot with the flag null is unknown and leaves the
 * defrost state as it was, so an unrecorded slot inside a defrost does not
 * split it in two.
 */
export function defrostAdd(d: DefrostTotals, row: (number | null)[], interval: number): void {
  const flag = row[H.defrosting]
  if (flag === null || flag === undefined) return
  d.knownSlots++
  if (flag !== 1) {
    d.inDefrost = false
    return
  }
  if (!d.inDefrost) d.events++
  d.inDefrost = true
  d.defrostSlots++
  d.seconds += interval
  const heat = row[H.heatPowerW]
  const elec = row[H.elecPowerW]
  if (heat !== null && heat !== undefined) d.heatWs += heat * interval
  if (elec !== null && elec !== undefined) d.elecWs += elec * interval
}

export function defrostAccumulate(into: DefrostTotals, from: DefrostTotals): void {
  into.knownSlots += from.knownSlots
  into.defrostSlots += from.defrostSlots
  into.seconds += from.seconds
  into.events += from.events
  into.heatWs += from.heatWs
  into.elecWs += from.elecWs
}

/** The defrost object of /api/history and the totals: null while no slot recorded the flag. */
export function defrostJson(d: DefrostTotals): { heatWh: number; electricalWh: number; minutes: number; count: number } | null {
  if (d.knownSlots === 0) return null
  return { heatWh: round(d.heatWs / 3600, 1), electricalWh: round(d.elecWs / 3600, 1), minutes: round(d.seconds / 60, 1), count: d.events }
}

export function totalsAccumulate(into: Totals, from: Totals): void {
  for (const k of ['overall', 'heating', 'hotWater'] as const) {
    into[k].heatWs += from[k].heatWs
    into[k].elecWs += from[k].elecWs
  }
}

export function scanDay(day: SeriesDay): Totals & { defrost: DefrostTotals } {
  const t = { ...emptyTotals(), defrost: emptyDefrost() }
  for (const row of day.rows) {
    totalsAdd(t, row, day.interval)
    defrostAdd(t.defrost, row, day.interval)
  }
  return t
}

const round = (v: number, dp: number) => Number(v.toFixed(dp))

/** format_energy */
export function energyJson(p: EnergyPair): { heatWh: number; electricalWh: number; cop: number | null } {
  const heatWh = p.heatWs / 3600
  const elecWh = p.elecWs / 3600
  return { heatWh: round(heatWh, 1), electricalWh: round(elecWh, 1), cop: elecWh > 0 ? round(heatWh / elecWh, 2) : null }
}

/** 2: days carry the defrost figures (firmware TASK-41), so a version 1 cache is rebuilt. */
const TOTALS_VERSION = 2

/**
 * Energy totals of every completed day, cached so GET /api/history/totals does
 * not re-read months of files; today is always scanned live.
 */
export class HistoryTotals {
  constructor(
    private history: HistoryStore,
    private cache: CacheStore,
  ) {}

  /** Summarise any completed day not yet in the cache. */
  async backfill(): Promise<void> {
    if (!clockIsSet()) return
    const c = (await this.cache.getTotals()) ?? { version: TOTALS_VERSION, days: {} }
    if (c.version !== TOTALS_VERSION) c.days = {}
    const now = today()
    let added = 0
    for (const date of await this.history.listDates(KIND_HOME, 0)) {
      if (date >= now || c.days[date]) continue
      const day = await this.history.readDay(KIND_HOME, 0, date)
      if (!day) continue
      c.days[date] = scanDay(day)
      added++
    }
    if (added) await this.cache.putTotals({ version: TOTALS_VERSION, days: c.days })
  }

  /** Drop the cache (after an import replaced days). */
  async invalidate(): Promise<void> {
    await this.cache.putTotals({ version: TOTALS_VERSION, days: {} })
  }

  async json(): Promise<Record<string, unknown>> {
    const sum = emptyTotals()
    const defrost = emptyDefrost()
    let defrostDays = 0
    const addDay = (t: Totals & { defrost?: DefrostTotals }) => {
      totalsAccumulate(sum, t)
      if (t.defrost && t.defrost.knownSlots > 0) {
        defrostAccumulate(defrost, t.defrost)
        defrostDays++
      }
    }
    const c = await this.cache.getTotals()
    const now = clockIsSet() ? today() : ''
    const dates = Object.keys(c?.version === TOTALS_VERSION ? c.days : {})
      .filter(d => d !== now)
      .sort()
    for (const d of dates) addDay(c!.days[d])
    let days = dates.length
    let from = dates[0] ?? ''
    if (now) {
      const day = await this.history.readDay(KIND_HOME, 0, now)
      if (day) {
        addDay(scanDay(day))
        if (days === 0) from = now
        days++
      }
    }
    if (days === 0) return { storage: 'ok', days: 0 }
    return {
      storage: 'ok',
      from,
      to: now || from,
      days,
      overall: energyJson(sum.overall),
      heating: energyJson(sum.heating),
      hotWater: energyJson(sum.hotWater),
      // Over the days that recorded the flag; null when none did.
      defrost: defrostDays ? { days: defrostDays, ...defrostJson(defrost)! } : null,
    }
  }
}

// ---- read side (stream_file) -----------------------------------------------------------

/** `points` query: absent or invalid -> default; 0 -> every slot; capped at MAX_POINTS. */
export function requestedPoints(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_POINTS
  if (raw === '0') return 0
  const p = parseInt(raw, 10)
  if (!(p > 0)) return DEFAULT_POINTS
  return p > MAX_POINTS ? MAX_POINTS : p
}

/**
 * A day as the API returns it: bucket means over `stride` slots (null slots
 * ignored; an all-null bucket is null, so a chart draws a gap), and for the home
 * the energy integrated over every slot, so totals do not depend on resolution.
 */
export function dayJson(day: SeriesDay | null, points: number): Record<string, unknown> {
  if (!day) return { storage: 'ok', points: [], reason: 'no data for that day' }
  const fields = fieldCount(day.kind)
  const slots = day.rows.length
  const stride = points > 0 && slots > points ? Math.ceil(slots / points) : 1
  const out: (number | null)[][] = []
  const energy = new Array(fields).fill(0)
  const totals = emptyTotals()
  const defrost = emptyDefrost()
  for (let base = 0; base < slots; base += stride) {
    const sum = new Array(fields).fill(0)
    const n = new Array(fields).fill(0)
    for (let s = base; s < Math.min(base + stride, slots); s++) {
      const row = day.rows[s]
      for (let f = 0; f < fields; f++) {
        const v = row[f]
        if (v === null || v === undefined) continue
        sum[f] += v
        n[f]++
        energy[f] += v * day.interval
      }
      if (day.kind === KIND_HOME) {
        totalsAdd(totals, row, day.interval)
        defrostAdd(defrost, row, day.interval)
      }
    }
    out.push([day.baseTs + base * day.interval, ...sum.map((v, f) => (n[f] ? Math.trunc(v / n[f]) : null))])
  }
  const body: Record<string, unknown> = {
    storage: 'ok',
    kind: day.kind,
    interval: day.interval,
    baseTs: day.baseTs,
    slots,
    stride,
    fields: FIELDS[day.kind],
    points: out,
  }
  if (day.kind === KIND_HOME) {
    const heatWh = energy[0] / 3600
    const elecWh = energy[1] / 3600
    body.energyWh = { heat: round(heatWh, 1), electrical: round(elecWh, 1) }
    body.cop = elecWh > 0 ? round(heatWh / elecWh, 2) : null
    body.modes = { heating: energyJson(totals.heating), hotWater: energyJson(totals.hotWater) }
    body.defrost = defrostJson(defrost)
  }
  return body
}
