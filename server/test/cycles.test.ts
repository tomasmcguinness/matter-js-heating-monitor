// Port of firmware/test_host/test_mcp.c: cycle detection, the point caps,
// series ids and timestamp handling, with the same synthetic night:
//
//   00:00-01:10  heating, about 3.5 kW heat for 0.7 kW electrical
//   01:35-02:35  hot water, about 6 kW heat for 2.5 kW electrical
//   02:35        changeover straight into heating, with a single 30 kW heat
//                sample as the diverter valve moves
//   02:35-03:10, 03:35-04:10, 04:35-05:10, 05:35-06:00  heating, 35 on 25 off
//
// and in every off period a pump-only blip: about 2 kW of heat at near-zero
// electrical. vitest runs with TZ=Europe/London (vitest.config.ts).

import { describe, expect, it } from 'vitest'
import { CycleDetector, CycleMode, cycleHeatIsPlausible, type CycleRun, type CycleSample } from '../src/domain/cycles.js'
import { MCP_AUTO_MAX_POINTS, MCP_HARD_MAX_POINTS, MCP_SERIES, formatTime, instanceSeriesIds, parseTime, planInterval, resolveSeries } from '../src/domain/series.js'
import { KIND_HOME, KIND_RADIATOR, KIND_ROOM } from '../src/storage/index.js'

const STEP_S = 5
const NIGHT = 1768435200 // 2026-01-15T00:00:00Z, which is also local midnight
const AT = (h: number, m: number) => NIGHT + h * 3600 + m * 60
const MAX_RUNS = 64
const OPTIONS = { onThresholdW: 300, minGapS: 120, minRunS: 60, ratedOutputW: 8000 }

const within = (ts: number, from: number, to: number) => ts >= from && ts < to

function nightSample(ts: number): CycleSample {
  const heating =
    within(ts, AT(0, 0), AT(1, 10)) ||
    within(ts, AT(2, 35), AT(3, 10)) ||
    within(ts, AT(3, 35), AT(4, 10)) ||
    within(ts, AT(4, 35), AT(5, 10)) ||
    within(ts, AT(5, 35), AT(6, 0))
  const dhw = within(ts, AT(1, 35), AT(2, 35))
  const blip =
    within(ts, AT(1, 20), AT(1, 22)) || within(ts, AT(3, 20), AT(3, 22)) || within(ts, AT(4, 20), AT(4, 22)) || within(ts, AT(5, 20), AT(5, 22))
  return {
    ts,
    stepS: STEP_S,
    elecW: dhw ? 2500 : heating ? 700 : 20,
    heatW: ts === AT(2, 35) ? 30000 : dhw ? 6000 : heating ? 3500 : blip ? 2000 : 0,
    flowC100: dhw ? 5200 : heating ? 3500 : 2800,
    returnC100: dhw ? 4600 : heating ? 3000 : 2700,
    outdoorC100: 400,
    heating: heating ? 1 : 0,
    dhw: dhw ? 1 : 0,
  }
}

const minutesIn = (ts: number) => (ts - NIGHT) / 60
const cop = (r: CycleRun) => r.copHeatWs / r.copElecWs

