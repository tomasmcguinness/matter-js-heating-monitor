// History storage and the read side (history_logger.cpp, history_api.c,
// history_totals.c): slots placed by timestamp, padding, a mid-day interval
// change, downsampling, energy and the per-mode totals.

import { describe, expect, it } from 'vitest'
import { H, KIND_HOME, KIND_ROOM, fieldCount, type SeriesDay } from '../src/storage/index.js'
import { HistoryTotals, dayJson, requestedPoints, scanDay } from '../src/domain/history.js'
import { at, freezeAt, tmpStorage } from './helpers.js'

const DATE = '2026-01-15'

function homeRow(heatW: number | null, elecW: number | null, heating: number | null = null, dhw: number | null = null): (number | null)[] {
  const r: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
  r[H.heatPowerW] = heatW
  r[H.elecPowerW] = elecW
  r[H.heatingRunning] = heating
  r[H.dhwRunning] = dhw
  return r
}

describe('history store', () => {
  it('places samples by timestamp and pads gaps with null rows', async () => {
    const { storage } = await tmpStorage()
    const base = at(DATE)
    const header = { kind: KIND_HOME, interval: 5, baseTs: base } as const
    await storage.history.appendSamples(KIND_HOME, 0, DATE, header, [
      { ts: base + 10, row: homeRow(100, 20) },
      { ts: base + 20, row: homeRow(200, 40) },
    ])
    const day = (await storage.history.readDay(KIND_HOME, 0, DATE))!
    expect(day.rows.length).toBe(5)
    expect(day.rows[0].every(v => v === null)).toBe(true)
    expect(day.rows[2][H.heatPowerW]).toBe(100)
    expect(day.rows[3].every(v => v === null)).toBe(true)
    expect(day.rows[4][H.elecPowerW]).toBe(40)

    // A sample before the day's end is ignored: the file is append-only.
    await storage.history.appendSamples(KIND_HOME, 0, DATE, header, [{ ts: base + 5, row: homeRow(999, 999) }])
    expect((await storage.history.readDay(KIND_HOME, 0, DATE))!.rows[1].every(v => v === null)).toBe(true)
    expect(await storage.history.listDates(KIND_HOME, 0)).toEqual([DATE])
  })

  it("keeps the day's own header when the interval changes mid-day", async () => {
    const { storage } = await tmpStorage()
    const base = at(DATE)
    await storage.history.appendSamples(KIND_HOME, 0, DATE, { kind: KIND_HOME, interval: 5, baseTs: base }, [{ ts: base, row: homeRow(1, 1) }])
    // Written as if at 10 s: still slotted at the file's 5 s.
    await storage.history.appendSamples(KIND_HOME, 0, DATE, { kind: KIND_HOME, interval: 10, baseTs: base }, [{ ts: base + 30, row: homeRow(2, 2) }])
    const day = (await storage.history.readDay(KIND_HOME, 0, DATE))!
    expect(day.interval).toBe(5)
    expect(day.rows.length).toBe(7)
    expect(day.rows[6][H.heatPowerW]).toBe(2)
  })

  it('keeps rooms apart from the home', async () => {
    const { storage } = await tmpStorage()
    const base = at(DATE)
    await storage.history.appendSamples(KIND_ROOM, 3, DATE, { kind: KIND_ROOM, interval: 5, baseTs: base }, [{ ts: base, row: [2050, null, null, null] }])
    expect(await storage.history.listDates(KIND_ROOM, 3)).toEqual([DATE])
    expect(await storage.history.listDates(KIND_ROOM, 4)).toEqual([])
    expect(await storage.history.readDay(KIND_HOME, 0, DATE)).toBeNull()
  })
})

describe('history API body', () => {
  // An hour at 5 s: heating for the first half (3.5 kW / 0.7 kW), hot water for the second (6 / 2.5).
  const day: SeriesDay = {
    kind: KIND_HOME,
    interval: 5,
    baseTs: at(DATE),
    rows: Array.from({ length: 720 }, (_, i) => (i < 360 ? homeRow(3500, 700, 1, 0) : homeRow(6000, 2500, 0, 1))),
  }

  it('downsamples to the points asked for and integrates energy over every slot', () => {
    const body = dayJson(day, 4) as Record<string, any>
    expect(body.stride).toBe(180)
    expect(body.points.length).toBe(4)
    expect(body.points[0][0]).toBe(at(DATE))
    expect(body.points[0][1 + H.heatPowerW]).toBe(3500)
    expect(body.points[3][1 + H.elecPowerW]).toBe(2500)
    expect(body.energyWh).toEqual({ heat: 4750, electrical: 1600 })
    expect(body.cop).toBe(2.97)
    expect(body.modes.heating).toEqual({ heatWh: 1750, electricalWh: 350, cop: 5 })
    expect(body.modes.hotWater).toEqual({ heatWh: 3000, electricalWh: 1250, cop: 2.4 })
  })

  it('returns every slot for points=0 and caps the rest', () => {
    expect((dayJson(day, 0) as any).points.length).toBe(720)
    expect(requestedPoints(undefined)).toBe(500)
    expect(requestedPoints('0')).toBe(0)
    expect(requestedPoints('99999')).toBe(2000)
    expect(requestedPoints('junk')).toBe(500)
    expect(dayJson(null, 10)).toEqual({ storage: 'ok', points: [], reason: 'no data for that day' })
  })

  it('totals completed days from the cache and today live', async () => {
    const { storage } = await tmpStorage()
    await storage.history.putDay(0, DATE, day)
    await storage.history.putDay(0, '2026-01-16', { ...day, baseTs: at('2026-01-16') })
    freezeAt('2026-01-16', 12)
    const totals = new HistoryTotals(storage.history, storage.caches)
    await totals.backfill()
    // Only the completed day is cached.
    expect(Object.keys((await storage.caches.getTotals())!.days)).toEqual([DATE])
    const json = (await totals.json()) as Record<string, any>
    expect(json).toMatchObject({ storage: 'ok', from: DATE, to: '2026-01-16', days: 2 })
    expect(json.overall).toEqual({ heatWh: 9500, electricalWh: 3200, cop: 2.97 })
    expect(scanDay(day).heating.heatWs).toBe(3500 * 1800)
  })
})
