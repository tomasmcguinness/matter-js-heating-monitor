// The series the MCP tools expose, and the interval planning for get_series:
// a port of firmware/main/mcp/mcp_series.c and the time helpers in mcp_time.c.
//
// Nothing is listed that the monitor does not record or cannot work out from
// what it records. The operating mode is two flags -- heating and hot water --
// with no defrost state.
//
// This port adds (README, "Differences from the firmware") the columns it
// records after the firmware's -- the heat pump's setpoints, tank, heat demand
// and power, and the price -- and the derived series: figures worked out from
// each recorded tick by domain/derived.ts, as the InfluxDB export sends them.

import { H, KIND_HOME, KIND_RADIATOR, KIND_ROOM, R, RAD, type SeriesKind } from '../storage/types.js'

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
  /** A derived series: its field name in domain/derived.ts's output, in `unit` already. */
  derived?: string
  /** A derived home series that needs every room's and radiator's records, not only the home's. */
  needsAll?: boolean
}

const DERIVED_NOTE = 'Worked out from the recorded samples, against the rooms and radiators as configured now.'
const TOTALS_NOTE = `${DERIVED_NOTE} Reads every room and radiator, which counts against the room-or-radiator days one call may read.`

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
  // This port's columns: null on days recorded before they were.
  {
    id: 'heating_setpoint_c',
    name: 'Space heating setpoint',
    unit: 'degC',
    field: H.heatingSetpointC100,
    divisor: 100,
    decimals: 2,
    note: "The heat pump's space heating thermostat setpoint (OccupiedHeatingSetpoint). Depending on the heat pump this is a target flow or a room temperature.",
  },
  { id: 'dhw_setpoint_c', name: 'Hot water setpoint', unit: 'degC', field: H.dhwSetpointC100, divisor: 100, decimals: 2, note: "The heat pump's water heater setpoint." },
  { id: 'dhw_temp_c', name: 'Hot water tank temperature', unit: 'degC', field: H.dhwTempC100, divisor: 100, decimals: 2, note: "The water heater's local temperature." },
  {
    id: 'dhw_heat_demand',
    name: 'Hot water heat demand',
    unit: 'bitmap',
    field: H.dhwHeatDemand,
    divisor: 1,
    decimals: 0,
    note: 'Which heat sources the water heater is calling for: 1 and 2 immersion elements, 4 heat pump, 8 boiler, 16 other, 0 none. A bitmap, so use aggregation max or last, not mean.',
  },
  {
    id: 'heat_pump_power_w',
    name: 'Heat pump electrical input',
    unit: 'W',
    field: H.heatPumpPowerW,
    divisor: 1,
    decimals: 1,
    note: "The heat pump's own power reading, beside electrical_input_w from the electricity meter.",
  },
  {
    id: 'electricity_price',
    name: 'Electricity price',
    unit: 'currency/kWh',
    field: H.priceE4,
    divisor: 10000,
    decimals: 4,
    note: "The picked commodity price per kWh, in the currency's major unit. Can be negative.",
  },
  // Derived.
  { id: 'system_delta_t_c', name: 'Flow - return', unit: 'degC', field: -1, divisor: 1, decimals: 2, derived: 'system_delta_t_c', note: 'At the heat meter. ' + DERIVED_NOTE },
  { id: 'mean_water_temp_c', name: 'Mean water temperature', unit: 'degC', field: -1, divisor: 1, decimals: 2, derived: 'mean_water_temp_c', note: 'At the heat meter. ' + DERIVED_NOTE },
  { id: 'indoor_outdoor_delta_t_c', name: 'Indoor - outdoor', unit: 'degC', field: -1, divisor: 1, decimals: 2, derived: 'indoor_outdoor_delta_t_c', note: DERIVED_NOTE },
  {
    id: 'electricity_cost_per_h',
    name: 'Electricity cost rate',
    unit: 'currency/h',
    field: -1,
    divisor: 1,
    decimals: 4,
    derived: 'electricity_cost_per_h',
    note: 'electrical_input_w / 1000 x electricity_price. Its mean over a stretch times the hours is the cost. ' + DERIVED_NOTE,
  },
  {
    id: 'radiator_output_w',
    name: 'Radiator output',
    unit: 'W',
    field: -1,
    divisor: 1,
    decimals: 1,
    derived: 'radiator_output_w',
    needsAll: true,
    note: 'Sum of the radiators with a reading; 0 unless space heating without a defrost. ' + TOTALS_NOTE,
  },
  { id: 'ufh_output_w', name: 'UFH output', unit: 'W', field: -1, divisor: 1, decimals: 1, derived: 'ufh_output_w', needsAll: true, note: TOTALS_NOTE },
  {
    id: 'emitter_output_w',
    name: 'Emitter output',
    unit: 'W',
    field: -1,
    divisor: 1,
    decimals: 1,
    derived: 'emitter_output_w',
    needsAll: true,
    note: 'radiator_output_w + ufh_output_w, to compare with heat_output_w. ' + TOTALS_NOTE,
  },
  { id: 'ufh_unassigned_w', name: 'UFH output in no room', unit: 'W', field: -1, divisor: 1, decimals: 1, derived: 'ufh_unassigned_w', needsAll: true, note: TOTALS_NOTE },
  {
    id: 'predicted_heat_loss_w',
    name: 'Predicted heat loss',
    unit: 'W',
    field: -1,
    divisor: 1,
    decimals: 1,
    derived: 'predicted_heat_loss_w',
    needsAll: true,
    note: "Each room's survey W/degC times its temperature - outdoor, summed. " + TOTALS_NOTE,
  },
  {
    id: 'measured_heat_loss_w',
    name: 'Measured heat loss',
    unit: 'W',
    field: -1,
    divisor: 1,
    decimals: 1,
    derived: 'measured_heat_loss_w',
    needsAll: true,
    note: 'The heat input of the rooms that have one (heat in = heat out). ' + TOTALS_NOTE,
  },
]

