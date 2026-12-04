// Compressor-cycle detection for the MCP tools summarise_cycles and
// compare_periods: a port of firmware/main/mcp/mcp_cycles.c, kept line for
// line so the two give the same answers. Samples arrive in time order, one per
// recorded slot, and are folded into runs without holding the series.
//
// A run is a stretch with electrical input at or above on_threshold_w. Off
// stretches shorter than min_gap_s are bridged; runs shorter than min_run_s are
// dropped; a run is split into segments where the operating mode changes.

export const CYCLE_RATED_OUTPUT_MULTIPLE = 3
export const CYCLE_MAX_PLAUSIBLE_COP = 10
/** Mode changes kept within one run; past this the rest stays in the last segment. */
export const CYCLE_MAX_SEGMENTS = 16

export enum CycleMode {
  None = 0, // not yet known; never appears in a finished run
  Heating,
  Dhw,
  Other, // the mode was being recorded, and it was neither
  Unknown, // the mode was not being recorded
}

export function cycleModeName(mode: CycleMode): string {
  switch (mode) {
    case CycleMode.Heating:
      return 'heating'
    case CycleMode.Dhw:
      return 'dhw'
    case CycleMode.Other:
      return 'other'
    default:
      return 'unknown'
  }
}

export interface CycleOptions {
  onThresholdW: number
  minGapS: number
  minRunS: number
  ratedOutputW: number
}

export interface CycleSample {
  ts: number
  stepS: number
  /** null where nothing was recorded. */
  elecW: number | null
  heatW: number | null
  flowC100: number | null
  returnC100: number | null
  outdoorC100: number | null
  /** 0 or 1; -1 where the mode was not recorded. */
  heating: number
  dhw: number
}

export interface CycleRun {
  startTs: number
  endTs: number
  mode: CycleMode
  compressorStart: boolean
  clipped: boolean
  heatSumW: number
  heatN: number
  maxHeatW: number
  heatWs: number
  excluded: number
  elecSumW: number
  elecN: number
  elecWs: number
  /** Heat and electrical energy over the samples that had both: what COP divides. */
  copHeatWs: number
  copElecWs: number
  flowSumC100: number
  returnSumC100: number
  outdoorSumC100: number
  flowN: number
  returnN: number
  outdoorN: number
  hasFlowAtStop: boolean
  flowAtStopC100: number
  /** Seconds to the next run's start; -1 for the last run. */
  offAfterS: number
}

export interface CycleSummary {
  periodHours: number
  dataCoveragePct: number
  modeRecorded: boolean
  runs: number
  heatingRuns: number
  dhwRuns: number
  heatingStartsPerHour: number | null
  medianRunMin: number | null
  medianHeatingRunMin: number | null
  medianOffMin: number | null
  copAll: number | null
  copHeating: number | null
  copDhw: number | null
  heatKwh: number
  elecKwh: number
  heatingHeatKwh: number
  heatingElecKwh: number
  dhwHeatKwh: number
  dhwElecKwh: number
  elecKwhOutsideRuns: number
  meanOutdoorC: number | null
  excludedHeatSamples: number
  truncated: boolean
}

/** A heat sample that is not a metering artefact: at most 3x rated output, and an instantaneous COP of at most 10. */
export function cycleHeatIsPlausible(heatW: number, elecW: number | null, ratedOutputW: number): boolean {
  if (heatW > CYCLE_RATED_OUTPUT_MULTIPLE * ratedOutputW) return false
  if (elecW !== null && heatW > 0) {
    const elec = elecW > 0 ? elecW : 0
    if (heatW > CYCLE_MAX_PLAUSIBLE_COP * elec) return false
  }
  return true
}

function newSeg(ts: number): CycleRun {
  return {
    startTs: ts,
    endTs: ts,
    mode: CycleMode.None,
    compressorStart: false,
    clipped: false,
    heatSumW: 0,
    heatN: 0,
    maxHeatW: 0,
    heatWs: 0,
    excluded: 0,
    elecSumW: 0,
    elecN: 0,
    elecWs: 0,
    copHeatWs: 0,
    copElecWs: 0,
    flowSumC100: 0,
    returnSumC100: 0,
    outdoorSumC100: 0,
    flowN: 0,
    returnN: 0,
    outdoorN: 0,
    hasFlowAtStop: false,
    flowAtStopC100: 0,
    offAfterS: -1,
  }
}