describe('cycle detection', () => {
  it('finds the six runs of the synthetic night and summarises them', () => {
    const d = new CycleDetector(OPTIONS, NIGHT, AT(6, 0), MAX_RUNS)
    for (let ts = NIGHT; ts < AT(6, 0); ts += STEP_S) d.add(nightSample(ts))
    d.finish()
    const runs = d.runs

    // The six runs and nothing else: no pump-only blip became one.
    const expected = [
      [0, 70, CycleMode.Heating],
      [95, 155, CycleMode.Dhw],
      [155, 190, CycleMode.Heating],
      [215, 250, CycleMode.Heating],
      [275, 310, CycleMode.Heating],
      [335, 360, CycleMode.Heating],
    ]
    expect(runs.length).toBe(6)
    expect(d.truncated).toBe(false)
    runs.forEach((r, i) => {
      expect(minutesIn(r.startTs)).toBe(expected[i][0])
      expect(minutesIn(r.endTs)).toBe(expected[i][1])
      expect(r.mode).toBe(expected[i][2])
    })

    // Hot water is split from the heating it changes over into, which is not a compressor start.
    expect(runs[1].offAfterS).toBe(0)
    expect(runs[1].compressorStart).toBe(true)
    expect(runs[2].compressorStart).toBe(false)

    // The 30 kW changeover spike is out of that run's heat figures, and only that run lost one.
    expect(runs[2].excluded).toBe(1)
    expect(runs[2].maxHeatW).toBe(3500)
    expect(runs[2].heatSumW / runs[2].heatN).toBe(3500)
    expect(cop(runs[2])).toBeCloseTo(5.0, 9)
    expect(runs[2].heatWs / 3.6e6).toBeCloseTo((3.5 * (35 * 60 - STEP_S)) / 3600, 9)
    runs.forEach((r, i) => i === 2 || expect(r.excluded).toBe(0))

    // Per-run energy, COP and temperatures.
    expect(runs[0].elecSumW / runs[0].elecN).toBe(700)
    expect(runs[0].heatWs / 3.6e6).toBeCloseTo((3.5 * 70) / 60, 9)
    expect(runs[0].elecWs / 3.6e6).toBeCloseTo((0.7 * 70) / 60, 9)
    expect(cop(runs[0])).toBeCloseTo(5.0, 9)
    expect(runs[0].flowSumC100 / runs[0].flowN).toBe(3500)
    expect(runs[0].returnSumC100 / runs[0].returnN).toBe(3000)
    expect(runs[0].flowAtStopC100).toBe(3500)
    expect(runs[0].offAfterS).toBe(25 * 60)
    expect(cop(runs[1])).toBeCloseTo(2.4, 9)
    expect(runs[1].flowAtStopC100).toBe(5200)

    // Cut by the period at both ends; the last run has no off time.
    expect(runs[0].clipped && runs[5].clipped).toBe(true)
    expect([1, 2, 3, 4].some(i => runs[i].clipped)).toBe(false)
    expect(runs[5].offAfterS).toBe(-1)

    const s = d.summarise()
    expect(s.periodHours).toBeCloseTo(6, 9)
    expect(s.dataCoveragePct).toBeCloseTo(100, 9)
    expect(s.modeRecorded).toBe(true)
    expect([s.runs, s.heatingRuns, s.dhwRuns]).toEqual([6, 5, 1])
    // Four compressor starts into heating in six hours; the changeover at 02:35 is not one.
    expect(s.heatingStartsPerHour).toBeCloseTo(4 / 6, 9)
    expect(s.medianHeatingRunMin).toBe(35)
    expect(s.medianOffMin).toBe(25)
    expect(s.copHeating).toBeCloseTo(5.0, 9)
    expect(s.copDhw).toBeCloseTo(2.4, 9)
    expect(s.dhwHeatKwh).toBeCloseTo(6.0, 9)
    expect(s.dhwElecKwh).toBeCloseTo(2.5, 9)
    expect(s.heatingElecKwh).toBeCloseTo((0.7 * 200) / 60, 9)
    expect(s.elecKwh).toBeCloseTo(2.5 + (0.7 * 200) / 60, 9)
    // 100 minutes off at 20 W of standby.
    expect(s.elecKwhOutsideRuns).toBeCloseTo((0.02 * 100) / 60, 9)
    expect(s.meanOutdoorC).toBeCloseTo(4.0, 9)
    expect(s.excludedHeatSamples).toBe(1)
  })

  type Stretch = [seconds: number, elecW: number, holeBeforeS?: number]

  /** Stretches of constant electrical input, with no mode recorded. */
  function runStretches(stretches: Stretch[]): CycleDetector {
    const total = stretches.reduce((t, [s, , h = 0]) => t + s + h, 0)
    const d = new CycleDetector(OPTIONS, 0, total, MAX_RUNS)
    let ts = 0
    for (const [seconds, elecW, hole = 0] of stretches) {
      ts += hole
      for (let t = 0; t < seconds; t += STEP_S, ts += STEP_S) {
        d.add({ ts, stepS: STEP_S, elecW, heatW: elecW * 4, flowC100: null, returnC100: null, outdoorC100: null, heating: -1, dhw: -1 })
      }
    }
    d.finish()
    return d
  }

  it('merges short gaps, splits long ones, drops short runs and ends runs at holes', () => {
    // A gap shorter than min_gap_s is part of the run.
    let d = runStretches([[600, 800], [60, 50], [600, 800]])
    expect(d.runs.length).toBe(1)
    expect(d.runs[0].endTs - d.runs[0].startTs).toBe(21 * 60)

    // One of min_gap_s or longer is not.
    d = runStretches([[600, 800], [120, 50], [600, 800]])
    expect(d.runs.length).toBe(2)
    expect(d.runs[0].offAfterS).toBe(120)
    expect(d.runs[0].endTs).toBe(600)

    // A run shorter than min_run_s is dropped.
    d = runStretches([[300, 50], [30, 1000], [300, 50], [600, 800]])
    expect(d.runs.length).toBe(1)
    expect(d.runs[0].startTs).toBe(630)

    // With no mode recorded a run's mode is unknown, and it is not a heating run.
    d = runStretches([[300, 50], [600, 800], [300, 50]])
    expect(d.runs.length).toBe(1)
    expect(d.runs[0].mode).toBe(CycleMode.Unknown)
    expect(d.runs[0].clipped).toBe(false)
    const s = d.summarise()
    expect(s.modeRecorded).toBe(false)
    expect(s.heatingRuns).toBe(0)
    expect(s.copHeating).toBeNull()
    expect(s.copAll).not.toBeNull()

    // A hole in the data ends a run.
    expect(runStretches([[600, 800], [600, 800, 3600]]).runs.length).toBe(2)

    // More runs than there is room for are counted as truncated, not kept.
    const many: Stretch[] = []
    for (let i = 0; i < MAX_RUNS + 4; i++) many.push([300, 800], [300, 50])
    d = runStretches(many)
    expect(d.runs.length).toBe(MAX_RUNS)
    expect(d.truncated).toBe(true)
  })

  it('does not split a run for a brief flicker of the mode flags', () => {
    const d = new CycleDetector(OPTIONS, 0, 1800, MAX_RUNS)
    // Heating throughout, bar 20 s where the flag reads hot water and 30 s where it reads neither.
    for (let ts = 0; ts < 1800; ts += STEP_S) {
      const flicker = ts >= 600 && ts < 620
      const neither = ts >= 900 && ts < 930
      d.add({
        ts,
        stepS: STEP_S,
        elecW: 700,
        heatW: 3500,
        flowC100: null,
        returnC100: null,
        outdoorC100: null,
        heating: flicker || neither ? 0 : 1,
        dhw: flicker ? 1 : 0,
      })
    }
    d.finish()
    expect(d.runs.length).toBe(1)
    expect(d.runs[0].mode).toBe(CycleMode.Heating)
    expect(d.runs[0].endTs - d.runs[0].startTs).toBe(1800)
  })

  it('judges heat samples by rated output and instantaneous COP', () => {
    // Above three times the rated output.
    expect(cycleHeatIsPlausible(24001, 3000, 8000)).toBe(false)
    expect(cycleHeatIsPlausible(24000, 3000, 8000)).toBe(true)
    // An instantaneous COP above 10, including heat for no electricity.
    expect(cycleHeatIsPlausible(7001, 700, 8000)).toBe(false)
    expect(cycleHeatIsPlausible(7000, 700, 8000)).toBe(true)
    expect(cycleHeatIsPlausible(2000, 0, 8000)).toBe(false)
    // Nothing to judge it by, and heat being taken from the house.
    expect(cycleHeatIsPlausible(3500, null, 8000)).toBe(true)
    expect(cycleHeatIsPlausible(-1500, 900, 8000)).toBe(true)
  })
})