/** A series id resolved to the record it is read from. */
export interface SeriesRef {
  kind: SeriesKind
  /** Room or radiator id; 0 for the home. */
  inst: number
  /** Position in the record; -1 for a derived series. */
  field: number
  divisor: number
  decimals: number
  /** A derived series' field name (domain/derived.ts). */
  derived?: string
  /** A derived home series that needs every room and radiator. */
  needsAll?: boolean
  /** Where a derived series' value is recorded when the record has it (a room's UFH input, a manifold's flow). */
  recordedField?: number
}

/** Which rooms or emitters an instance series is listed for. */
type Applies = 'room' | 'ufhRoom' | 'radiator' | 'manifold' | 'emitter'

interface InstanceDef {
  prefix: 'room_' | 'radiator_'
  suffix: string
  kind: SeriesKind
  field: number
  divisor: number
  decimals: number
  applies: Applies
  derived?: string
  recordedField?: number
}

// The firmware's three come first; the rest are this port's.
const INSTANCE_SERIES: readonly InstanceDef[] = [
  { prefix: 'room_', suffix: '_temp_c', kind: KIND_ROOM, field: R.currentTempC100, divisor: 100, decimals: 2, applies: 'room' },
  { prefix: 'radiator_', suffix: '_flow_temp_c', kind: KIND_RADIATOR, field: RAD.flowTempC100, divisor: 100, decimals: 2, applies: 'emitter' },
  { prefix: 'radiator_', suffix: '_return_temp_c', kind: KIND_RADIATOR, field: RAD.returnTempC100, divisor: 100, decimals: 2, applies: 'emitter' },
  { prefix: 'room_', suffix: '_target_temp_c', kind: KIND_ROOM, field: R.targetTempC100, divisor: 100, decimals: 2, applies: 'room' },
  ...(
    [
      ['_target_delta_c', 'target_delta_c', 2],
      ['_outdoor_delta_t_c', 'outdoor_delta_t_c', 2],
      ['_radiator_input_w', 'radiator_input_w', 1],
      ['_heat_input_w', 'heat_input_w', 1],
      ['_predicted_heat_loss_w', 'predicted_heat_loss_w', 1],
      ['_measured_heat_loss_w', 'measured_heat_loss_w', 1],
      ['_measured_w_per_c', 'measured_w_per_k', 1],
    ] as const
  ).map(([suffix, derived, decimals]): InstanceDef => ({ prefix: 'room_', suffix, kind: KIND_ROOM, field: -1, divisor: 1, decimals, applies: 'room', derived })),
  { prefix: 'room_', suffix: '_ufh_input_w', kind: KIND_ROOM, field: -1, divisor: 1, decimals: 1, applies: 'ufhRoom', derived: 'ufh_input_w', recordedField: R.ufhInputW },
  { prefix: 'radiator_', suffix: '_delta_t_c', kind: KIND_RADIATOR, field: -1, divisor: 1, decimals: 2, applies: 'emitter', derived: 'delta_t_c' },
  { prefix: 'radiator_', suffix: '_mean_water_temp_c', kind: KIND_RADIATOR, field: -1, divisor: 1, decimals: 2, applies: 'emitter', derived: 'mean_water_temp_c' },
  { prefix: 'radiator_', suffix: '_room_delta_t_c', kind: KIND_RADIATOR, field: -1, divisor: 1, decimals: 2, applies: 'radiator', derived: 'room_delta_t_c' },
  { prefix: 'radiator_', suffix: '_output_w', kind: KIND_RADIATOR, field: -1, divisor: 1, decimals: 1, applies: 'emitter', derived: 'output_w' },
  { prefix: 'radiator_', suffix: '_ufh_flow_lph', kind: KIND_RADIATOR, field: -1, divisor: 1, decimals: 1, applies: 'manifold', derived: 'ufh_flow_lph', recordedField: RAD.ufhFlowLph },
]

