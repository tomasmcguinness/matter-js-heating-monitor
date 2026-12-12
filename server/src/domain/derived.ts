// Figures worked out from one history tick: every series' record at one slot
// (this port only; README, "Differences from the firmware"). The InfluxDB
// export adds them to each point, whether it is sent live or read back from the
// day files, so a stretch filled in later has the same fields as one sent live.
//
// They are replayed with the calculations the live model uses (radiatorOutput,
// ufhManifoldOutput, roomHeatLoss) over the recorded values, against the rooms
// and emitters as they are configured now. What a record carries itself (a
// room's UFH input, a manifold's flow) is used in preference, since its
// settings may have changed since.

import { H, KIND_HOME, KIND_RADIATOR, KIND_ROOM, R, RAD } from '../storage/types.js'
import type { SeriesKind, StoredRadiator, StoredRoom } from '../storage/types.js'
import { radiatorOutput, roomHeatLoss } from './calculations.js'
import { isUfhManifold, ufhManifoldOutput } from './ufh.js'

/** Field name -> value in plain units; an absent figure is left out. */
export type Fields = Record<string, number>

export type Row = (number | null)[]

/** Every series' record at one slot. A series with no record is absent. */
export interface Tick {
  home: Row | null
  rooms: Map<number, Row>
  radiators: Map<number, Row>
}

export interface Layout {
  rooms: readonly StoredRoom[]
  radiators: readonly StoredRadiator[]
}

export interface Derived {
  home: Fields
  rooms: Map<number, Fields>
  radiators: Map<number, Fields>
}

/** One series' figures from a tick's. */
export function fieldsOf(d: Derived, kind: SeriesKind, id: number): Fields | undefined {
  if (kind === KIND_HOME) return d.home
  if (kind === KIND_ROOM) return d.rooms.get(id)
  if (kind === KIND_RADIATOR) return d.radiators.get(id)
  return undefined
}

const val = (row: Row | null | undefined, field: number): number | null => {
  const v = row?.[field]
  return v === null || v === undefined ? null : v
}
const c = (v: number) => v / 100
const round = (v: number, dp: number) => Number(v.toFixed(dp))

/** Flow - return and the mean water temperature, in degC; nothing without both. */
function water(f: Fields, flow: number | null, ret: number | null, deltaName: string): number | null {
  if (flow === null || ret === null) return null
  const mwt = Math.trunc((flow + ret) / 2)
  f[deltaName] = c(flow - ret)
  f.mean_water_temp_c = c(mwt)
  return mwt
}