function segAdd(seg: CycleRun, s: CycleSample, ratedOutputW: number): void {
  seg.endTs = s.ts + s.stepS
  if (s.elecW !== null) {
    seg.elecSumW += s.elecW
    seg.elecN++
    seg.elecWs += s.elecW * s.stepS
  }
  if (s.heatW !== null) {
    if (cycleHeatIsPlausible(s.heatW, s.elecW, ratedOutputW)) {
      if (seg.heatN === 0 || s.heatW > seg.maxHeatW) seg.maxHeatW = s.heatW
      seg.heatSumW += s.heatW
      seg.heatN++
      seg.heatWs += s.heatW * s.stepS
      if (s.elecW !== null) {
        seg.copHeatWs += s.heatW * s.stepS
        seg.copElecWs += s.elecW * s.stepS
      }
    } else {
      seg.excluded++
    }
  }
  if (s.flowC100 !== null) {
    seg.flowSumC100 += s.flowC100
    seg.flowN++
    seg.hasFlowAtStop = true
    seg.flowAtStopC100 = s.flowC100
  }
  if (s.returnC100 !== null) {
    seg.returnSumC100 += s.returnC100
    seg.returnN++
  }
  if (s.outdoorC100 !== null) {
    seg.outdoorSumC100 += s.outdoorC100
    seg.outdoorN++
  }
}

/** Fold `from` into `into`. The mode and the flags are `into`'s. */
function segMerge(into: CycleRun, from: CycleRun): void {
  const fromIsLater = from.endTs >= into.endTs
  if (from.heatN && (into.heatN === 0 || from.maxHeatW > into.maxHeatW)) into.maxHeatW = from.maxHeatW
  if (from.hasFlowAtStop && (fromIsLater || !into.hasFlowAtStop)) {
    into.hasFlowAtStop = true
    into.flowAtStopC100 = from.flowAtStopC100
  }
  if (from.startTs < into.startTs) into.startTs = from.startTs
  if (from.endTs > into.endTs) into.endTs = from.endTs
  into.heatSumW += from.heatSumW
  into.heatN += from.heatN
  into.heatWs += from.heatWs
  into.excluded += from.excluded
  into.elecSumW += from.elecSumW
  into.elecN += from.elecN
  into.elecWs += from.elecWs
  into.copHeatWs += from.copHeatWs
  into.copElecWs += from.copElecWs
  into.flowSumC100 += from.flowSumC100
  into.flowN += from.flowN
  into.returnSumC100 += from.returnSumC100
  into.returnN += from.returnN
  into.outdoorSumC100 += from.outdoorSumC100
  into.outdoorN += from.outdoorN
}

function sampleMode(s: CycleSample): CycleMode {
  if (s.dhw === 1) return CycleMode.Dhw
  if (s.heating === 1) return CycleMode.Heating
  return CycleMode.None
}

const median = (values: number[]): number | null => {
  const n = values.length
  if (n === 0) return null
  values.sort((a, b) => a - b)
  const seconds = n % 2 ? values[n >> 1] : (values[n / 2 - 1] + values[n / 2]) / 2
  return seconds / 60
}
const copOf = (heatWs: number, elecWs: number): number | null => (elecWs <= 0 ? null : heatWs / elecWs)

export class CycleDetector {
  readonly runs: CycleRun[] = []
  /** More runs than maxRuns; the rest were not kept. */
  truncated = false

  private inRun = false
  private runFromFirstSample = false
  private runModeRecorded = false
  private segs: CycleRun[] = []
  private inGap = false
  private gap: CycleRun = newSeg(0)
  private hasPrev = false
  private prevEndTs = 0
  private prevStepS = 0
  private coveredS = 0
  private totalElecWs = 0
  private outdoorSumC100 = 0
  private outdoorN = 0
  private modeRecorded = false

  constructor(
    readonly opt: CycleOptions,
    readonly periodStart: number,
    readonly periodEnd: number,
    readonly maxRuns = 4096,
  ) {}

