// The series the MCP tools expose, and the interval planning for get_series:
// a port of firmware/main/mcp/mcp_series.c and the time helpers in mcp_time.c.
//
// Nothing is listed that the monitor does not record. There is no target flow
// temperature, and the operating mode is two flags -- heating and hot water --
// with no defrost state.

import { H, KIND_HOME, KIND_RADIATOR, KIND_ROOM, type SeriesKind } from '../storage/types.js'

export const MCP_AUTO_MAX_POINTS = 1000
export const MCP_HARD_MAX_POINTS = 5000

export interface SeriesDef {
  id: string
  name: string
  unit: string
  /** Position in the home record. */
  field: number
  /** stored value / divisor = value in `unit`. */
  divisor: number
  /** Printed with this many. */
  decimals: number
  note?: string
}

export const MCP_SERIES: readonly SeriesDef[] = [
  { id: 'heat_output_w', name: 'Heat output', unit: 'W', field: H.heatPowerW, divisor: 1, decimals: 1, note: 'From the heat meter. Can be negative, e.g. during defrost.' },
  { id: 'electrical_input_w', name: 'Electrical input', unit: 'W', field: H.elecPowerW, divisor: 1, decimals: 1 },
  { id: 'flow_temp_c', name: 'Flow temperature', unit: 'degC', field: H.flowTempC100, divisor: 100, decimals: 2, note: 'Measured at the heat meter.' },
  { id: 'return_temp_c', name: 'Return temperature', unit: 'degC', field: H.returnTempC100, divisor: 100, decimals: 2 },
  { id: 'outdoor_temp_c', name: 'Outdoor temperature', unit: 'degC', field: H.outdoorTempC100, divisor: 100, decimals: 2 },
  {
    id: 'outdoor_humidity_pct',
    name: 'Outdoor relative humidity',
    unit: '%',
    field: H.outdoorHumidityC100,
    divisor: 100,
    decimals: 1,
    note: 'From the sensor picked as outdoor humidity. Null on days recorded before it was logged.',
  },
  { id: 'indoor_temp_c', name: 'Average indoor temperature', unit: 'degC', field: H.averageInternalTempC100, divisor: 100, decimals: 2, note: 'Mean of the rooms that have a sensor.' },
  { id: 'flow_rate_lph', name: 'Flow rate', unit: 'l/h', field: H.flowLph, divisor: 1, decimals: 1 },
  {
    id: 'cop_instantaneous',
    name: 'Instantaneous COP',
    unit: 'ratio',
    field: H.copX100,
    divisor: 100,
    decimals: 2,
    note: 'Heat / electrical power at one instant; null below 50 W electrical. For a COP over a period use summarise_cycles, which divides energies.',
  },
  {
    id: 'heating_running',
    name: 'Space heating running',
    unit: '0/1',
    field: H.heatingRunning,
    divisor: 1,
    decimals: 2,
    note: "The heat pump's heating thermostat reports heat demand. Null on days recorded before this was logged. A mean over an interval is the fraction of it spent heating.",
  },
  {
    id: 'dhw_running',
    name: 'Hot water running',
    unit: '0/1',
    field: H.dhwRunning,
    divisor: 1,
    decimals: 2,
    note: "The hot water tank's thermostat reports heat demand. Null on days recorded before this was logged.",
  },
  { id: 'voltage_v', name: 'Supply voltage', unit: 'V', field: H.elecVoltageDv, divisor: 10, decimals: 1 },
  { id: 'current_a', name: 'Supply current', unit: 'A', field: H.elecCurrentCa, divisor: 100, decimals: 2 },
]

/** A series id resolved to the record it is read from. */
export interface SeriesRef {
  kind: SeriesKind
  /** Room or radiator id; 0 for the home. */
  inst: number
  field: number
  divisor: number
  decimals: number
}

// Room and radiator records both store 0.01 degC.
const INSTANCE_SERIES = [
  { prefix: 'room_', suffix: '_temp_c', kind: KIND_ROOM, field: 0 },
  { prefix: 'radiator_', suffix: '_flow_temp_c', kind: KIND_RADIATOR, field: 0 },
  { prefix: 'radiator_', suffix: '_return_temp_c', kind: KIND_RADIATOR, field: 1 },
] as const

