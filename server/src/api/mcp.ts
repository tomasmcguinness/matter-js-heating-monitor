// MCP server at /mcp: a port of firmware/main/mcp/mcp_server.c. Read-only
// tools over the recorded history -- list_series, get_series,
// summarise_cycles, compare_periods and list_rooms -- with the firmware's tool
// definitions (mcpTools.json, copied from mcp_tools.json), limits, error
// wording and result shapes.
//
// Like the firmware it is hand-rolled stateless JSON-RPC over Streamable HTTP
// rather than an SDK: each POST is one request answered with one JSON body, a
// notification gets 202, and GET is 405 as there is no server-to-client stream.
// Tool results are one text item holding JSON written with the firmware's
// number formatting (fixed decimals), so the two read the same.

import { isUfhManifold } from '../domain/ufh.js'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Monitor } from '../monitor.js'
import { VERSION } from '../monitor.js'
import { KIND_HOME, KIND_RADIATOR, KIND_ROOM, H, type SeriesDay, type SeriesKind } from '../storage/index.js'
import { CycleDetector, cycleModeName, type CycleOptions, type CycleRun, type CycleSample, type CycleSummary } from '../domain/cycles.js'
import { MCP_HARD_MAX_POINTS, MCP_SERIES, formatTime, instanceSeriesIds, parseTime, planInterval, resolveSeries, type SeriesRef } from '../domain/series.js'
import { deriveTick, fieldsOf, type Layout, type Row, type Tick } from '../domain/derived.js'
import { addDays, dayStart, localDate } from '../util/time.js'
import TOOLS from './mcpTools.json' with { type: 'json' }

const SERVER_NAME = 'heating-monitor'
const PROTOCOL_VERSION = '2025-06-18'
const KNOWN_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_BODY_BYTES = 8192
const MAX_RANGE_DAYS = 31
/** Each room or radiator is a file per day; this caps how many one call reads. */
const MAX_INSTANCE_DAYS = 124
const MAX_SERIES = 16
const MAX_RUNS = 4096
const DEFAULT_ON_THRESHOLD_W = 300
const DEFAULT_MIN_GAP_S = 120
const DEFAULT_MIN_RUN_S = 60
const DEFAULT_RATED_OUTPUT_W = 8000
const LOCAL_ZONE_PLACEHOLDER = '{{LOCAL_ZONE}}'

const INSTRUCTIONS =
  "Read-only access to a home heat pump monitor's recorded history: heat and electrical power, flow, return, " +
  'outdoor and indoor temperatures, outdoor humidity, flow rate and operating mode, sampled every few seconds, plus each ' +
  "room's temperature and each radiator's flow and return, and series derived from them: temperature differences, " +
  "radiator and UFH output, each room's heat input and heat loss, and the electricity cost. Use summarise_cycles for cycling and COP questions " +
  'and compare_periods for before/after comparisons; get_series is for plotting or inspecting a stretch ' +
  'directly; list_rooms names the rooms and radiators.'

type Id = string | number
type Args = Record<string, unknown>

/** A JSON-RPC result whose text is the tool's output. */
interface ToolOutput {
  text: string
  isError?: boolean
}
const toolError = (text: string): ToolOutput => ({ text, isError: true })

/** printf("%.*f") or null. */
const num = (v: number | null | undefined, decimals: number) => (v === null || v === undefined ? 'null' : v.toFixed(decimals))
const str = (s: string) => JSON.stringify(s)

class ArgError extends Error {}