  private finalizeRun(stillOn: boolean): void {
    this.inRun = false
    this.inGap = false // the samples since it stopped were never part of it
    const segs = this.segs
    const start = segs[0].startTs
    const end = segs[segs.length - 1].endTs
    if (end - start < this.opt.minRunS) return

    // Segments too short to stand alone are folded into a neighbour, and
    // neighbours that now share a mode are joined, until nothing changes.
    let changed = true
    while (changed && segs.length > 1) {
      changed = false
      for (let i = 0; i < segs.length; i++) {
        if (segs[i].endTs - segs[i].startTs >= this.opt.minRunS) continue
        segMerge(i > 0 ? segs[i - 1] : segs[i + 1], segs[i])
        segs.splice(i, 1)
        changed = true
        break
      }
      for (let i = 1; i < segs.length; ) {
        if (segs[i].mode === segs[i - 1].mode) {
          segMerge(segs[i - 1], segs[i])
          segs.splice(i, 1)
        } else {
          i++
        }
      }
    }

    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]
      if (seg.mode === CycleMode.None) seg.mode = this.runModeRecorded ? CycleMode.Other : CycleMode.Unknown
      seg.compressorStart = i === 0
      seg.clipped = (i === 0 && this.runFromFirstSample) || (i === segs.length - 1 && stillOn)
      if (this.runs.length < this.maxRuns) this.runs.push(seg)
      else this.truncated = true
    }
  }

  add(s: CycleSample): void {
    const first = !this.hasPrev
    // A hole in the record ends whatever was running.
    if (this.hasPrev && s.ts > this.prevEndTs && this.inRun) this.finalizeRun(false)

    if (s.elecW !== null) {
      this.coveredS += s.stepS
      this.totalElecWs += s.elecW * s.stepS
    }
    if (s.outdoorC100 !== null) {
      this.outdoorSumC100 += s.outdoorC100
      this.outdoorN++
    }
    if (s.heating >= 0 || s.dhw >= 0) this.modeRecorded = true

    const on = s.elecW !== null && s.elecW >= this.opt.onThresholdW
    if (on) {
      if (!this.inRun) {
        this.inRun = true
        this.inGap = false
        this.runModeRecorded = false
        this.segs = [newSeg(s.ts)]
        this.runFromFirstSample = first && s.ts - this.periodStart < s.stepS
      } else if (this.inGap) {
        segMerge(this.segs[this.segs.length - 1], this.gap)
        this.inGap = false
      }
      if (s.heating >= 0 || s.dhw >= 0) this.runModeRecorded = true

      let last = this.segs[this.segs.length - 1]
      const mode = sampleMode(s)
      if (mode !== CycleMode.None) {
        if (last.mode === CycleMode.None) {
          last.mode = mode
        } else if (last.mode !== mode && this.segs.length < CYCLE_MAX_SEGMENTS) {
          last = newSeg(s.ts)
          last.mode = mode
          this.segs.push(last)
        }
      }
      segAdd(last, s, this.opt.ratedOutputW)
    } else if (this.inRun) {
      if (!this.inGap) {
        this.inGap = true
        this.gap = newSeg(s.ts)
      }
      segAdd(this.gap, s, this.opt.ratedOutputW)
      if (this.gap.endTs - this.gap.startTs >= this.opt.minGapS) this.finalizeRun(false)
    }

    this.hasPrev = true
    this.prevEndTs = s.ts + s.stepS
    this.prevStepS = s.stepS
  }

  finish(): void {
    if (this.inRun) {
      // Still running at the end of the period, unless the record stopped short of it.
      const stillOn =
        !this.inGap && (this.periodEnd <= this.prevEndTs || this.periodEnd - this.prevEndTs < this.prevStepS)
      this.finalizeRun(stillOn)
    }
    for (let i = 0; i + 1 < this.runs.length; i++) this.runs[i].offAfterS = this.runs[i + 1].startTs - this.runs[i].endTs
  }

  summarise(): CycleSummary {
    let allHeat = 0,
      allElec = 0,
      allCopHeat = 0,
      allCopElec = 0
    let hHeat = 0,
      hElec = 0,
      hCopHeat = 0,
      hCopElec = 0
    let dHeat = 0,
      dElec = 0,
      dCopHeat = 0,
      dCopElec = 0
    let heatingStarts = 0,
      heatingRuns = 0,
      dhwRuns = 0,
      excluded = 0
    for (const run of this.runs) {
      allHeat += run.heatWs
      allElec += run.elecWs
      allCopHeat += run.copHeatWs
      allCopElec += run.copElecWs
      excluded += run.excluded
      if (run.mode === CycleMode.Heating) {
        heatingRuns++
        if (run.compressorStart) heatingStarts++
        hHeat += run.heatWs
        hElec += run.elecWs
        hCopHeat += run.copHeatWs
        hCopElec += run.copElecWs
      } else if (run.mode === CycleMode.Dhw) {
        dhwRuns++
        dHeat += run.heatWs
        dElec += run.elecWs
        dCopHeat += run.copHeatWs
        dCopElec += run.copElecWs
      }
    }

    const periodS = this.periodEnd - this.periodStart
    const coverage = periodS ? (this.coveredS * 100) / periodS : 0
    return {
      periodHours: periodS / 3600,
      dataCoveragePct: Math.min(coverage, 100),
      modeRecorded: this.modeRecorded,
      runs: this.runs.length,
      heatingRuns,
      dhwRuns,
      heatingStartsPerHour: this.coveredS > 0 ? heatingStarts / (this.coveredS / 3600) : null,
      medianRunMin: median(this.runs.map(r => r.endTs - r.startTs)),
      medianHeatingRunMin: median(this.runs.filter(r => r.mode === CycleMode.Heating).map(r => r.endTs - r.startTs)),
      medianOffMin: median(this.runs.filter(r => r.offAfterS > 0).map(r => r.offAfterS)),
      copAll: copOf(allCopHeat, allCopElec),
      copHeating: copOf(hCopHeat, hCopElec),
      copDhw: copOf(dCopHeat, dCopElec),
      heatKwh: allHeat / 3.6e6,
      elecKwh: allElec / 3.6e6,
      heatingHeatKwh: hHeat / 3.6e6,
      heatingElecKwh: hElec / 3.6e6,
      dhwHeatKwh: dHeat / 3.6e6,
      dhwElecKwh: dElec / 3.6e6,
      elecKwhOutsideRuns: (this.totalElecWs - allElec) / 3.6e6,
      meanOutdoorC: this.outdoorN ? this.outdoorSumC100 / this.outdoorN / 100 : null,
      excludedHeatSamples: excluded,
      truncated: this.truncated,
    }
  }
}
