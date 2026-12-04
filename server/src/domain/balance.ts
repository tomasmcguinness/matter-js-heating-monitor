// The heat balance (port of storage/heat_balance_core.h and heat_balance.cpp):
// the heat meter against the live model of where that heat goes -- radiators
// by their dT50 rating, UFH manifolds by calibrated flow x the drop across
// them -- in 10-minute buckets of local clock time.
//
// The two only describe the same water while the heat pump is space heating,
// so a sample counts only then: not during hot water (the meter is measuring
// the cylinder) and not during a defrost (heat flows back out; both models
// report 0 W).

import type { BalanceRecord, BalanceStore } from '../storage/index.js'
import { homeIsDefrosting, type HomeLive } from './home.js'
import { clockIsSet, isValidDate, localDate, nowUnix, today } from '../util/time.js'
import { log } from '../util/log.js'

export const BALANCE_BUCKET_S = 600
/** Completed buckets waiting to be written; past this the oldest is dropped. */
const PENDING_MAX = 8

export interface BalanceSample {
  heating: boolean
  dhw: boolean
  defrosting: boolean
  heatMeterKnown: boolean
  radiatorsKnown: boolean
  ufhKnown: boolean
  heatMeterW: number
  radiatorsW: number
  ufhW: number
}

/** hb_bucket_t: energies in joules, so a 5 s sample loses nothing to rounding. */
export interface BalanceBucket {
  /** 0 until the first sample. */
  start: number
  countedS: number
  unknownS: number
  heatMeterJ: number
  radiatorsJ: number
  ufhJ: number
}

export const emptyBucket = (): BalanceBucket => ({ start: 0, countedS: 0, unknownS: 0, heatMeterJ: 0, radiatorsJ: 0, ufhJ: 0 })

/**
 * hb_add: adds a sample taken in the bucket starting at `start`. If that is a
 * new bucket the current one is finished first and returned; the first sample
 * after start-up only starts a bucket.
 */
export function balanceAdd(cur: BalanceBucket, start: number, seconds: number, s: BalanceSample): BalanceBucket | null {
  let done: BalanceBucket | null = null
  if (cur.start !== start) {
    if (cur.start !== 0) done = { ...cur }
    Object.assign(cur, emptyBucket(), { start })
  }
  if (!(s.heating && !s.dhw && !s.defrosting)) return done
  if (s.heatMeterKnown && s.radiatorsKnown && s.ufhKnown) {
    cur.countedS += seconds
    cur.heatMeterJ += s.heatMeterW * seconds
    cur.radiatorsJ += s.radiatorsW * seconds
    cur.ufhJ += s.ufhW * seconds
  } else {
    cur.unknownS += seconds
  }
  return done
}

/** hb_wh: joules to the nearest Wh, halves away from zero (C's truncating division). */
export const balanceWh = (joules: number): number => Math.trunc(joules >= 0 ? (joules + 1800) / 3600 : (joules - 1800) / 3600) + 0

export function balanceRecord(b: BalanceBucket): BalanceRecord {
  return {
    start: b.start,
    countedSeconds: Math.min(b.countedS, 65535),
    unknownSeconds: Math.min(b.unknownS, 65535),
    heatMeterWh: balanceWh(b.heatMeterJ),
    radiatorsWh: balanceWh(b.radiatorsJ),
    ufhWh: balanceWh(b.ufhJ),
  }
}

/** The start of the 10-minute bucket of local clock time containing ts (:00, :10, ...). */
export function localBucketStart(ts: number): number {
  const d = new Date(ts * 1000)
  return ts - ((d.getMinutes() % (BALANCE_BUCKET_S / 60)) * 60 + d.getSeconds())
}

/** heat_balance_sample's reading of the home. */
export function sampleOf(h: HomeLive): BalanceSample {
  return {
    heating: h.heatingRunning === true,
    dhw: h.dhwRunning === true,
    defrosting: homeIsDefrosting(h),
    heatMeterKnown: h.heatMeterPower !== null,
    heatMeterW: h.heatMeterPower === null ? 0 : Math.trunc(h.heatMeterPower / 1000),
    radiatorsKnown: h.hasTotalRadiatorOutput,
    radiatorsW: h.totalRadiatorOutput,
    // With no manifolds there is no UFH to wait for: it is a known 0 W.
    ufhKnown: h.ufhManifoldCount === 0 || h.totalUfhOutput !== null,
    ufhW: h.ufhManifoldCount === 0 ? 0 : (h.totalUfhOutput ?? 0),
  }
}

export class HeatBalance {
  #current = emptyBucket()
  #pending: BalanceRecord[] = []

  constructor(private store: BalanceStore) {}

  /** From the history sampler: one sample, `seconds` long. */
  sample(home: HomeLive, seconds: number, now: number = nowUnix()): void {
    const done = balanceAdd(this.#current, localBucketStart(now), seconds, sampleOf(home))
    if (!done) return
    if (this.#pending.length === PENDING_MAX) this.#pending.shift()
    this.#pending.push(balanceRecord(done))
  }

  /** Write the completed buckets; only what was written leaves the queue. */
  async flush(): Promise<void> {
    while (this.#pending.length) {
      const rec = this.#pending[0]
      try {
        await this.store.append(localDate(rec.start), BALANCE_BUCKET_S, rec)
      } catch (e) {
        log.warn('balance', `Heat balance write failed: ${(e as Error).message}`)
        return
      }
      this.#pending.shift()
    }
  }

  /** GET /api/history/balance[?date=]; undefined for a bad date (400). */
  async json(rawDate: string | undefined): Promise<Record<string, unknown> | undefined> {
    let date: string
    if (rawDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return undefined
      date = rawDate
    } else if (clockIsSet()) {
      date = today()
    } else {
      return { storage: 'ok', bucketSeconds: BALANCE_BUCKET_S, buckets: [], current: null }
    }
    const day = isValidDate(date) ? await this.store.readDay(date) : null
    const bucketSeconds = day?.bucketSeconds ?? BALANCE_BUCKET_S
    const buckets = [...(day?.buckets ?? [])]
    let current: BalanceRecord | null = null
    // Buckets not yet written and the one in progress, so today is current.
    if (bucketSeconds === BALANCE_BUCKET_S) {
      const last = buckets.length ? buckets[buckets.length - 1].start : 0
      for (const p of this.#pending) if (localDate(p.start) === date && p.start > last) buckets.push(p)
      if (this.#current.start !== 0 && localDate(this.#current.start) === date) current = balanceRecord(this.#current)
    }
    return { storage: 'ok', date, bucketSeconds, buckets, current }
  }
}
