// Ports firmware/test_host/test_ufh_curve.c, test_heat_balance.c, test_totals.c
// (defrost) and test_comfort.c.

import { describe, expect, it } from 'vitest'
import { ufhCurveFlow, ufhCurveIsExtrapolated, addUfhPoint, ufhManifoldOutput, ufhPrediction } from '../src/domain/ufh.js'
import { balanceAdd, balanceRecord, balanceWh, emptyBucket, type BalanceSample } from '../src/domain/balance.js'
import { defrostAccumulate, defrostAdd, emptyDefrost, emptyTotals, totalsAdd } from '../src/domain/history.js'
import { COMFORT_BAND_C100, comfortAdd, emptySplit, scanRoomDay } from '../src/domain/comfort.js'
import { H, KIND_HOME, KIND_ROOM, fieldCount, type SeriesDay, type StoredRadiator } from '../src/storage/index.js'

describe('UFH curve (test_ufh_curve.c)', () => {
  it('has no flow and is extrapolated everywhere with no points', () => {
    expect(ufhCurveFlow([], [], 1000)).toBe(0)
    expect(ufhCurveIsExtrapolated([], 1000)).toBe(true)
  })

  it('scales one point in proportion', () => {
    expect(ufhCurveFlow([1113], [324], 1113)).toBe(324)
    expect(ufhCurveFlow([1113], [324], 1268)).toBe(369)
    expect(ufhCurveFlow([1113], [324], 0)).toBe(0)
    expect(ufhCurveIsExtrapolated([1113], 1113)).toBe(false)
    expect(ufhCurveIsExtrapolated([1113], 1268)).toBe(true)
  })

  it('draws a straight line between two points, proportional outside', () => {
    const h = [1000, 1400]
    const m = [300, 340]
    expect(ufhCurveFlow(h, m, 1000)).toBe(300)
    expect(ufhCurveFlow(h, m, 1400)).toBe(340)
    expect(ufhCurveFlow(h, m, 1200)).toBe(320)
    expect(ufhCurveFlow(h, m, 1100)).toBe(310)
    expect(ufhCurveFlow(h, m, 500)).toBe(150)
    expect(ufhCurveFlow(h, m, 1750)).toBe(425)
    expect(ufhCurveIsExtrapolated(h, 1200)).toBe(false)
    expect(ufhCurveIsExtrapolated(h, 999)).toBe(true)
    expect(ufhCurveIsExtrapolated(h, 1401)).toBe(true)
  })

  it('follows a falling middle stretch', () => {
    const h = [900, 1100, 1300]
    const m = [330, 320, 360]
    expect(ufhCurveFlow(h, m, 1000)).toBe(325)
    expect(ufhCurveFlow(h, m, 1100)).toBe(320)
    expect(ufhCurveFlow(h, m, 1200)).toBe(340)
    expect(ufhCurveFlow(h, m, 450)).toBe(165)
  })
})