/** The series ids list_rooms gives a room or an emitter, in INSTANCE_SERIES order. */
export function instanceSeriesIds(kind: SeriesKind, id: number, opts: { manifold?: boolean; ufhShares?: boolean } = {}): string[] {
  const wanted: Applies[] =
    kind === KIND_ROOM ? (opts.ufhShares ? ['room', 'ufhRoom'] : ['room']) : opts.manifold ? ['emitter', 'manifold'] : ['emitter', 'radiator']
  return INSTANCE_SERIES.filter(s => s.kind === kind && wanted.includes(s.applies)).map(s => `${s.prefix}${id}${s.suffix}`)
}

/**
 * A home series id, or room_<id>_temp_c / radiator_<id>_flow_temp_c /
 * radiator_<id>_return_temp_c. The id has no leading zero or sign, so there is
 * one name per series. The firmware capped ids at 255 (three digits); here any
 * id the registries can hand out is accepted.
 */
export function resolveSeries(id: string): SeriesRef | undefined {
  const home = MCP_SERIES.find(s => s.id === id)
  if (home) {
    const ref: SeriesRef = { kind: KIND_HOME, inst: 0, field: home.field, divisor: home.divisor, decimals: home.decimals }
    if (home.derived) ref.derived = home.derived
    if (home.needsAll) ref.needsAll = true
    return ref
  }
  for (const s of INSTANCE_SERIES) {
    if (!id.startsWith(s.prefix) || !id.endsWith(s.suffix)) continue
    const digits = id.slice(s.prefix.length, id.length - s.suffix.length)
    if (!/^(0|[1-9]\d{0,8})$/.test(digits)) continue
    const ref: SeriesRef = { kind: s.kind, inst: Number(digits), field: s.field, divisor: s.divisor, decimals: s.decimals }
    if (s.derived) ref.derived = s.derived
    if (s.recordedField !== undefined) ref.recordedField = s.recordedField
    return ref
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
