// Underfloor heating manifolds as emitters (firmware TASK-42): the calibration
// curve (managers/ufh_curve.h), the calibration points
// (radiator_manager.cpp ufh_*) and a manifold's output (update_ufh_outputs in
// calculations_manager.cpp).
//
// A manifold is a radiator record of type EMITTER_TYPE_UFH_MANIFOLD. It has no
// flow meter, so its flow comes from calibration points: each loop's flow read
// off the manifold's gauges during a heating run, paired with the heat meter's
// flow at that moment. Rooms take a percentage of its output instead of listing
// it among their radiators.

import type { StoredRadiator, UfhPoint } from '../storage/index.js'

export const EMITTER_TYPE_UFH_MANIFOLD = 100
export const UFH_MAX_LOOPS = 16
export const UFH_MAX_POINTS = 8
/** The most a loop's gauge can be entered as, in 0.1 l/min. */
export const UFH_MAX_LOOP_FLOW_DLPM = 999
/** A new point this close to an existing one's heat meter flow (percent) is a re-read and replaces it. */
export const UFH_POINT_REPLACE_PCT = 3
/** The most manifolds a single room can take a share of. */
export const ROOM_MAX_UFH_SHARES = 8
/** Under this across the probes (0.01 degC) a manifold is not circulating: 0 W. */
export const UFH_MIN_DELTA_T_C100 = 50
export const WATER_HEAT_CAPACITY_J_PER_KG_K = 4186

export const isUfhManifold = (r: StoredRadiator): boolean => r.type === EMITTER_TYPE_UFH_MANIFOLD

export const ufhIsCalibrated = (r: StoredRadiator): boolean => (r.ufhPoints?.length ?? 0) > 0

/** The sum of a point's loop flows, in l/h (0.1 l/min is 6 l/h). */
export function pointFlowLph(loopCount: number, point: UfhPoint): number {
  let dlpm = 0
  for (let i = 0; i < loopCount; i++) dlpm += point.loopFlowDlpm[i] ?? 0
  return dlpm * 6
}

/**
 * ufh_curve_flow: the manifold's flow at heat meter flow `hm`, from points
 * (h ascending, l/h) and the manifold's flow at each (m, l/h). Between two
 * points, the straight line through them; outside, scaled in proportion from
 * the end point. 0 with no points or an end point at h 0.
 */
export function ufhCurveFlow(h: number[], m: number[], hm: number): number {
  const n = h.length
  if (n === 0) return 0
  const end = hm <= h[0] ? 0 : hm >= h[n - 1] ? n - 1 : n
  if (end < n) return h[end] === 0 ? 0 : Math.floor((m[end] * hm) / h[end])
  for (let i = 0; i + 1 < n; i++) {
    if (hm >= h[i] && hm <= h[i + 1]) {
      const span = h[i + 1] - h[i]
      // C's int64 division truncates toward zero.
      const flow = m[i] + Math.trunc(((hm - h[i]) * (m[i + 1] - m[i])) / span)
      return flow < 0 ? 0 : flow
    }
  }
  return 0
}

/** ufh_curve_is_extrapolated: hm is outside the points, where the flow is only scaled. */
export const ufhCurveIsExtrapolated = (h: number[], hm: number): boolean => h.length === 0 || hm < h[0] || hm > h[h.length - 1]

function curveArrays(r: StoredRadiator): { h: number[]; m: number[] } {
  const points = r.ufhPoints ?? []
  const loops = r.ufhLoopCount ?? 0
  return { h: points.map(p => p.refFlowLph), m: points.map(p => pointFlowLph(loops, p)) }
}

/** ufh_flow_at: the manifold's flow (l/h) at a heat meter flow, or null if it has no points. */
export function ufhFlowAt(r: StoredRadiator, hmFlowLph: number): number | null {
  if (!ufhIsCalibrated(r)) return null
  const { h, m } = curveArrays(r)
  return ufhCurveFlow(h, m, hmFlowLph)
}

export function ufhFlowIsExtrapolated(r: StoredRadiator, hmFlowLph: number): boolean {
  return ufhCurveIsExtrapolated(ufhIsCalibrated(r) ? curveArrays(r).h : [], hmFlowLph)
}

export type AddPointResult = { ok: true; replaced: boolean } | { ok: false; error: 'invalid' | 'loopCount' | 'full' }

/**
 * ufh_add_point (without the save): a point within UFH_POINT_REPLACE_PCT of an
 * existing one's heat meter flow replaces it; otherwise it is inserted in order.
 */
