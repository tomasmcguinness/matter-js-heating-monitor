// The heating arithmetic (port of managers/calculations_manager.cpp). Pure
// functions over plain values, so they are tested on their own and replayed by
// anything that needs them.
//
// Units are the firmware's: temperatures in 0.01 degC, power in mW from the
// meters, W for radiator output and heat loss. Integer narrowing matches the C
// casts (truncation toward zero), so figures agree with the firmware's to the
// watt.

/** Electricity below this is standby, not running: no COP is derived. 50 W. */
export const COP_MIN_ELEC_MW = 50_000
/** COP 20.00. A clamp so a bad reading cannot exceed the int16 history field. */
export const COP_MAX_X100 = 2000

const trunc = Math.trunc

/**
 * A radiator's mean water temperature and heat output (update_radiator_outputs).
 *
 * - No mean without both flow and return.
 * - No output unless it is in a room whose temperature is known.
 * - The output is 0 W, not absent, unless the heat pump is space heating: a
 *   radiator stays warm after the pump stops or turns to hot water.
 */
export function radiatorOutput(input: {
  flowTemp: number | null
  returnTemp: number | null
  /** The owning room's temperature; undefined when the radiator is in no room. */
  roomTemp: number | null | undefined
  ratedOutputDt50: number
  heating: boolean
}): { meanWaterTemperature: number | null; heatOutput: number | null } {
  const { flowTemp, returnTemp, roomTemp } = input
  if (flowTemp === null || returnTemp === null || roomTemp === undefined) {
    return { meanWaterTemperature: null, heatOutput: null }
  }
  const mwt = trunc((flowTemp + returnTemp) / 2)
  if (roomTemp === null) return { meanWaterTemperature: mwt, heatOutput: null }
  // fabs of the whole difference: a probe fitted the wrong way round should not flip the sign.
  const deltaT = Math.abs(mwt / 100 - roomTemp / 100)
  const factor = Math.pow(50.0 / deltaT, 1.3)
  const adjusted = input.ratedOutputDt50 / factor
  // uint16 cast; deltaT 0 gives factor Infinity and 0 W.
  const output = input.heating ? clampU16(trunc(adjusted)) : 0
  return { meanWaterTemperature: mwt, heatOutput: output }
}

function clampU16(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 0
  return v > 0xffff ? 0xffff : v
}

export interface RoomHeatLoss {
  hasPredicted: boolean
  hasMeasured: boolean
  predictedAtTarget: number
  predictedAtCurrent: number
  measuredPerDegree: number
  measuredAtTarget: number
  measuredAtCurrent: number
  /** measured / predicted * 100; 0 when predicted is 0. */
  difference: number
}

/**
 * A room's predicted and measured heat loss (update_room_heat_loss). Nothing is
 * worked out from a reading that isn't there: without an outdoor temperature
 * every figure is 0 and flagged absent; the measured ones also need a room
 * temperature and a heat input above zero. The input is the room's radiators
 * plus its share of the UFH manifolds; a room with a share whose input is not
 * known has no measured figure, since its radiators alone would understate it.
 */
export function roomHeatLoss(input: {
  outdoorTemp: number | null
  roomTemp: number | null
  /** 0.01 degC. */
  targetTemp: number
  /** Survey figure, W/degC. */
  predictedPerDegree: number
  /** Outputs of the room's radiators that have one (W). */
  radiatorOutputs: number[]
  /** The room's UFH input (W): null when absent, undefined when it has no shares. */
  ufhInput?: number | null
}): RoomHeatLoss {
  const out: RoomHeatLoss = {
    hasPredicted: false,
    hasMeasured: false,
    predictedAtTarget: 0,
    predictedAtCurrent: 0,
    measuredPerDegree: 0,
    measuredAtTarget: 0,
    measuredAtCurrent: 0,
    difference: 0,
  }
  if (input.outdoorTemp === null) return out

  // Signed indoor - outdoor: a negative delta means the house is gaining heat.
  const targetDelta = input.targetTemp / 100 - input.outdoorTemp / 100
  out.predictedAtTarget = trunc(targetDelta * input.predictedPerDegree)
  out.hasPredicted = true

  if (input.roomTemp !== null) {
    const currentDelta = input.roomTemp / 100 - input.outdoorTemp / 100
    out.predictedAtCurrent = trunc(currentDelta * input.predictedPerDegree)

    const ufh = input.ufhInput
    const hasOutput = input.radiatorOutputs.length > 0 || (ufh !== undefined && ufh !== null)
    const total = input.radiatorOutputs.reduce((a, b) => a + b, ufh ?? 0)
    const ufhMissing = ufh === null
    if (hasOutput && !ufhMissing && total > 0 && currentDelta !== 0) {
      out.measuredPerDegree = trunc(total / currentDelta)
      out.measuredAtTarget = trunc(targetDelta * out.measuredPerDegree)
      out.measuredAtCurrent = trunc(currentDelta * out.measuredPerDegree)
      out.difference = input.predictedPerDegree > 0 ? (out.measuredPerDegree / input.predictedPerDegree) * 100.0 : 0.0
      out.hasMeasured = true
    }
  }
  return out
}

/** Instantaneous COP x100 (update_home), or null below the standby floor. */
export function copX100(heatMw: number | null, elecMw: number | null): number | null {
  if (heatMw === null || elecMw === null || heatMw <= 0 || elecMw < COP_MIN_ELEC_MW) return null
  const cop = trunc((heatMw * 100) / elecMw)
  return cop > COP_MAX_X100 ? COP_MAX_X100 : cop
}

/** Mean of the rooms with a reading, integer, or null (update_home). */
export function averageInternal(temps: (number | null)[]): number | null {
  const have = temps.filter((t): t is number => t !== null)
  if (!have.length) return null
  return trunc(have.reduce((a, b) => a + b, 0) / have.length)
}

/** RelayStateBitmap bit 0: Heat. */
export const isHeatBitSet = (runningState: number): boolean => (runningState & 0x0001) !== 0