describe('UFH calibration points and output', () => {
  const manifold = (): StoredRadiator => ({
    radiatorId: 14,
    name: 'UFH',
    mqttName: '',
    type: 100,
    output: 0,
    flowSensor: { nodeId: 1, endpointId: 1 },
    returnSensor: { nodeId: 1, endpointId: 2 },
  })

  it('replaces a point within 3% and refuses a ninth or another loop count', () => {
    const r = manifold()
    expect(addUfhPoint(r, [18, 18, 18], 1113, 0)).toEqual({ ok: true, replaced: false })
    expect(addUfhPoint(r, [19, 20, 20], 1261, 0)).toEqual({ ok: true, replaced: false })
    // 1140 is within 3% of 1113.
    expect(addUfhPoint(r, [17, 17, 17], 1140, 0)).toEqual({ ok: true, replaced: true })
    expect(r.ufhPoints!.map(p => p.refFlowLph)).toEqual([1140, 1261])
    expect(addUfhPoint(r, [10, 10], 900, 0)).toEqual({ ok: false, error: 'loopCount' })
    for (let f = 300; r.ufhPoints!.length < 8; f += 100) addUfhPoint(r, [10, 10, 10], f, 0)
    expect(addUfhPoint(r, [10, 10, 10], 5000, 0)).toEqual({ ok: false, error: 'full' })
  })

  it('works out a manifold output only while space heating', () => {
    const r = manifold()
    addUfhPoint(r, [18, 18, 18], 1113, 0) // 324 l/h
    const base = { radiator: r, flowTemp: 3500, returnTemp: 3000, heatMeterFlow: 1113, heatingKnown: true, spaceHeating: true }
    // 324 l/h x 5 K: 324 x 500 x 4186 / 360000 = 1883 W.
    expect(ufhManifoldOutput(base)).toEqual({ flowLph: 324, heatOutput: 1883 })
    expect(ufhManifoldOutput({ ...base, spaceHeating: false })).toEqual({ flowLph: 324, heatOutput: 0 })
    expect(ufhManifoldOutput({ ...base, returnTemp: 3460 })).toEqual({ flowLph: 324, heatOutput: 0 })
    expect(ufhManifoldOutput({ ...base, heatMeterFlow: null })).toEqual({ flowLph: null, heatOutput: null })
    expect(ufhManifoldOutput({ ...base, radiator: manifold() })).toEqual({ flowLph: null, heatOutput: null })
  })

  it('predicts the curve with the points in place', () => {
    const r = manifold()
    addUfhPoint(r, [18, 18, 18], 1113, 0)
    const p = ufhPrediction(r, null)
    // top = 1113 x 5/4 = 1391, step 50 (1391/50 = 27), rounded up to 1400.
    expect(p[0]).toEqual({ heatMeterFlowLph: 0, manifoldFlowLph: 0, extrapolated: true, point: false })
    expect(p.find(e => e.point)).toEqual({ heatMeterFlowLph: 1113, manifoldFlowLph: 324, extrapolated: false, point: true })
    expect(p[p.length - 1].heatMeterFlowLph).toBe(1400)
    expect(p).toHaveLength(29 + 1)
  })
})

describe('heat balance (test_heat_balance.c)', () => {
  const heating = (meter: number, rads: number, ufh: number): BalanceSample => ({
    heating: true,
    dhw: false,
    defrosting: false,
    heatMeterKnown: true,
    radiatorsKnown: true,
    ufhKnown: true,
    heatMeterW: meter,
    radiatorsW: rads,
    ufhW: ufh,
  })
  const H0 = 1795960800
  const H1 = H0 + 3600

  it('counts space heating only, in buckets', () => {
    const cur = emptyBucket()
    const s = heating(7000, 4200, 2800)
    expect(balanceAdd(cur, H0, 5, s)).toBeNull()
    expect(cur).toMatchObject({ start: H0, countedS: 5, heatMeterJ: 35000, radiatorsJ: 21000, ufhJ: 14000 })

    expect(balanceAdd(cur, H0, 5, { ...heating(9000, 0, 0), dhw: true })).toBeNull()
    expect(balanceAdd(cur, H0, 5, { ...heating(-6800, 0, 0), defrosting: true })).toBeNull()
    expect(balanceAdd(cur, H0, 5, { ...heating(0, 0, 0), heating: false })).toBeNull()
    expect(cur).toMatchObject({ countedS: 5, unknownS: 0, heatMeterJ: 35000 })

    balanceAdd(cur, H0, 5, { ...heating(7000, 4200, 0), ufhKnown: false })
    balanceAdd(cur, H0, 5, { ...heating(0, 4200, 2800), heatMeterKnown: false })
    balanceAdd(cur, H0, 5, { ...heating(7000, 0, 2800), radiatorsKnown: false })
    expect(cur).toMatchObject({ unknownS: 15, countedS: 5, radiatorsJ: 21000 })

    for (let i = 0; i < 718; i++) expect(balanceAdd(cur, H0, 5, s)).toBeNull()
    expect(cur.countedS).toBe(3595)

    const done = balanceAdd(cur, H1, 5, heating(6000, 3000, 3000))!
    expect(done).toMatchObject({ start: H0, countedS: 3595 })
    expect(cur).toMatchObject({ start: H1, countedS: 5, heatMeterJ: 30000 })

    expect(balanceRecord(done)).toEqual({
      start: H0,
      countedSeconds: 3595,
      unknownSeconds: 15,
      heatMeterWh: 6990,
      radiatorsWh: 4194,
      ufhWh: 2796,
    })

    const later = balanceAdd(cur, H1 + 3 * 3600, 5, s)!
    expect(later).toMatchObject({ start: H1, countedS: 5 })
  })

  it('rounds energy to the nearest Wh, halves away from zero', () => {
    expect(balanceWh(-1800)).toBe(-1)
    expect(balanceWh(-1799)).toBe(0)
    expect(balanceWh(1800)).toBe(1)
  })
})