export function addUfhPoint(r: StoredRadiator, loopFlowDlpm: number[], refFlowLph: number, calibratedAt: number): AddPointResult {
  const count = loopFlowDlpm.length
  if (!isUfhManifold(r) || count === 0 || count > UFH_MAX_LOOPS || refFlowLph === 0) return { ok: false, error: 'invalid' }
  if (loopFlowDlpm.some(f => !(f > 0) || f > UFH_MAX_LOOP_FLOW_DLPM)) return { ok: false, error: 'invalid' }
  if (ufhIsCalibrated(r) && r.ufhLoopCount !== count) return { ok: false, error: 'loopCount' }

  const point: UfhPoint = { refFlowLph, calibratedAt, loopFlowDlpm: [...loopFlowDlpm] }
  const points = [...(r.ufhPoints ?? [])]
  const near = points.findIndex(p => Math.abs(p.refFlowLph - refFlowLph) * 100 <= p.refFlowLph * UFH_POINT_REPLACE_PCT)
  let replaced = false
  if (near >= 0) {
    points[near] = point
    replaced = true
  } else {
    if (points.length >= UFH_MAX_POINTS) return { ok: false, error: 'full' }
    points.push(point)
  }
  // Stable, so equal flows keep their order as the firmware's insertion sort does.
  points.sort((a, b) => a.refFlowLph - b.refFlowLph)
  r.ufhPoints = points
  r.ufhLoopCount = count
  return { ok: true, replaced }
}

/** ufh_delete_point: false when there is no such point. */
export function deleteUfhPoint(r: StoredRadiator, index: number): boolean {
  const points = r.ufhPoints ?? []
  if (!Number.isInteger(index) || index < 0 || index >= points.length) return false
  points.splice(index, 1)
  if (points.length === 0) clearUfhPoints(r)
  else r.ufhPoints = points
  return true
}

export function clearUfhPoints(r: StoredRadiator): void {
  delete r.ufhPoints
  delete r.ufhLoopCount
}

/**
 * One manifold's output (update_ufh_outputs, per manifold).
 *
 * - absent (heatOutput null): not calibrated, no heat meter flow, no heating
 *   state, or a probe without a reading;
 * - 0 W: not space heating, making hot water, defrosting, or under
 *   UFH_MIN_DELTA_T_C100 across the probes;
 * - else flow x 4186 J/kg.K x |flow - return|, taking a litre as a kilo.
 *
 * The flow is reported whenever it is known, heat or not, so the page can show it.
 */
export function ufhManifoldOutput(input: {
  radiator: StoredRadiator
  flowTemp: number | null
  returnTemp: number | null
  heatMeterFlow: number | null
  /** Heating state known at all. */
  heatingKnown: boolean
  /** Space heating: heating, not hot water, not defrosting. */
  spaceHeating: boolean
  /**
   * The manifold's flow as recorded at the time (history replay), used in place
   * of the calibration, which may have changed since.
   */
  recordedFlowLph?: number | null
}): { flowLph: number | null; heatOutput: number | null } {
  const { radiator, flowTemp, returnTemp, heatMeterFlow } = input
  const recorded = input.recordedFlowLph ?? null
  if (
    (recorded === null && (heatMeterFlow === null || !ufhIsCalibrated(radiator))) ||
    !input.heatingKnown ||
    flowTemp === null ||
    returnTemp === null
  ) {
    return { flowLph: null, heatOutput: null }
  }
  let flow = recorded ?? ufhFlowAt(radiator, heatMeterFlow!) ?? 0
  if (flow > 0xffff) flow = 0xffff
  const delta = Math.abs(flowTemp - returnTemp)
  let output = 0
  if (input.spaceHeating && delta >= UFH_MIN_DELTA_T_C100) {
    // l/h x 0.01 K: W = l/h / 3600 x 4186 x delta / 100.
    const watts = Math.floor((flow * delta * WATER_HEAT_CAPACITY_J_PER_KG_K) / 360000)
    output = watts > 0xffff ? 0xffff : watts
  }
  return { flowLph: flow, heatOutput: output }
}

/**
 * The manifold's predicted flow over a range of heat meter flows
 * (add_ufh_prediction): every 50 l/h, or a wider step to stay near 60 entries,
 * from 0 to 1.25 x the highest point or the current heat meter flow, whichever
 * is higher, plus each point's own flow so the line bends exactly there.
 */
export function ufhPrediction(
  r: StoredRadiator,
  heatMeterFlow: number | null,
): { heatMeterFlowLph: number; manifoldFlowLph: number; extrapolated: boolean; point: boolean }[] {
  const out: { heatMeterFlowLph: number; manifoldFlowLph: number; extrapolated: boolean; point: boolean }[] = []
  const points = r.ufhPoints ?? []
  if (!points.length) return out
  let top = Math.floor((points[points.length - 1].refFlowLph * 5) / 4)
  if (heatMeterFlow !== null && heatMeterFlow > top) top = heatMeterFlow
  let step = 50
  while (Math.floor(top / step) > 60) step += 50
  top = Math.floor((top + step - 1) / step) * step
  let next = 0
  for (let h = 0; ; ) {
    let at = h
    let isPoint = false
    if (next < points.length && points[next].refFlowLph <= h) {
      at = points[next].refFlowLph
      isPoint = true
      next++
    } else if (h > top) {
      break
    }
    out.push({ heatMeterFlowLph: at, manifoldFlowLph: ufhFlowAt(r, at) ?? 0, extrapolated: ufhFlowIsExtrapolated(r, at), point: isPoint })
    // A point exactly on a step stands for that step.
    if (!isPoint || at === h) h += step
  }
  return out
}
