// When each node's subscription came up and went down, kept per local day
// (port of storage/subscription_log.cpp), for the Diagnostics page's timeline.
//
// Events are held in memory and written by the history logger's flush, which
// also writes an ALIVE record each time: ALIVE says the monitor was running, so
// a gap before the next BOOT shows how long it was down. A new day's file opens
// with DAY_START and an UP_AT_START for every node up at that moment, so a day
// reads on its own without the day before.

import type { SubscriptionEvent, SubscriptionLogStore } from '../storage/index.js'
import { clockIsSet, dayStart, localDate, nowUnix } from '../util/time.js'

export const SUBLOG_BOOT = 1
export const SUBLOG_DAY_START = 2
export const SUBLOG_UP_AT_START = 3
export const SUBLOG_ESTABLISHED = 4
export const SUBLOG_TERMINATED = 5
export const SUBLOG_ATTEMPT_FAILED = 6
export const SUBLOG_REMOVED = 7
export const SUBLOG_ALIVE = 8

/** Pending events kept at most; the oldest are dropped past this (RING_CAPACITY). */
const RING_CAPACITY = 256

const EVENT_NAMES: Record<number, string> = {
  [SUBLOG_BOOT]: 'boot',
  [SUBLOG_DAY_START]: 'dayStart',
  [SUBLOG_UP_AT_START]: 'upAtStart',
  [SUBLOG_ESTABLISHED]: 'established',
  [SUBLOG_TERMINATED]: 'terminated',
  [SUBLOG_ATTEMPT_FAILED]: 'failed',
  [SUBLOG_REMOVED]: 'removed',
}

export class SubscriptionLog {
  #pending: SubscriptionEvent[] = []
  #upNodes = new Set<number>()
  /** Dates whose file this process has already opened (or found). */
  #opened = new Set<string>()

  constructor(private store: SubscriptionLogStore) {}

  record(nodeId: number, event: number, error = 0, errorText?: string): void {
    if (this.#pending.length >= RING_CAPACITY) this.#pending.shift()
    const ev: SubscriptionEvent = { ts: nowUnix(), event, nodeId, error }
    if (errorText) ev.errorText = errorText
    this.#pending.push(ev)
  }

  #apply(ev: SubscriptionEvent): void {
    switch (ev.event) {
      case SUBLOG_BOOT:
        this.#upNodes.clear()
        break
      case SUBLOG_ESTABLISHED:
        this.#upNodes.add(ev.nodeId)
        break
      case SUBLOG_TERMINATED:
      case SUBLOG_ATTEMPT_FAILED:
      case SUBLOG_REMOVED:
        this.#upNodes.delete(ev.nodeId)
        break
    }
  }

  /** Opening records for a day this process has not written to yet. */
  async #openDay(date: string): Promise<SubscriptionEvent[]> {
    if (this.#opened.has(date)) return []
    this.#opened.add(date)
    if (await this.store.read(date)) return []
    const day = dayStart(date)
    return [
      { ts: day, event: SUBLOG_DAY_START, nodeId: 0, error: 0 },
      ...[...this.#upNodes].map(nodeId => ({ ts: day, event: SUBLOG_UP_AT_START, nodeId, error: 0 })),
    ]
  }

  /** Write what is pending, then an ALIVE record. Held until the clock is real. */
  async flush(): Promise<void> {
    if (!clockIsSet()) return
    const batch = this.#pending
    this.#pending = []
    const byDate = new Map<string, SubscriptionEvent[]>()
    const add = async (date: string, evs: SubscriptionEvent[]) => {
      let list = byDate.get(date)
      if (!list) byDate.set(date, (list = await this.#openDay(date)))
      list.push(...evs)
    }
    for (const ev of batch) {
      await add(localDate(ev.ts), [ev])
      this.#apply(ev)
    }
    const now = nowUnix()
    await add(localDate(now), [{ ts: now, event: SUBLOG_ALIVE, nodeId: 0, error: 0 }])
    for (const [date, evs] of byDate) await this.store.append(date, evs)
  }

  /** GET /api/history/subscriptions body. */
  async day(date: string): Promise<Record<string, unknown>> {
    const events: Record<string, unknown>[] = []
    let lastAlive = 0
    const emit = (rec: SubscriptionEvent) => {
      if (rec.event === SUBLOG_ALIVE) {
        lastAlive = rec.ts
        return
      }
      const name = EVENT_NAMES[rec.event]
      if (!name) return
      const out: Record<string, unknown> = { ts: rec.ts, event: name }
      if (rec.event === SUBLOG_BOOT) out.lastAlive = lastAlive || null
      else if (rec.event !== SUBLOG_DAY_START) out.nodeId = rec.nodeId
      if (rec.event === SUBLOG_ATTEMPT_FAILED && (rec.error !== 0 || rec.errorText)) {
        out.code = rec.error
        out.error = rec.errorText ?? `Error 0x${rec.error.toString(16)}`
      }
      events.push(out)
    }
    for (const rec of (await this.store.read(date)) ?? []) emit(rec)
    // Events not yet flushed, so today's view is current.
    for (const rec of this.#pending) if (localDate(rec.ts) === date) emit(rec)
    return { storage: 'ok', date, now: nowUnix(), events, lastAlive: lastAlive || null }
  }
}
