// Time at target per room per day (port of storage/history_comfort.c and the
// /api/history/comfort handler in history_api.c).
//
// Each slot of a room's day is under, on or over its target by more than
// COMFORT_BAND_C100, split into the whole day ("all") and the slots in which
// the heat pump was space heating ("heating": heating running and not hot
// water, joined to the home day on time). A day recorded before the target was
// logged is judged against the room's target now, and says so.

import {
  H,
  KIND_HOME,
  KIND_ROOM,
  R,
  type CacheStore,
  type ComfortRecord,
  type ComfortSplit,
  type HistoryStore,
  type SeriesDay,
} from '../storage/index.js'
import { addDays, clockIsSet, today } from '../util/time.js'

export const COMFORT_BAND_C100 = 20
export const COMFORT_DEFAULT_DAYS = 7
export const COMFORT_MAX_DAYS = 62
const COMFORT_VERSION = 1
/** Today is rescanned at most this often (the firmware: every 10 backfill calls, one a minute). */
const TODAY_REFRESH_MS = 10 * 60_000

export const emptySplit = (): ComfortSplit => ({ underS: 0, onS: 0, overS: 0, offsetCs: 0 })

/** comfort_add: a slot with no temperature or no target counts for nothing. */
export function comfortAdd(s: ComfortSplit, temp: number | null, target: number | null, interval: number): void {
  if (temp === null || target === null) return
  const offset = temp - target
  if (offset < -COMFORT_BAND_C100) s.underS += interval
  else if (offset > COMFORT_BAND_C100) s.overS += interval
  else s.onS += interval
  s.offsetCs += offset * interval
}

/** The space-heating slots of a home day, for joining on time. */
interface HeatingSlots {
  baseTs: number
  interval: number
  bits: boolean[]
}

function heatingSlots(home: SeriesDay | null): HeatingSlots | null {
  if (!home) return null
  return {
    baseTs: home.baseTs,
    interval: home.interval,
    bits: home.rows.map(r => r[H.heatingRunning] === 1 && r[H.dhwRunning] !== 1),
  }
}

/**
 * scan_room: one room's record for a day. `currentTarget` is the room's target
 * now, or null for a room that no longer exists (its unrecorded slots then
 * count for nothing).
 */
export function scanRoomDay(
  roomId: number,
  date: string,
  room: SeriesDay,
  home: SeriesDay | null,
  currentTarget: number | null,
): ComfortRecord {
  const heating = heatingSlots(home)
  const rec: ComfortRecord = {
    roomId,
    date,
    targetEstimated: false,
    heatingKnown: heating !== null,
    all: emptySplit(),
    heating: emptySplit(),
  }
  room.rows.forEach((row, slot) => {
    const temp = row[R.currentTempC100] ?? null
    let target = row[R.targetTempC100] ?? null
    if (temp !== null && target === null && currentTarget !== null) {
      target = currentTarget
      rec.targetEstimated = true
    }
    comfortAdd(rec.all, temp, target, room.interval)
    if (heating) {
      const ts = room.baseTs + slot * room.interval
      if (ts >= heating.baseTs) {
        const hs = Math.floor((ts - heating.baseTs) / heating.interval)
        if (heating.bits[hs]) comfortAdd(rec.heating, temp, target, room.interval)
      }
    }
  })
  return rec
}

/** comfort_split_json: [under, on, over, mean offset or null]; the mean truncates as C does. */
export function splitJson(s: ComfortSplit): [number, number, number, number | null] {
  const total = s.underS + s.onS + s.overS
  return [s.underS, s.onS, s.overS, total === 0 ? null : Math.trunc(s.offsetCs / total)]
}

export class Comfort {
  #today: { date: string; at: number; records: ComfortRecord[] } | null = null

  constructor(
    private history: HistoryStore,
    private cache: CacheStore,
    /** A room's target now (0.01 degC), or null if it no longer exists. */
    private targetOf: (roomId: number) => number | null,
  ) {}

  /** Every room's record for a day; rooms with no file that day are left out. */
  async scanDay(date: string): Promise<ComfortRecord[]> {
    const ids = await this.history.listIds(KIND_ROOM)
    if (!ids.length) return []
    const home = await this.history.readDay(KIND_HOME, 0, date)
    const out: ComfortRecord[] = []
    for (const id of ids) {
      const room = await this.history.readDay(KIND_ROOM, id, date)
      if (room) out.push(scanRoomDay(id, date, room, home, this.targetOf(id)))
    }
    return out
  }

  /** Summarise every completed home day not yet in the cache. */
  async backfill(): Promise<void> {
    if (!clockIsSet()) return
    const c = (await this.cache.getComfort()) ?? { version: COMFORT_VERSION, days: {} }
    if (c.version !== COMFORT_VERSION) c.days = {}
    const now = today()
    let added = 0
    for (const date of await this.history.listDates(KIND_HOME, 0)) {
      if (date >= now || c.days[date]) continue
      c.days[date] = await this.scanDay(date)
      added++
    }
    if (added) await this.cache.putComfort({ version: COMFORT_VERSION, days: c.days })
  }

  async invalidate(): Promise<void> {
    await this.cache.putComfort({ version: COMFORT_VERSION, days: {} })
  }

  private async todayRecords(): Promise<ComfortRecord[]> {
    const now = today()
    if (!this.#today || this.#today.date !== now || Date.now() - this.#today.at >= TODAY_REFRESH_MS) {
      this.#today = { date: now, at: Date.now(), records: await this.scanDay(now) }
    }
    return this.#today.records
  }

  /** GET /api/history/comfort[?days=N] */
  async json(rawDays: string | undefined): Promise<Record<string, unknown>> {
    // atoi: anything unparseable is 0, then clamped.
    let days = rawDays === undefined ? COMFORT_DEFAULT_DAYS : parseInt(rawDays, 10) || 0
    if (days < 1) days = 1
    if (days > COMFORT_MAX_DAYS) days = COMFORT_MAX_DAYS
    if (!clockIsSet()) return { storage: 'ok', records: [] }

    const now = today()
    const from = addDays(now, -(days - 1))
    const c = await this.cache.getComfort()
    const cached = c?.version === COMFORT_VERSION ? c.days : {}
    const records: ComfortRecord[] = []
    for (const date of Object.keys(cached).sort()) {
      if (date >= from && date < now) records.push(...cached[date])
    }
    records.push(...(await this.todayRecords()))
    return {
      storage: 'ok',
      bandC100: COMFORT_BAND_C100,
      from,
      records: records.map(r => ({
        roomId: r.roomId,
        date: r.date,
        targetEstimated: r.targetEstimated,
        heatingKnown: r.heatingKnown,
        all: splitJson(r.all),
        heating: splitJson(r.heating),
      })),
    }
  }
}