describe('get_series planning and series ids', () => {
  it('caps points', () => {
    // A day with no interval named: at most 1000 points, on a whole number of samples.
    expect(planInterval(86400, 0, 5)).toEqual({ ok: true, interval: 90 })
    expect(86400 / 90).toBeLessThanOrEqual(MCP_AUTO_MAX_POINTS)
    // Never finer than the samples themselves.
    expect(planInterval(600, 0, 5)).toEqual({ ok: true, interval: 5 })
    // A month.
    const month = planInterval(31 * 86400, 0, 5)
    expect(month.ok && Math.ceil((31 * 86400) / month.interval)).toBeLessThanOrEqual(MCP_AUTO_MAX_POINTS)
    // Over 5000 points is refused, with the interval that would fit.
    expect(planInterval(86400, 5, 5)).toEqual({ ok: false, emptyRange: false, minInterval: 18 })
    // Exactly 5000 is allowed; one second more is not.
    expect(planInterval(MCP_HARD_MAX_POINTS * 5, 5, 5)).toEqual({ ok: true, interval: 5 })
    expect(planInterval(MCP_HARD_MAX_POINTS * 5 + 1, 5, 5).ok).toBe(false)
    expect(planInterval(0, 0, 5)).toEqual({ ok: false, emptyRange: true })
  })

  it('resolves series ids', () => {
    expect(MCP_SERIES.find(s => s.id === 'heat_output_w')).toBeDefined()
    expect(MCP_SERIES.find(s => s.id === 'heating_running')?.field).toBe(11)
    expect(MCP_SERIES.find(s => s.id === 'target_flow_c')).toBeUndefined()

    expect(resolveSeries('heating_running')).toMatchObject({ kind: KIND_HOME, field: 11 })
    expect(resolveSeries('room_4_temp_c')).toMatchObject({ kind: KIND_ROOM, inst: 4, field: 0, divisor: 100 })
    expect(resolveSeries('radiator_12_flow_temp_c')).toMatchObject({ kind: KIND_RADIATOR, inst: 12, field: 0 })
    expect(resolveSeries('radiator_255_return_temp_c')).toMatchObject({ inst: 255, field: 1 })
    expect(resolveSeries('room_0_temp_c')).toMatchObject({ inst: 0 })
    // Not capped at 255 here: the registries are not.
    expect(resolveSeries('room_256_temp_c')).toMatchObject({ inst: 256 })
    for (const bad of ['room_01_temp_c', 'room__temp_c', 'room_+1_temp_c', 'room_1_temp_c ', 'room_1_flow_temp_c', 'radiator_3_temp_c']) {
      expect(resolveSeries(bad), bad).toBeUndefined()
    }
  })

  it("resolves this port's recorded and derived series ids", () => {
    expect(resolveSeries('heating_setpoint_c')).toMatchObject({ kind: KIND_HOME, field: 20, divisor: 100 })
    expect(resolveSeries('electricity_price')).toMatchObject({ field: 25, divisor: 10000, decimals: 4 })
    expect(resolveSeries('emitter_output_w')).toMatchObject({ kind: KIND_HOME, derived: 'emitter_output_w', needsAll: true })
    expect(resolveSeries('system_delta_t_c')).not.toHaveProperty('needsAll')
    expect(resolveSeries('room_3_target_temp_c')).toMatchObject({ kind: KIND_ROOM, inst: 3, field: 2, divisor: 100 })
    expect(resolveSeries('room_3_heat_input_w')).toMatchObject({ kind: KIND_ROOM, inst: 3, derived: 'heat_input_w' })
    expect(resolveSeries('room_3_ufh_input_w')).toMatchObject({ derived: 'ufh_input_w', recordedField: 4 })
    // Ends in _delta_t_c too; the digits keep the two apart.
    expect(resolveSeries('radiator_9_room_delta_t_c')).toMatchObject({ kind: KIND_RADIATOR, inst: 9, derived: 'room_delta_t_c' })
    expect(resolveSeries('radiator_9_delta_t_c')).toMatchObject({ inst: 9, derived: 'delta_t_c' })
    expect(resolveSeries('radiator_9_ufh_flow_lph')).toMatchObject({ derived: 'ufh_flow_lph', recordedField: 4 })
    expect(instanceSeriesIds(KIND_RADIATOR, 9, { manifold: true })).not.toContain('radiator_9_room_delta_t_c')
    expect(instanceSeriesIds(KIND_RADIATOR, 9)).not.toContain('radiator_9_ufh_flow_lph')
    for (const id of [...instanceSeriesIds(KIND_ROOM, 3, { ufhShares: true }), ...instanceSeriesIds(KIND_RADIATOR, 9), ...instanceSeriesIds(KIND_RADIATOR, 9, { manifold: true })]) {
      expect(resolveSeries(id), id).toBeDefined()
    }
  })
})