/**
 * A home series id, or room_<id>_temp_c / radiator_<id>_flow_temp_c /
 * radiator_<id>_return_temp_c. The id has no leading zero or sign, so there is
 * one name per series. The firmware capped ids at 255 (three digits); here any
 * id the registries can hand out is accepted.
 */
export function resolveSeries(id: string): SeriesRef | undefined {
  const home = MCP_SERIES.find(s => s.id === id)
  if (home) return { kind: KIND_HOME, inst: 0, field: home.field, divisor: home.divisor, decimals: home.decimals }
  for (const s of INSTANCE_SERIES) {
    if (!id.startsWith(s.prefix) || !id.endsWith(s.suffix)) continue
    const digits = id.slice(s.prefix.length, id.length - s.suffix.length)
    if (!/^(0|[1-9]\d{0,8})$/.test(digits)) continue
    return { kind: s.kind, inst: Number(digits), field: s.field, divisor: 100, decimals: 2 }
  }
  return undefined
}

const ceilDiv = (a: number, b: number) => Math.floor(a / b) + (a % b !== 0 ? 1 : 0)

export type Plan = { ok: true; interval: number } | { ok: false; emptyRange: true } | { ok: false; emptyRange: false; minInterval: number }

/**
 * The interval get_series returns at. A requested one is used unless it gives
 * more than MCP_HARD_MAX_POINTS points; otherwise the smallest multiple of the
 * native interval that gives at most MCP_AUTO_MAX_POINTS.
 */
export function planInterval(rangeS: number, requestedS: number, nativeS: number): Plan {
  if (rangeS === 0) return { ok: false, emptyRange: true }
  if (requestedS !== 0) {
    if (ceilDiv(rangeS, requestedS) > MCP_HARD_MAX_POINTS) return { ok: false, emptyRange: false, minInterval: ceilDiv(rangeS, MCP_HARD_MAX_POINTS) }
    return { ok: true, interval: requestedS }
  }
  if (nativeS === 0) nativeS = 1
  const fit = ceilDiv(rangeS, MCP_AUTO_MAX_POINTS)
  const chosen = ceilDiv(fit, nativeS) * nativeS
  return { ok: true, interval: chosen < nativeS ? nativeS : chosen }
}

// ---- timestamps (mcp_time.c) ----------------------------------------------------

const utcSeconds = (y: number, mo: number, d: number, h: number, mi: number, s: number) => Date.UTC(y, mo - 1, d, h, mi, s) / 1000

/**
 * ISO 8601 date or date-time to unix seconds. With Z or an offset it is taken
 * as given; without one it is wall-clock time in UTC (`utc`) or in the process
 * zone, whose clock changes decide which side of one it falls.
 */
export function parseTime(text: unknown, utc: boolean): number | undefined {
  if (typeof text !== 'string') return undefined
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d*)?)?)?(.*)$/.exec(text)
  if (!m) return undefined
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)]
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return undefined
  const rest = m[7]
  let result: number
  if (rest === 'Z' || rest === 'z') {
    result = utcSeconds(y, mo, d, h, mi, s)
  } else if (rest !== '') {
    const off = /^([+-])(\d{2}):?(\d{2})?$/.exec(rest)
    if (!off) return undefined
    const sign = off[1] === '-' ? -1 : 1
    result = utcSeconds(y, mo, d, h, mi, s) - sign * (Number(off[2]) * 3600 + Number(off[3] ?? 0) * 60)
  } else if (utc) {
    result = utcSeconds(y, mo, d, h, mi, s)
  } else {
    result = Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000)
  }
  if (!Number.isFinite(result) || result < 0 || result > 0xffffffff) return undefined
  return result
}

const p2 = (n: number) => String(n).padStart(2, '0')

/** 2026-10-08T06:00:00Z in UTC, 2026-10-08T07:00:00+01:00 in the local zone. */
export function formatTime(ts: number, utc: boolean): string {
  const t = new Date(ts * 1000)
  if (utc) {
    return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}T${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}:${p2(t.getUTCSeconds())}Z`
  }
  const offset = -t.getTimezoneOffset() * 60
  const abs = Math.abs(offset)
  return (
    `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}T${p2(t.getHours())}:${p2(t.getMinutes())}:${p2(t.getSeconds())}` +
    `${offset < 0 ? '-' : '+'}${p2(Math.floor(abs / 3600))}:${p2(Math.floor((abs % 3600) / 60))}`
  )
}
