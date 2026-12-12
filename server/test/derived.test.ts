// The figures worked out from a history tick (domain/derived.ts), and the
// columns this port appends to the records.

import { describe, expect, it } from 'vitest'
import { H, KIND_HOME, fieldCount, type StoredRadiator, type StoredRoom } from '../src/storage/index.js'
import { deriveTick, type Row, type Tick } from '../src/domain/derived.js'
import { homeRow, radiatorRow, roomRow } from '../src/domain/history.js'
import { emptyHomeLive } from '../src/domain/home.js'
import { EMITTER_TYPE_UFH_MANIFOLD } from '../src/domain/ufh.js'

const none = { nodeId: 0, endpointId: 0 }
const room: StoredRoom = {
  roomId: 1,
  name: 'Living room',
  mqttName: '',
  targetTemperature: 2100,
  heatLossPerDegree: 150,
  temperatureSensor: { nodeId: 7, endpointId: 1 },
  radiatorIds: [2],
  ufhShares: [{ emitterId: 5, pct: 50 }],
}
const radiator: StoredRadiator = { radiatorId: 2, name: 'Bay', mqttName: '', type: 1, output: 1000, flowSensor: none, returnSensor: none }
// 2 loops of 2.0 l/min (240 l/h) at 1000 l/h through the heat meter.
const manifold: StoredRadiator = {
  radiatorId: 5,
  name: 'UFH',
  mqttName: '',
  type: EMITTER_TYPE_UFH_MANIFOLD,
  output: 0,
  flowSensor: none,
  returnSensor: none,
  ufhLoopCount: 2,
  ufhPoints: [{ refFlowLph: 1000, calibratedAt: 0, loopFlowDlpm: [20, 20] }],
}
const layout = { rooms: [room], radiators: [radiator, manifold] }

function home(over: Partial<Record<keyof typeof H, number | null>> = {}): Row {
  const r: Row = new Array(fieldCount(KIND_HOME)).fill(null)
  const v = { heatPowerW: 1700, elecPowerW: 1000, flowTempC100: 4500, returnTempC100: 4000, flowLph: 1000, outdoorTempC100: 500, averageInternalTempC100: 2000, heatingRunning: 1, dhwRunning: 0, defrosting: 0, priceE4: 2500, ...over }
  for (const [k, x] of Object.entries(v)) r[H[k as keyof typeof H]] = x
  return r
}

const tick = (h: Row, roomR: Row = roomRow(2000, 2100), rad: Row = radiatorRow(4000, 3500), man: Row = radiatorRow(3000, 2500)): Tick => ({
  home: h,
  rooms: new Map([[1, roomR]]),
  radiators: new Map([
    [2, rad],
    [5, man],
  ]),
})

describe('derived figures', () => {
  it('works out delta T, output, heat input, heat loss and cost', () => {
    const d = deriveTick(tick(home()), layout)
    // MWT 37.5 against the room's 20: 17.5 K, 255 W from 1000 W at dT 50.
    expect(d.radiators.get(2)).toEqual({ delta_t_c: 5, mean_water_temp_c: 37.5, room_delta_t_c: 17.5, output_w: 255 })
    // 240 l/h x 4186 x 5 K / 3600.
    expect(d.radiators.get(5)).toEqual({ delta_t_c: 5, mean_water_temp_c: 27.5, ufh_flow_lph: 240, output_w: 1395 })
    // Half the manifold: 697 W; 255 + 697 = 952 W over 15 K.
    expect(d.rooms.get(1)).toEqual({
      target_delta_c: -1,
      outdoor_delta_t_c: 15,
      radiator_input_w: 255,
      ufh_input_w: 697,
      heat_input_w: 952,
      predicted_heat_loss_w: 2250,
      measured_heat_loss_w: 945,
      measured_w_per_k: 63,
    })
    expect(d.home).toEqual({
      system_delta_t_c: 5,
      mean_water_temp_c: 42.5,
      indoor_outdoor_delta_t_c: 15,
      radiator_output_w: 255,
      ufh_output_w: 1395,
      ufh_unassigned_w: 698,
      emitter_output_w: 1650,
      predicted_heat_loss_w: 2250,
      measured_heat_loss_w: 945,
      electricity_cost_per_h: 0.25,
    })
  })

  it("prefers a record's own UFH flow and input to the settings now", () => {
    const d = deriveTick(tick(home(), roomRow(2000, 2100, 700), radiatorRow(4000, 3500), radiatorRow(3000, 2500, 300)), layout)
    // The flow is in the record, so not repeated.
    expect(d.radiators.get(5)).toEqual({ delta_t_c: 5, mean_water_temp_c: 27.5, output_w: 1744 })
    expect(d.rooms.get(1)).toMatchObject({ radiator_input_w: 255, heat_input_w: 955 })
    expect(d.rooms.get(1)).not.toHaveProperty('ufh_input_w')
  })

  it('gives no output outside space heating and during a defrost', () => {
    for (const over of [{ heatingRunning: 0 }, { defrosting: 1 }, { heatPowerW: -500, defrosting: null }]) {
      const d = deriveTick(tick(home(over)), layout)
      expect(d.radiators.get(2)!.output_w).toBe(0)
      expect(d.radiators.get(5)!.output_w).toBe(0)
    }
    // Hot water stops the manifold only.
    const d = deriveTick(tick(home({ dhwRunning: 1 })), layout)
    expect(d.radiators.get(2)!.output_w).toBe(255)
    expect(d.radiators.get(5)!.output_w).toBe(0)
  })

  it('leaves out what is not known', () => {
    const d = deriveTick(tick(home({ outdoorTempC100: null, heatingRunning: null, priceE4: null }), roomRow(null, 2100), radiatorRow(4000, null)), layout)
    expect(d.radiators.get(2)).toEqual({})
    expect(d.radiators.get(5)).toEqual({ delta_t_c: 5, mean_water_temp_c: 27.5 })
    expect(d.rooms.get(1)).toEqual({})
    expect(d.home).toEqual({ system_delta_t_c: 5, mean_water_temp_c: 42.5 })
    // A series with no record gets nothing.
    expect(deriveTick({ home: null, rooms: new Map(), radiators: new Map() }, layout)).toEqual({ home: {}, rooms: new Map(), radiators: new Map() })
  })
})

describe("this port's history columns", () => {
  it("records the heat pump's setpoints, tank, demand, power and the price after the firmware's", () => {
    const r = homeRow(emptyHomeLive(), { heatingSetpoint: 3850, dhwSetpoint: 5000, dhwTemperature: 4712, dhwHeatDemand: 4, heatPumpPower: 812_400, priceE4: -153 })
    expect(r).toHaveLength(26)
    expect(r.slice(0, 20).every(v => v === null)).toBe(true)
    expect(r.slice(20)).toEqual([3850, 5000, 4712, 4, 812, -153])
    expect(homeRow(emptyHomeLive()).slice(20)).toEqual([null, null, null, null, null, null])
  })

  it("records a room's UFH input and a manifold's flow", () => {
    expect(roomRow(2050, 2100, 697)).toEqual([2050, null, 2100, null, 697])
    expect(radiatorRow(3000, 2500, 240)).toEqual([3000, 2500, null, null, 240])
    expect(radiatorRow(3000, 2500)).toEqual([3000, 2500, null, null, null])
  })
})