describe('defrost totals (test_totals.c)', () => {
  const INTERVAL = 5
  const slot = (heat: number | null, elec: number | null, heatingRunning: number | null, dhw: number | null, defrosting: number | null) => {
    const r: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
    r[H.heatPowerW] = heat
    r[H.elecPowerW] = elec
    r[H.heatingRunning] = heatingRunning
    r[H.dhwRunning] = dhw
    r[H.defrosting] = defrosting
    return r
  }
  const run = () => {
    const t = emptyTotals()
    const d = emptyDefrost()
    const add = (r: (number | null)[], times: number) => {
      for (let i = 0; i < times; i++) {
        totalsAdd(t, r, INTERVAL)
        defrostAdd(d, r, INTERVAL)
      }
    }
    return { t, d, add }
  }

  it('is unknown on a day without the flag', () => {
    const { t, d, add } = run()
    add(slot(6000, 1500, 1, 0, null), 100)
    add(slot(null, null, null, null, null), 10)
    expect(d).toMatchObject({ knownSlots: 0, defrostSlots: 0, seconds: 0, heatWs: 0, elecWs: 0 })
    expect(t.overall.elecWs).toBe(1500 * INTERVAL * 100)
  })

  it('is known and zero on a day without a defrost', () => {
    const { d, add } = run()
    add(slot(6000, 1500, 1, 0, 0), 100)
    expect(d).toMatchObject({ knownSlots: 100, defrostSlots: 0, elecWs: 0 })
  })

  it('counts defrosts inside heating and hot water runs', () => {
    const { t, d, add } = run()
    add(slot(6000, 1500, 1, 0, 0), 60)
    add(slot(-3000, 2000, 1, 0, 1), 24)
    add(slot(6000, 1500, 1, 0, 0), 60)
    add(slot(5000, 2500, 0, 1, 0), 60)
    add(slot(-2000, 1800, 0, 1, 1), 12)
    add(slot(0, 20, 0, 0, 0), 30)
    expect(d.knownSlots).toBe(60 + 24 + 60 + 60 + 12 + 30)
    expect(d.defrostSlots).toBe(36)
    expect(d.events).toBe(2)
    expect(d.seconds).toBe(180)
    expect(d.elecWs).toBe((2000 * 24 + 1800 * 12) * INTERVAL)
    expect(d.heatWs).toBe((-3000 * 24 + -2000 * 12) * INTERVAL)
    expect(t.heating.elecWs).toBe((1500 * 120 + 2000 * 24) * INTERVAL)
    expect(t.hotWater.elecWs).toBe((2500 * 60 + 1800 * 12) * INTERVAL)
  })

  it('counts time and heat without electricity, and the reverse', () => {
    const { d, add } = run()
    add(slot(-3000, null, 1, 0, 1), 4)
    add(slot(null, 2000, 1, 0, 1), 6)
    expect(d).toMatchObject({ defrostSlots: 10, seconds: 50, heatWs: -3000 * 4 * INTERVAL, elecWs: 2000 * 6 * INTERVAL })
  })

  it('covers only the recorded part of a day', () => {
    const { d, add } = run()
    add(slot(6000, 1500, 1, 0, null), 50)
    add(slot(-3000, 2000, 1, 0, 1), 6)
    add(slot(6000, 1500, 1, 0, 0), 20)
    expect(d.knownSlots).toBe(26)
    expect(d.elecWs).toBe(2000 * 6 * INTERVAL)
  })

  it('counts one event per defrost, across an unknown slot, and sums days', () => {
    const { d, add } = run()
    add(slot(6000, 1500, 1, 0, 0), 10)
    add(slot(-3000, 2000, 1, 0, 1), 6)
    add(slot(null, null, null, null, null), 2)
    add(slot(-3000, 2000, 1, 0, 1), 6)
    add(slot(6000, 1500, 1, 0, 0), 10)
    add(slot(-3000, 2000, 1, 0, 1), 3)
    expect(d.events).toBe(2)
    expect(d.defrostSlots).toBe(15)
    const sum = emptyDefrost()
    defrostAccumulate(sum, d)
    defrostAccumulate(sum, d)
    expect(sum.events).toBe(4)
    expect(sum.seconds).toBe(2 * 15 * INTERVAL)
    expect(sum.heatWs).toBe(2 * -3000 * 15 * INTERVAL)
  })
})