describe('MCP timestamps', () => {
  it('parses wall-clock and offset times', () => {
    // No offset: wall-clock time in the house.
    expect(parseTime('2026-07-01T00:00', false)).toBe(1782860400) // 2026-06-30T23:00Z
    expect(parseTime('2026-01-15T00:00:00', false)).toBe(NIGHT)
    expect(parseTime('2026-07-01', false)).toBe(1782860400)
    expect(parseTime('2026-07-01T00:00', true)).toBe(1782864000)
    // An explicit offset is taken as given.
    expect(parseTime('2026-07-01T00:00:00Z', false)).toBe(1782864000)
    expect(parseTime('2026-07-01T00:00:00+02:00', false)).toBe(1782856800)
    expect(parseTime('2026-07-01T00:00:00.250-0100', false)).toBe(1782867600)

    expect(parseTime('yesterday', false)).toBeUndefined()
    expect(parseTime('2026-13-01', false)).toBeUndefined()
    expect(parseTime('2026-07-01T00:00 please', false)).toBeUndefined()
  })

  it('formats in the local zone or UTC', () => {
    expect(formatTime(1782860400, false)).toBe('2026-07-01T00:00:00+01:00')
    expect(formatTime(NIGHT + 6 * 3600 + 1800, false)).toBe('2026-01-15T06:30:00+00:00')
    expect(formatTime(1782860400, true)).toBe('2026-06-30T23:00:00Z')
  })
})
