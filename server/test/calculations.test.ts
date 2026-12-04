// The heating arithmetic (managers/calculations_manager.cpp), checked against
// hand-worked figures in the firmware's units: 0.01 degC, mW, W.

import { describe, expect, it } from 'vitest'
import { averageInternal, copX100, isHeatBitSet, radiatorOutput, roomHeatLoss } from '../src/domain/calculations.js'

describe('radiator output', () => {
  const base = { flowTemp: 4500, returnTemp: 3500, roomTemp: 2000, ratedOutputDt50: 1500, heating: true }

  it('derates the dT50 rating by (50 / dT)^1.3', () => {
    // MWT 40, room 20: dT 20, factor (50/20)^1.3 = 3.291..., 1500 / 3.291 = 455.7 -> 455
    expect(radiatorOutput(base)).toEqual({ meanWaterTemperature: 4000, heatOutput: 455 })
  })

  it('is 0 W, not absent, while the heat pump is not space heating', () => {
    expect(radiatorOutput({ ...base, heating: false })).toEqual({ meanWaterTemperature: 4000, heatOutput: 0 })
  })

  it('needs both temperatures and a room with a reading', () => {
    expect(radiatorOutput({ ...base, returnTemp: null })).toEqual({ meanWaterTemperature: null, heatOutput: null })
    expect(radiatorOutput({ ...base, roomTemp: undefined })).toEqual({ meanWaterTemperature: null, heatOutput: null })
    expect(radiatorOutput({ ...base, roomTemp: null })).toEqual({ meanWaterTemperature: 4000, heatOutput: null })
  })

  it('takes the magnitude of the difference, and 0 W at no difference', () => {
    expect(radiatorOutput({ ...base, flowTemp: 1000, returnTemp: 1000, roomTemp: 3000 }).heatOutput).toBe(455)
    expect(radiatorOutput({ ...base, flowTemp: 2000, returnTemp: 2000 }).heatOutput).toBe(0)
  })
})

describe('room heat loss', () => {
  const base = { outdoorTemp: -500, roomTemp: 1900, targetTemp: 2100, predictedPerDegree: 50, radiatorOutputs: [600, 400] }

  it('uses the signed indoor - outdoor difference', () => {
    const r = roomHeatLoss(base)
    expect(r.hasPredicted && r.hasMeasured).toBe(true)
    expect(r.predictedAtTarget).toBe(1300) // 26 K * 50
    expect(r.predictedAtCurrent).toBe(1200) // 24 K * 50
    expect(r.measuredPerDegree).toBe(41) // 1000 W / 24 K = 41.67
    expect(r.measuredAtTarget).toBe(1066) // 26 * 41
    expect(r.measuredAtCurrent).toBe(984)
    expect(r.difference).toBeCloseTo(82, 9) // 41 / 50 * 100
  })

  it('works nothing out from a missing reading', () => {
    expect(roomHeatLoss({ ...base, outdoorTemp: null })).toMatchObject({ hasPredicted: false, hasMeasured: false, predictedAtTarget: 0 })
    expect(roomHeatLoss({ ...base, roomTemp: null })).toMatchObject({ hasPredicted: true, hasMeasured: false, predictedAtCurrent: 0 })
    // Every radiator reads 0 W while the heat pump is not heating: that says nothing.
    expect(roomHeatLoss({ ...base, radiatorOutputs: [0, 0] }).hasMeasured).toBe(false)
    expect(roomHeatLoss({ ...base, radiatorOutputs: [] }).hasMeasured).toBe(false)
  })
})

describe('home figures', () => {
  it('derives COP x100 above 50 W, capped at 20.00', () => {
    expect(copX100(3_500_000, 700_000)).toBe(500)
    expect(copX100(3_500_000, 49_999)).toBeNull()
    expect(copX100(0, 700_000)).toBeNull()
    expect(copX100(null, 700_000)).toBeNull()
    expect(copX100(30_000_000, 60_000)).toBe(2000)
  })

  it('averages the rooms that have a reading', () => {
    expect(averageInternal([2000, null, 2101])).toBe(2050)
    expect(averageInternal([null])).toBeNull()
  })

  it('reads the Heat bit of RelayStateBitmap', () => {
    expect(isHeatBitSet(0b001)).toBe(true)
    expect(isHeatBitSet(0b110)).toBe(false)
  })
})