describe('comfort (test_comfort.c)', () => {
  const INTERVAL = 5
  const BASE = 1767225600
  const day = (kind: typeof KIND_HOME | typeof KIND_ROOM, rows: (number | null)[][]): SeriesDay => ({ kind, interval: INTERVAL, baseTs: BASE, rows })
  const roomRows = (temp: number | null, target: number | null, times: number) =>
    Array.from({ length: times }, () => [temp, null, target, null])
  const homeRows = (heatingRunning: number, dhw: number, times: number) =>
    Array.from({ length: times }, () => {
      const r: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
      r[H.heatingRunning] = heatingRunning
      r[H.dhwRunning] = dhw
      return r
    })

  it('is inclusive on both edges of the band, with a time-weighted offset', () => {
    const s = emptySplit()
    comfortAdd(s, 2100 + COMFORT_BAND_C100, 2100, 10)
    comfortAdd(s, 2100 - COMFORT_BAND_C100, 2100, 10)
    comfortAdd(s, 2100 + COMFORT_BAND_C100 + 1, 2100, 10)
    comfortAdd(s, 1900, 2100, 30)
    comfortAdd(s, null, 2100, 10)
    comfortAdd(s, 2500, null, 10)
    expect(s).toEqual({ onS: 20, overS: 10, underS: 30, offsetCs: 20 * 10 - 20 * 10 + 21 * 10 - 200 * 30 })
  })

  it('judges a day against the recorded target, split by space heating', () => {
    const room = day(KIND_ROOM, [...roomRows(2200, 2100, 10), ...roomRows(2100, 2100, 10), ...roomRows(1800, 1800, 10), ...roomRows(null, 2100, 10)])
    const home = day(KIND_HOME, [...homeRows(1, 0, 10), ...homeRows(1, 1, 10), ...homeRows(0, 0, 20)])
    const rec = scanRoomDay(3, '2026-01-01', room, home, 2100)
    expect(rec).toMatchObject({ roomId: 3, date: '2026-01-01', targetEstimated: false, heatingKnown: true })
    expect(rec.all).toMatchObject({ overS: 10 * INTERVAL, onS: 20 * INTERVAL, underS: 0 })
    expect(rec.heating).toMatchObject({ overS: 10 * INTERVAL, onS: 0, offsetCs: 100 * 10 * INTERVAL })
  })

  it("estimates with today's target, and has no heating split without a home day", () => {
    const room = day(KIND_ROOM, roomRows(2000, null, 12))
    const rec = scanRoomDay(3, '2026-01-01', room, null, 2100)
    expect(rec).toMatchObject({ targetEstimated: true, heatingKnown: false })
    expect(rec.all).toMatchObject({ underS: 12 * INTERVAL, offsetCs: -100 * 12 * INTERVAL })
    expect(rec.heating).toEqual(emptySplit())
    // A room since deleted has no target to estimate with.
    expect(scanRoomDay(3, '2026-01-01', room, null, null).all).toEqual(emptySplit())
  })
})