export function deriveTick(t: Tick, layout: Layout): Derived {
  const h = t.home
  const heatingRunning = val(h, H.heatingRunning)
  const heat = val(h, H.heatPowerW)
  // As homeIsDefrosting: the flag, or the heat meter reading negative.
  const defrosting = val(h, H.defrosting) === 1 || (heat !== null && heat < 0)
  const heating = heatingRunning === 1
  const spaceHeating = heating && val(h, H.dhwRunning) !== 1 && !defrosting
  const outdoor = val(h, H.outdoorTempC100)

  const roomOf = new Map<number, StoredRoom>()
  for (const room of layout.rooms) for (const id of room.radiatorIds) roomOf.set(id, room)
  const roomTemp = (room: StoredRoom) => val(t.rooms.get(room.roomId), R.currentTempC100)

  // Emitters.
  const radiators = new Map<number, Fields>()
  const outputs = new Map<number, number | null>()
  for (const r of layout.radiators) {
    const row = t.radiators.get(r.radiatorId)
    if (!row) continue
    const f: Fields = {}
    const flow = val(row, RAD.flowTempC100)
    const ret = val(row, RAD.returnTempC100)
    const mwt = water(f, flow, ret, 'delta_t_c')
    let output: number | null
    if (isUfhManifold(r)) {
      const recorded = val(row, RAD.ufhFlowLph)
      const out = ufhManifoldOutput({
        radiator: r,
        flowTemp: flow,
        returnTemp: ret,
        heatMeterFlow: val(h, H.flowLph),
        heatingKnown: heatingRunning !== null,
        spaceHeating,
        recordedFlowLph: recorded,
      })
      output = out.heatOutput
      // The record's own flow is sent from the record.
      if (recorded === null && out.flowLph !== null) f.ufh_flow_lph = out.flowLph
    } else {
      const room = roomOf.get(r.radiatorId)
      const rt = room ? roomTemp(room) : undefined
      if (mwt !== null && rt !== null && rt !== undefined) f.room_delta_t_c = c(mwt - rt)
      output = radiatorOutput({ flowTemp: flow, returnTemp: ret, roomTemp: rt, ratedOutputDt50: r.output, heating: heating && !defrosting }).heatOutput
    }
    if (output !== null) f.output_w = output
    outputs.set(r.radiatorId, output)
    radiators.set(r.radiatorId, f)
  }

  // UFH totals, as updateUfhOutputs.
  const manifolds = layout.radiators.filter(isUfhManifold)
  let ufhKnown = manifolds.length > 0
  let ufhTotal = 0
  for (const m of manifolds) {
    const o = outputs.get(m.radiatorId) ?? null
    if (o === null) ufhKnown = false
    else ufhTotal += o
  }

  // Rooms.
  const rooms = new Map<number, Fields>()
  let assigned = 0
  let predicted = 0
  let measured = 0
  let anyMeasured = false
  for (const room of layout.rooms) {
    const row = t.rooms.get(room.roomId)
    const temp = val(row, R.currentTempC100)
    const shares = room.ufhShares ?? []
    let ufhInput: number | null | undefined = undefined
    if (shares.length) {
      ufhInput = val(row, R.ufhInputW)
      if (ufhInput === null) {
        let sum: number | null = 0
        for (const s of shares) {
          const m = layout.radiators.find(r => r.radiatorId === s.emitterId)
          if (!m || !isUfhManifold(m)) continue
          const o = outputs.get(m.radiatorId) ?? null
          if (o === null) {
            sum = null
            break
          }
          sum += Math.floor((o * s.pct) / 100)
        }
        ufhInput = sum === null ? null : Math.min(sum, 0xffff)
      }
    }
    const known = room.radiatorIds
      .filter(id => {
        const r = layout.radiators.find(x => x.radiatorId === id)
        return r && !isUfhManifold(r)
      })
      .map(id => outputs.get(id) ?? null)
      .filter((o): o is number => o !== null)
    const hl = roomHeatLoss({
      outdoorTemp: outdoor,
      roomTemp: temp,
      targetTemp: val(row, R.targetTempC100) ?? room.targetTemperature,
      predictedPerDegree: room.heatLossPerDegree,
      radiatorOutputs: known,
      ufhInput,
    })
    assigned += ufhInput ?? 0
    predicted += hl.predictedAtCurrent
    measured += hl.measuredAtCurrent
    if (hl.hasMeasured) anyMeasured = true
    if (!row) continue

    const f: Fields = {}
    const target = val(row, R.targetTempC100)
    if (temp !== null && target !== null) f.target_delta_c = c(temp - target)
    if (temp !== null && outdoor !== null) f.outdoor_delta_t_c = c(temp - outdoor)
    const radiatorInput = known.length ? known.reduce((a, b) => a + b, 0) : null
    if (radiatorInput !== null) f.radiator_input_w = radiatorInput
    // The record's own UFH input is sent from the record.
    if (ufhInput !== null && ufhInput !== undefined && val(row, R.ufhInputW) === null) f.ufh_input_w = ufhInput
    if (radiatorInput !== null || (ufhInput !== null && ufhInput !== undefined)) f.heat_input_w = (radiatorInput ?? 0) + (ufhInput ?? 0)
    if (hl.hasPredicted && temp !== null) f.predicted_heat_loss_w = hl.predictedAtCurrent
    if (hl.hasMeasured) {
      f.measured_heat_loss_w = hl.measuredAtCurrent
      f.measured_w_per_k = hl.measuredPerDegree
    }
    rooms.set(room.roomId, f)
  }

  // Home.
  const home: Fields = {}
  if (h) {
    water(home, val(h, H.flowTempC100), val(h, H.returnTempC100), 'system_delta_t_c')
    const indoor = val(h, H.averageInternalTempC100)
    if (indoor !== null && outdoor !== null) home.indoor_outdoor_delta_t_c = c(indoor - outdoor)

    const radOutputs = layout.radiators.filter(r => !isUfhManifold(r)).map(r => outputs.get(r.radiatorId) ?? null)
    const radiatorTotal = radOutputs.some(o => o !== null) ? radOutputs.reduce<number>((a, o) => a + (o ?? 0), 0) & 0xffff : null
    const ufh = ufhKnown ? Math.min(ufhTotal, 0xffff) : null
    if (radiatorTotal !== null) home.radiator_output_w = radiatorTotal
    if (ufh !== null) {
      home.ufh_output_w = ufh
      home.ufh_unassigned_w = ufhTotal > assigned ? ufhTotal - assigned : 0
    }
    if (radiatorTotal !== null || ufh !== null) home.emitter_output_w = (radiatorTotal ?? 0) + (ufh ?? 0)
    if (outdoor !== null) {
      home.predicted_heat_loss_w = predicted
      if (anyMeasured) home.measured_heat_loss_w = measured
    }

    const elec = val(h, H.elecPowerW)
    const price = val(h, H.priceE4)
    if (elec !== null && price !== null) home.electricity_cost_per_h = round(((elec / 1000) * price) / 10000, 6)
  }
  return { home, rooms, radiators }
}