export function registerMcp(app: FastifyInstance, monitor: Monitor): void {
  const store = monitor.storage.history
  const localZone = () => monitor.time.activeZone
  const zoneError = () =>
    `This device only knows the timezones ${localZone()} and UTC. For any other zone, pass start and end with an explicit offset such as 2026-10-08T06:00:00+02:00.`

  // ---- reading the day files ------------------------------------------------------

  /**
   * Calls `cb` for every recorded slot of one series with start <= ts < end,
   * in time order, across as many day files as the range touches. Days written
   * before a zone change have the old zone's boundaries, so one day further
   * each way is looked at, and time never goes backwards, which drops overlap.
   */
  async function scanSeries(
    kind: SeriesKind,
    inst: number,
    start: number,
    end: number,
    cb: (ts: number, interval: number, row: (number | null)[]) => void,
  ): Promise<{ files: number; samples: number }> {
    const stats = { files: 0, samples: 0 }
    let nextTs = start
    for (let date = localDate(start > 86400 ? start - 86400 : start); dayStart(date) < end + 86400; date = addDays(date, 1)) {
      const day = await store.readDay(kind, inst, date)
      if (!day || day.interval <= 0) continue
      stats.files++
      let slot = nextTs > day.baseTs ? Math.ceil((nextTs - day.baseTs) / day.interval) : 0
      for (; slot < day.rows.length; slot++) {
        const ts = day.baseTs + slot * day.interval
        if (ts >= end) break
        cb(ts, day.interval, day.rows[slot])
        stats.samples++
        nextTs = ts + 1
      }
    }
    return stats
  }

  /**
   * Calls `cb` for every recorded slot of any of `sources` with start <= ts <
   * end, in time order, with every source's record at that slot (scanSeries
   * across several series, for the derived ones).
   */
  async function scanTicks(
    sources: { kind: SeriesKind; inst: number }[],
    start: number,
    end: number,
    cb: (ts: number, tick: Tick) => void,
  ): Promise<number> {
    let files = 0
    let nextTs = start
    for (let date = localDate(start > 86400 ? start - 86400 : start); dayStart(date) < end + 86400; date = addDays(date, 1)) {
      const days: { kind: SeriesKind; inst: number; day: SeriesDay }[] = []
      for (const src of sources) {
        const day = await store.readDay(src.kind, src.inst, date)
        if (!day || day.interval <= 0) continue
        files++
        days.push({ ...src, day })
      }
      const times = new Set<number>()
      for (const { day } of days) {
        let slot = nextTs > day.baseTs ? Math.ceil((nextTs - day.baseTs) / day.interval) : 0
        for (; slot < day.rows.length; slot++) {
          const ts = day.baseTs + slot * day.interval
          if (ts >= end) break
          times.add(ts)
        }
      }
      for (const ts of [...times].sort((a, b) => a - b)) {
        const tick: Tick = { home: null, rooms: new Map(), radiators: new Map() }
        for (const { kind, inst, day } of days) {
          const i = (ts - day.baseTs) / day.interval
          const row: Row | undefined = Number.isInteger(i) && i >= 0 ? day.rows[i] : undefined
          if (!row) continue
          if (kind === KIND_HOME) tick.home = row
          else if (kind === KIND_ROOM) tick.rooms.set(inst, row)
          else if (kind === KIND_RADIATOR) tick.radiators.set(inst, row)
        }
        cb(ts, tick)
        nextTs = ts + 1
      }
    }
    return files
  }

  /**
   * What the derived series in `refs` are worked out from: the series to read
   * and the rooms and emitters to work them out against. A home total needs
   * them all; a room its radiators and the manifolds it shares; a radiator its
   * room; every one the home's record, for the heating state.
   */
  function derivedNeeds(refs: SeriesRef[]): { sources: { kind: SeriesKind; inst: number }[]; layout: Layout } {
    const rooms = new Set<number>()
    const radiators = new Set<number>()
    const allRooms = monitor.rooms.all
    const allRadiators = monitor.radiators.all
    for (const r of refs) {
      if (r.kind === KIND_HOME) {
        if (r.needsAll) {
          for (const x of allRooms) rooms.add(x.roomId)
          for (const x of allRadiators) radiators.add(x.radiatorId)
        }
      } else if (r.kind === KIND_ROOM) {
        rooms.add(r.inst)
        const room = allRooms.find(x => x.roomId === r.inst)
        for (const id of room?.radiatorIds ?? []) radiators.add(id)
        for (const share of room?.ufhShares ?? []) radiators.add(share.emitterId)
      } else if (r.kind === KIND_RADIATOR) {
        radiators.add(r.inst)
        if (r.derived) {
          const room = allRooms.find(x => x.radiatorIds.includes(r.inst))
          if (room) rooms.add(room.roomId)
        }
      }
    }
    const sources: { kind: SeriesKind; inst: number }[] = [{ kind: KIND_HOME, inst: 0 }]
    for (const id of rooms) sources.push({ kind: KIND_ROOM, inst: id })
    for (const id of radiators) sources.push({ kind: KIND_RADIATOR, inst: id })
    return {
      sources,
      layout: { rooms: allRooms.filter(x => rooms.has(x.roomId)), radiators: allRadiators.filter(x => radiators.has(x.radiatorId)) },
    }
  }

  /** The sampling interval of the first home day file in a range, or 0. */
  async function nativeInterval(start: number, end: number): Promise<number> {
    for (let date = localDate(start); dayStart(date) < end; date = addDays(date, 1)) {
      const day = await store.readDay(KIND_HOME, 0, date)
      if (day) return day.interval
    }
    return 0
  }

  // ---- arguments ------------------------------------------------------------------

  /** true for UTC, false for the local zone. */
  function zoneArg(args: Args): boolean {
    const zone = args.timezone
    if (zone === undefined || zone === null) return false
    if (zone === localZone()) return false
    if (zone === 'UTC' || zone === 'Etc/UTC') return true
    throw new ArgError(zoneError())
  }

  function rangeArg(from: Args, utc: boolean): [number, number] {
    if (typeof from.start !== 'string' || typeof from.end !== 'string') throw new ArgError('`start` and `end` are required, as ISO 8601 strings.')
    const start = parseTime(from.start, utc)
    const end = parseTime(from.end, utc)
    if (start === undefined || end === undefined) {
      throw new ArgError('`start` and `end` must be ISO 8601 timestamps, e.g. 2026-10-08T06:00 or 2026-10-08T06:00:00+01:00.')
    }
    if (end <= start) throw new ArgError('`end` must be after `start`.')
    if (end - start > MAX_RANGE_DAYS * 86400) {
      throw new ArgError('That range is longer than 31 days, the most one call may cover. Split it into shorter ranges.')
    }
    return [start, end]
  }

  /** An optional number in [min, max]; undefined if present but not one. */
  function numberArg(args: Args, name: string, min: number, max: number, fallback: number): number | undefined {
    const v = args[name]
    if (v === undefined || v === null) return fallback
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return undefined
    return v
  }

  function cycleOptionsArg(args: Args): CycleOptions {
    const on = numberArg(args, 'on_threshold_w', 1, 32000, DEFAULT_ON_THRESHOLD_W)
    const gap = numberArg(args, 'min_gap_seconds', 0, 86400, DEFAULT_MIN_GAP_S)
    const run = numberArg(args, 'min_run_seconds', 0, 86400, DEFAULT_MIN_RUN_S)
    const rated = numberArg(args, 'rated_output_w', 1, 1000000, DEFAULT_RATED_OUTPUT_W)
    if (on === undefined || gap === undefined || run === undefined || rated === undefined) {
      throw new ArgError(
        'on_threshold_w, min_gap_seconds, min_run_seconds and rated_output_w must be numbers: watts above zero, and seconds of zero or more.',
      )
    }
    return { onThresholdW: Math.trunc(on), minGapS: Math.trunc(gap), minRunS: Math.trunc(run), ratedOutputW: Math.trunc(rated) }
  }

  // ---- list_series ----------------------------------------------------------------

  async function listSeries(): Promise<ToolOutput> {
    const dates = await store.listDates(KIND_HOME, 0)
    let interval: number | null = null
    let earliest = 0
    let latest = 0
    if (dates.length) {
      // A day starts at local midnight and pads the slots before its first
      // reading, so the first day's midnight is where the series begin.
      const last: SeriesDay | null = await store.readDay(KIND_HOME, 0, dates[dates.length - 1])
      if (last) {
        interval = last.interval
        earliest = dayStart(dates[0])
        latest = last.baseTs + last.rows.length * last.interval
      }
    }
    const series = MCP_SERIES.map(
      s => `{"id":"${s.id}","name":"${s.name}","unit":"${s.unit}"${s.note ? `,"note":${str(s.note)}` : ''}}`,
    ).join(',')
    return {
      text:
        `{"native_interval_seconds":${num(interval, 0)},` +
        `"earliest":${latest ? `"${formatTime(earliest, false)}"` : 'null'},` +
        `"latest":${latest ? `"${formatTime(latest, false)}"` : 'null'},` +
        `"series":[${series}]}`,
    }
  }

  // ---- list_rooms -----------------------------------------------------------------

  async function recordedDays(kind: SeriesKind, inst: number): Promise<string> {
    const dates = await store.listDates(kind, inst)
    return dates.length ? `,"first_day":"${dates[0]}","last_day":"${dates[dates.length - 1]}"` : ',"first_day":null,"last_day":null'
  }

  async function listRooms(): Promise<ToolOutput> {
    const radiators = monitor.radiators.all
    const placed = new Set<number>()
    const radiatorJson = async (id: number) => {
      const r = radiators.find(x => x.radiatorId === id)!
      return (
        `{"id":${id},"name":${str(r.name)},"rated_output_w_dt50":${r.output},` +
        `"series":${JSON.stringify(instanceSeriesIds(KIND_RADIATOR, id))}${await recordedDays(KIND_RADIATOR, id)}}`
      )
    }
    // A manifold's probes are recorded like a radiator's.
    const manifoldJson = async (r: (typeof radiators)[number]) => {
      const loops = r.ufhLoopCount ?? 0
      const points = (r.ufhPoints ?? []).map(
        p =>
          `{"heat_meter_flow_lph":${p.refFlowLph},"loop_flows_l_per_min":[` +
          p.loopFlowDlpm
            .slice(0, loops)
            .map(d => `${Math.floor(d / 10)}.${d % 10}`)
            .join(',') +
          ']}',
      )
      return (
        `{"id":${r.radiatorId},"name":${str(r.name)},"calibration_points":[${points.join(',')}]` +
        `,"series":${JSON.stringify(instanceSeriesIds(KIND_RADIATOR, r.radiatorId, { manifold: true }))}${await recordedDays(KIND_RADIATOR, r.radiatorId)}}`
      )
    }
    const rooms: string[] = []
    for (const room of monitor.rooms.all) {
      const rads: string[] = []
      for (const rid of room.radiatorIds) {
        if (!radiators.some(r => r.radiatorId === rid)) continue
        rads.push(await radiatorJson(rid))
        placed.add(rid)
      }
      rooms.push(
        `{"id":${room.roomId},"name":${str(room.name)},"target_temp_c":${(room.targetTemperature / 100).toFixed(2)},` +
          `"predicted_heat_loss_w_per_c":${room.heatLossPerDegree},"series":${JSON.stringify(instanceSeriesIds(KIND_ROOM, room.roomId, { ufhShares: !!room.ufhShares?.length }))}` +
          `${await recordedDays(KIND_ROOM, room.roomId)},"radiators":[${rads.join(',')}],"ufh_shares":[` +
          (room.ufhShares ?? []).map(s => `{"manifold_id":${s.emitterId},"pct":${s.pct}}`).join(',') +
          ']}',
      )
    }
    // In no room's radiator list, so listed on their own, never as unassigned radiators.
    const manifolds: string[] = []
    for (const r of radiators) {
      if (!isUfhManifold(r)) continue
      manifolds.push(await manifoldJson(r))
      placed.add(r.radiatorId)
    }
    // A radiator in no room is still recorded, so it is still listed.
    const unassigned: string[] = []
    for (const r of radiators) if (!placed.has(r.radiatorId)) unassigned.push(await radiatorJson(r.radiatorId))
    return {
      text: `{"rooms":[${rooms.join(',')}],"ufh_manifolds":[${manifolds.join(',')}],"unassigned_radiators":[${unassigned.join(',')}]}`,
    }
  }

  // ---- get_series -----------------------------------------------------------------

  const AGGREGATIONS = ['mean', 'max', 'min', 'last'] as const

  async function getSeries(args: Args): Promise<ToolOutput> {
    const utc = zoneArg(args)
    const [start, end] = rangeArg(args, utc)

    const list = args.series
    if (!Array.isArray(list) || list.length === 0) return toolError('`series` is required: an array of ids from list_series.')
    const ids: string[] = []
    const refs: SeriesRef[] = []
    for (const item of list) {
      const found = typeof item === 'string' ? resolveSeries(item) : undefined
      if (!found) {
        return toolError(
          `Unknown series "${typeof item === 'string' ? item : '?'}". Call list_series for the home's ids and list_rooms for the room and radiator ones.`,
        )
      }
      if (refs.length === MAX_SERIES) return toolError('Too many series in one call; ask for 16 or fewer.')
      ids.push(item as string)
      refs.push(found)
    }

    // The sources to scan: the home and each room or radiator, once each. A
    // derived series also reads what it is worked out from.
    const anyDerived = refs.some(r => r.derived)
    const needs = anyDerived ? derivedNeeds(refs) : null
    const sources: { kind: SeriesKind; inst: number }[] = needs ? needs.sources : []
    for (const r of refs) if (!sources.some(s => s.kind === r.kind && s.inst === r.inst)) sources.push({ kind: r.kind, inst: r.inst })
    const days = Math.floor((end - start + 86399) / 86400) + 1
    const instances = sources.filter(s => s.kind !== KIND_HOME).length
    if (instances * days > MAX_INSTANCE_DAYS) {
      const fit = Math.floor(MAX_INSTANCE_DAYS / instances)
      return toolError(
        `That asks for ${instances} rooms and radiators over about ${days} days, and one call may read at most ${MAX_INSTANCE_DAYS} ` +
          `room-or-radiator days. Ask for fewer of them at a time, or a range of ${fit > 1 ? fit - 1 : 1} days or less.`,
      )
    }

    let aggregation: (typeof AGGREGATIONS)[number] = 'mean'
    if (args.aggregation !== undefined && args.aggregation !== null) {
      if (!AGGREGATIONS.includes(args.aggregation as never)) return toolError('`aggregation` must be one of mean, max, min, last.')
      aggregation = args.aggregation as (typeof AGGREGATIONS)[number]
    }
    const requested = numberArg(args, 'interval_seconds', 1, 86400 * MAX_RANGE_DAYS, 0)
    if (requested === undefined) return toolError('`interval_seconds` must be a whole number of seconds, 1 or more.')

    const plan = planInterval(end - start, Math.trunc(requested), await nativeInterval(start, end))
    if (!plan.ok) {
      const min = plan.emptyRange ? 1 : plan.minInterval
      return toolError(
        `That is more than ${MCP_HARD_MAX_POINTS} points per series, which is the limit. Use interval_seconds of at least ${min}, or omit it to have one chosen, or shorten the range.`,
      )
    }
    const interval = plan.interval
    const buckets = Math.ceil((end - start) / interval)
    const acc = refs.map(() => new Float64Array(buckets))
    const count = refs.map(() => new Uint32Array(buckets))

    const add = (s: number, b: number, value: number | null | undefined) => {
      if (value === null || value === undefined) return
      const a = acc[s]
      if (count[s][b] === 0 || aggregation === 'last') a[b] = value // samples arrive in time order
      else if (aggregation === 'mean') a[b] += value
      else if (aggregation === 'max') a[b] = Math.max(a[b], value)
      else a[b] = Math.min(a[b], value)
      count[s][b]++
    }

    // Buckets come from the timestamp, so sources whose files start at
    // different slots still line up.
    let files = 0
    if (needs) {
      files = await scanTicks(sources, start, end, (ts, tick) => {
        const b = Math.floor((ts - start) / interval)
        if (b >= buckets) return
        const derived = deriveTick(tick, needs.layout)
        refs.forEach((r, s) => {
          const row = r.kind === KIND_HOME ? tick.home : (r.kind === KIND_ROOM ? tick.rooms : tick.radiators).get(r.inst)
          if (!r.derived) return add(s, b, row?.[r.field])
          // A recorded value is in the record; derived.ts leaves it out of its figures.
          const recorded = r.recordedField !== undefined ? row?.[r.recordedField] : null
          add(s, b, recorded ?? fieldsOf(derived, r.kind, r.inst)?.[r.derived])
        })
      })
    } else {
      for (const src of sources) {
        const cols = refs.map((r, i) => (r.kind === src.kind && r.inst === src.inst ? i : -1)).filter(i => i >= 0)
        const stats = await scanSeries(src.kind, src.inst, start, end, (ts, _interval, row) => {
          const b = Math.floor((ts - start) / interval)
          if (b >= buckets) return
          for (const s of cols) add(s, b, row[refs[s].field])
        })
        files += stats.files
      }
    }

    const timestamps: string[] = []
    for (let b = 0; b < buckets; b++) timestamps.push(`"${formatTime(start + b * interval, utc)}"`)
    const columns = refs.map((def, s) => {
      const values: string[] = []
      for (let b = 0; b < buckets; b++) {
        const n = count[s][b]
        let value = acc[s][b]
        if (n && aggregation === 'mean') value /= n
        values.push(n ? (value / def.divisor).toFixed(def.decimals) : 'null')
      }
      return `${str(ids[s])}:[${values.join(',')}]`
    })
    return {
      text:
        `{"interval_seconds":${interval},"aggregation":"${aggregation}","timestamps":[${timestamps.join(',')}],` +
        `"series":{${columns.join(',')}}` +
        (files === 0 ? ',"notes":["Nothing was recorded on any day in this range."]' : '') +
        '}',
    }
  }

  // ---- summarise_cycles and compare_periods ---------------------------------------

  interface Cycles {
    detector: CycleDetector
    summary: CycleSummary
    files: number
  }

  async function cyclesRun(start: number, end: number, opt: CycleOptions): Promise<Cycles> {
    const detector = new CycleDetector(opt, start, end, MAX_RUNS)
    const stats = await scanSeries(KIND_HOME, 0, start, end, (ts, interval, row) => {
      const sample: CycleSample = {
        ts,
        stepS: interval,
        heatW: row[H.heatPowerW] ?? null,
        elecW: row[H.elecPowerW] ?? null,
        flowC100: row[H.flowTempC100] ?? null,
        returnC100: row[H.returnTempC100] ?? null,
        outdoorC100: row[H.outdoorTempC100] ?? null,
        dhw: row[H.dhwRunning] ?? -1,
        heating: row[H.heatingRunning] ?? -1,
      }
      detector.add(sample)
    })
    detector.finish()
    return { detector, summary: detector.summarise(), files: stats.files }
  }

  const periodJson = (start: number, end: number, utc: boolean) => `"start":"${formatTime(start, utc)}","end":"${formatTime(end, utc)}"`

  function summaryJson(s: CycleSummary): string {
    return (
      `"summary":{"period_hours":${s.periodHours.toFixed(2)},"data_coverage_pct":${s.dataCoveragePct.toFixed(1)},` +
      `"mode_recorded":${s.modeRecorded},"runs":${s.runs},"heating_runs":${s.heatingRuns},"dhw_runs":${s.dhwRuns},` +
      `"heating_starts_per_hour":${num(s.heatingStartsPerHour, 2)},"median_run_min":${num(s.medianRunMin, 1)},` +
      `"median_heating_run_min":${num(s.medianHeatingRunMin, 1)},"median_off_min":${num(s.medianOffMin, 1)},` +
      `"cop_all_runs":${num(s.copAll, 2)},"cop_heating":${num(s.copHeating, 2)},"cop_dhw":${num(s.copDhw, 2)},` +
      `"heat_kwh":${s.heatKwh.toFixed(3)},"elec_kwh":${s.elecKwh.toFixed(3)},"heating_heat_kwh":${s.heatingHeatKwh.toFixed(3)},` +
      `"heating_elec_kwh":${s.heatingElecKwh.toFixed(3)},"dhw_heat_kwh":${s.dhwHeatKwh.toFixed(3)},` +
      `"dhw_elec_kwh":${s.dhwElecKwh.toFixed(3)},"elec_kwh_outside_runs":${s.elecKwhOutsideRuns.toFixed(3)},` +
      `"mean_outdoor_c":${num(s.meanOutdoorC, 1)},"excluded_heat_samples":${s.excludedHeatSamples}}`
    )
  }

  /** What a reader needs to know before trusting the figures; empty when there is nothing. */
  function notesJson(c: Cycles): string {
    const notes: string[] = []
    if (c.files === 0) {
      notes.push('Nothing was recorded on any day in this period.')
    } else {
      if (!c.summary.modeRecorded) {
        notes.push('No operating mode was recorded in this period, so runs have mode unknown and there is no heating / hot water split.')
      }
      if (c.summary.dataCoveragePct < 99.0) {
        notes.push('Part of the period has no electrical readings; the figures describe only the part that does. See data_coverage_pct.')
      }
      if (c.summary.truncated) {
        notes.push('There were more runs than this device can hold for one call, and the later ones are missing from every figure. Use a shorter period.')
      }
    }
    return notes.length ? `,"notes":[${notes.map(str).join(',')}]` : ''
  }

  function runJson(r: CycleRun, utc: boolean): string {
    const avg = (sum: number, n: number, scale = 1) => (n ? sum / scale / n : null)
    return (
      `{${periodJson(r.startTs, r.endTs, utc)},"duration_min":${((r.endTs - r.startTs) / 60).toFixed(1)},` +
      `"mode":"${cycleModeName(r.mode)}","compressor_start":${r.compressorStart},` +
      `"avg_heat_w":${num(avg(r.heatSumW, r.heatN), 0)},"max_heat_w":${num(r.heatN ? r.maxHeatW : null, 0)},` +
      `"avg_elec_w":${num(avg(r.elecSumW, r.elecN), 0)},"heat_kwh":${(r.heatWs / 3.6e6).toFixed(3)},` +
      `"elec_kwh":${(r.elecWs / 3.6e6).toFixed(3)},"cop":${num(r.copElecWs > 0 ? r.copHeatWs / r.copElecWs : null, 2)},` +
      `"avg_flow_c":${num(avg(r.flowSumC100, r.flowN, 100), 1)},"avg_return_c":${num(avg(r.returnSumC100, r.returnN, 100), 1)},` +
      `"avg_outdoor_c":${num(avg(r.outdoorSumC100, r.outdoorN, 100), 1)},` +
      `"flow_at_stop_c":${num(r.hasFlowAtStop ? r.flowAtStopC100 / 100 : null, 1)},` +
      `"off_time_after_min":${num(r.offAfterS >= 0 ? r.offAfterS / 60 : null, 1)},` +
      `"excluded_heat_samples":${r.excluded},"clipped_by_period":${r.clipped}}`
    )
  }

  async function summariseCycles(args: Args): Promise<ToolOutput> {
    const utc = zoneArg(args)
    const [start, end] = rangeArg(args, utc)
    const opt = cycleOptionsArg(args)
    const includeRuns = args.include_runs !== false
    const c = await cyclesRun(start, end, opt)
    return {
      text:
        `{${periodJson(start, end, utc)},"thresholds":{"on_threshold_w":${opt.onThresholdW},"min_gap_seconds":${opt.minGapS},` +
        `"min_run_seconds":${opt.minRunS},"rated_output_w":${opt.ratedOutputW}},${summaryJson(c.summary)}` +
        (includeRuns ? `,"runs":[${c.detector.runs.map(r => runJson(r, utc)).join(',')}]` : '') +
        notesJson(c) +
        '}',
    }
  }

  async function comparePeriods(args: Args): Promise<ToolOutput> {
    const utc = zoneArg(args)
    const opt = cycleOptionsArg(args)
    const keys = ['period_a', 'period_b'] as const
    const ranges: [number, number][] = []
    for (const key of keys) {
      const period = args[key]
      if (typeof period !== 'object' || period === null || Array.isArray(period)) {
        return toolError('`period_a` and `period_b` are required, each an object with `start` and `end`.')
      }
      try {
        ranges.push(rangeArg(period as Args, utc))
      } catch (e) {
        if (e instanceof ArgError) return toolError(`${key}: ${e.message}`)
        throw e
      }
    }
    const parts: string[] = []
    for (let p = 0; p < 2; p++) {
      const [start, end] = ranges[p]
      const c = await cyclesRun(start, end, opt)
      parts.push(`"${keys[p]}":{${periodJson(start, end, utc)},${summaryJson(c.summary)}${notesJson(c)}}`)
    }
    return { text: `{${parts.join(',')}}` }
  }

  // ---- JSON-RPC -------------------------------------------------------------------

  const toolsJson = () => JSON.parse(JSON.stringify(TOOLS).split(LOCAL_ZONE_PLACEHOLDER).join(localZone()))

  async function callTool(params: Args): Promise<ToolOutput | { rpcError: string }> {
    const name = params.name
    const args = (typeof params.arguments === 'object' && params.arguments !== null ? params.arguments : {}) as Args
    if (typeof name !== 'string') return { rpcError: 'Missing tool name' }
    const tools: Record<string, (a: Args) => Promise<ToolOutput>> = {
      list_series: listSeries,
      list_rooms: listRooms,
      get_series: getSeries,
      summarise_cycles: summariseCycles,
      compare_periods: comparePeriods,
    }
    const tool = tools[name]
    if (!tool) return { rpcError: 'Unknown tool' }
    try {
      return await tool(args)
    } catch (e) {
      if (e instanceof ArgError) return toolError(e.message)
      throw e
    }
  }

  const rpcError = (reply: FastifyReply, status: number, id: Id | null, code: number, message: string) =>
    reply.code(status).type('application/json').send({ jsonrpc: '2.0', id, error: { code, message } })
  const rpcResult = (reply: FastifyReply, id: Id, result: unknown) => reply.code(200).type('application/json').send({ jsonrpc: '2.0', id, result })

  // Its own scope, so a bad body is a JSON-RPC error rather than the API's
  // text/plain "Invalid JSON", and any content type is read.
  void app.register(async scope => {
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body))

    scope.post('/mcp', async (req, reply) => {
      const text = typeof req.body === 'string' ? req.body : ''
      if (text.length === 0 || Buffer.byteLength(text) > MAX_BODY_BYTES) return rpcError(reply, 400, null, -32700, 'Body missing or too large')
      let root: unknown
      try {
        root = JSON.parse(text)
      } catch {
        root = undefined
      }
      const msg = root as Args | undefined
      if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || typeof msg.method !== 'string') {
        return rpcError(reply, 400, null, -32700, 'Not a JSON-RPC request')
      }
      // No id makes it a notification, which is acknowledged and gets no reply.
      if (msg.id === undefined || msg.id === null) return reply.code(202).send()
      const id = msg.id as Id
      const params = (typeof msg.params === 'object' && msg.params !== null ? msg.params : {}) as Args

      switch (msg.method) {
        case 'initialize': {
          const requested = params.protocolVersion
          const version = typeof requested === 'string' && KNOWN_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION
          return rpcResult(reply, id, {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: VERSION },
            instructions: INSTRUCTIONS,
          })
        }
        case 'ping':
          return rpcResult(reply, id, {})
        case 'tools/list':
          return rpcResult(reply, id, { tools: toolsJson() })
        case 'tools/call': {
          const out = await callTool(params)
          if ('rpcError' in out) return rpcError(reply, 200, id, -32602, out.rpcError)
          return rpcResult(reply, id, { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) })
        }
        default:
          return rpcError(reply, 200, id, -32601, 'Method not found')
      }
    })

    // No sessions, so no server-to-client stream for a GET to open.
    scope.get('/mcp', async (_req, reply) =>
      reply.code(405).header('Allow', 'POST').type('application/json').send({ error: 'This MCP endpoint takes POST only' }),
    )
  })
}
