// The Open-Meteo weather series (services/weather.ts): the 15-minute poll,
// hourly fallbacks, gap filling, backfill from the forecast and archive APIs,
// and the settings.

import { describe, expect, it } from 'vitest'
import { H, KIND_HOME, KIND_WEATHER, W, fieldCount, type Storage } from '../src/storage/index.js'
import { WeatherService, validWeather } from '../src/services/weather.js'
import { addDays, dayStart } from '../src/util/time.js'
import { at, freezeAt, tmpStorage } from './helpers.js'

const LAT = 51.5
const LON = -0.12
const TODAY = '2026-04-15'

/** A 15-minute and hourly response over [from, to), as Open-Meteo sends it with timeformat=unixtime. */
function forecastBody(from: number, to: number, opts: { gusts15?: boolean } = {}) {
  const m: number[] = []
  for (let t = from; t < to; t += 900) m.push(t)
  const h: number[] = []
  for (let t = Math.floor(from / 3600) * 3600; t < to; t += 3600) h.push(t)
  return {
    minutely_15: {
      time: m,
      temperature_2m: m.map((_, i) => 5 + i / 100),
      relative_humidity_2m: m.map(() => 81.5),
      wind_speed_10m: m.map(() => 4.26),
      wind_gusts_10m: m.map(() => (opts.gusts15 ? 9.1 : null)),
      wind_direction_10m: m.map(() => 225),
      shortwave_radiation: m.map(() => 120),
      direct_radiation: m.map(() => 80),
      diffuse_radiation: m.map(() => 40),
      precipitation: m.map(() => 0.2),
    },
    hourly: {
      time: h,
      wind_gusts_10m: h.map(() => 11.5),
      cloud_cover: h.map(() => 75),
      pressure_msl: h.map(() => 1013.2),
    },
  }
}

function archiveBody(startDate: string, endDate: string) {
  const t: number[] = []
  for (let s = dayStart(startDate); s < dayStart(addDays(endDate, 1)); s += 3600) t.push(s)
  return {
    hourly: {
      time: t,
      temperature_2m: t.map(() => -2.5),
      relative_humidity_2m: t.map(() => 90),
      wind_speed_10m: t.map(() => 7),
      wind_gusts_10m: t.map(() => 14),
      wind_direction_10m: t.map(() => 10),
      cloud_cover: t.map(() => 100),
      shortwave_radiation: t.map(() => 0),
      direct_radiation: t.map(() => 0),
      diffuse_radiation: t.map(() => 0),
      precipitation: t.map(() => 1.3),
      pressure_msl: t.map(() => 998),
    },
  }
}

function fakeOpenMeteo(forecast: () => unknown) {
  const urls: URL[] = []
  const fetchImpl = (async (url: string) => {
    const u = new URL(url)
    urls.push(u)
    const body = u.hostname.startsWith('archive') ? archiveBody(u.searchParams.get('start_date')!, u.searchParams.get('end_date')!) : forecast()
    return new Response(JSON.stringify(body), { status: 200 })
  }) as unknown as typeof fetch
  return { urls, fetchImpl }
}

async function service(storage: Storage, fetchImpl: typeof fetch) {
  const events = { appended: 0, backfilled: [] as string[] }
  const s = new WeatherService(
    storage.config,
    storage.history,
    { appended: () => events.appended++, backfilled: d => events.backfilled.push(d) },
    fetchImpl,
  )
  s.paceMs = 0
  await s.load()
  return { s, events }
}

async function seedHome(storage: Storage, date: string) {
  const row: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
  row[H.heatPowerW] = 1000
  await storage.history.appendSamples(KIND_HOME, 0, date, { kind: KIND_HOME, interval: 5, baseTs: dayStart(date) }, [{ ts: dayStart(date) + 60, row }])
}

describe('weather', () => {
  it('validates the location', () => {
    expect(validWeather({ enabled: false, latitude: null, longitude: null })).toBe(true)
    expect(validWeather({ enabled: true, latitude: null, longitude: null })).toBe(false)
    expect(validWeather({ enabled: true, latitude: 91, longitude: 0 })).toBe(false)
    expect(validWeather({ enabled: true, latitude: 51.5, longitude: -181 })).toBe(false)
    expect(validWeather({ enabled: true, latitude: -33.9, longitude: 151.2 })).toBe(true)
  })

  it('appends yesterday and today up to now, and fills a gap on the next poll', async () => {
    freezeAt(TODAY, 12, 7)
    const { storage } = await tmpStorage()
    const yesterday = addDays(TODAY, -1)
    const om = fakeOpenMeteo(() => forecastBody(dayStart(yesterday), dayStart(addDays(TODAY, 1))))
    const { s, events } = await service(storage, om.fetchImpl)
    await storage.config.putSettings('weather', { enabled: true, latitude: LAT, longitude: LON })
    await s.load()
    expect(await s.poll()).toBe(true)
    s.stop()

    const q = om.urls[0].searchParams
    expect(om.urls[0].origin + om.urls[0].pathname).toBe('https://api.open-meteo.com/v1/forecast')
    expect([q.get('latitude'), q.get('longitude'), q.get('past_days'), q.get('timeformat'), q.get('wind_speed_unit')]).toEqual(['51.5', '-0.12', '1', 'unixtime', 'ms'])
    expect(q.get('hourly')).toContain('cloud_cover')

    const y = (await storage.history.readDay(KIND_WEATHER, 0, yesterday))!
    expect([y.interval, y.rows.length]).toEqual([900, 96])
    const d = (await storage.history.readDay(KIND_WEATHER, 0, TODAY))!
    // 00:00 to 12:00 inclusive.
    expect(d.rows.length).toBe(49)
    const r = d.rows[48]
    expect(r[W.tempC100]).toBe(Math.round((5 + 144 / 100) * 100))
    expect([r[W.humidityC100], r[W.windSpeedDms], r[W.windDirDeg], r[W.precipDmm]]).toEqual([8150, 43, 225, 2])
    // Gusts, cloud and pressure from the hour, as the 15-minute series lacks them.
    expect([r[W.windGustDms], r[W.cloudCoverPct], r[W.pressureDhPa]]).toEqual([115, 75, 10132])
    // London at 12:00 BST in April, an hour before solar noon: up, south-south-east.
    expect(r[W.isDay]).toBe(1)
    expect(r[W.sunElevationC100]!).toBeGreaterThan(4000)
    expect(r[W.sunAzimuthC100]!).toBeGreaterThan(15000)
    expect(r[W.sunAzimuthC100]!).toBeLessThan(17000)
    expect(d.rows[0][W.isDay]).toBe(0)
    expect(events.appended).toBe(1)
    expect(s.currentJson()).toMatchObject({ time: at(TODAY, 12), temperature_c: 6.44, wind_gust_ms: 11.5, pressure_hpa: 1013.2, location: { latitude: LAT, longitude: LON } })

    // Two hours later, after a restart.
    freezeAt(TODAY, 14, 7)
    const again = await service(storage, om.fetchImpl)
    expect(await again.s.poll()).toBe(true)
    again.s.stop()
    expect((await storage.history.readDay(KIND_WEATHER, 0, TODAY))!.rows.length).toBe(57)
  })

  it('prefers the 15-minute gusts where there are some', async () => {
    freezeAt(TODAY, 0, 20)
    const { storage } = await tmpStorage()
    const om = fakeOpenMeteo(() => forecastBody(dayStart(TODAY), dayStart(TODAY) + 3600, { gusts15: true }))
    await storage.config.putSettings('weather', { enabled: true, latitude: LAT, longitude: LON })
    const { s } = await service(storage, om.fetchImpl)
    await s.poll()
    s.stop()
    expect((await storage.history.readDay(KIND_WEATHER, 0, TODAY))!.rows[1][W.windGustDms]).toBe(91)
  })

  it('backfills recent days at 15 minutes and older days hourly', async () => {
    freezeAt(TODAY, 9)
    const { storage } = await tmpStorage()
    const recent = '2026-03-29' // the clocks go forward: 23 hours
    const old = '2025-12-01'
    const done = '2026-04-10'
    for (const d of [old, recent, done, TODAY]) await seedHome(storage, d)
    await storage.history.putDay(0, done, { kind: KIND_WEATHER, interval: 900, baseTs: dayStart(done), rows: [] })

    const om = fakeOpenMeteo(() => forecastBody(dayStart('2026-01-13'), dayStart(addDays(TODAY, 1))))
    await storage.config.putSettings('weather', { enabled: true, latitude: LAT, longitude: LON })
    const { s, events } = await service(storage, om.fetchImpl)
    expect(await s.backfill()).toBe(2)

    const r = (await storage.history.readDay(KIND_WEATHER, 0, recent))!
    expect([r.interval, r.rows.length, r.baseTs]).toEqual([900, 92, dayStart(recent)])
    const o = (await storage.history.readDay(KIND_WEATHER, 0, old))!
    expect([o.interval, o.rows.length]).toEqual([3600, 24])
    expect([o.rows[0][W.tempC100], o.rows[0][W.precipDmm], o.rows[0][W.pressureDhPa], o.rows[0][W.cloudCoverPct]]).toEqual([-250, 13, 9980, 100])
    // Today is the poll's; a day already recorded is left alone.
    expect(await storage.history.readDay(KIND_WEATHER, 0, TODAY)).toBeNull()
    expect((await storage.history.readDay(KIND_WEATHER, 0, done))!.rows).toEqual([])

    const archive = om.urls.find(u => u.hostname === 'archive-api.open-meteo.com')!
    expect([archive.searchParams.get('start_date'), archive.searchParams.get('end_date')]).toEqual(['2025-11-30', '2025-12-02'])
    expect(om.urls.find(u => u.hostname === 'api.open-meteo.com')!.searchParams.get('past_days')).toBe('92')
    expect(events.backfilled).toEqual([old])
    expect(s.statusJson()).toMatchObject({ backfill: { running: false, days_done: 2, days_total: 2, last_date: old } })

    // Nothing left to do.
    expect(await s.backfill()).toBe(0)
  })

  it('takes recent days the forecast API returns as null from the archive', async () => {
    freezeAt(TODAY, 9)
    const { storage } = await tmpStorage()
    const gap = '2026-02-20'
    await seedHome(storage, gap)
    // The forecast's past days start well after `gap`: Open-Meteo sends those times with nulls.
    const om = fakeOpenMeteo(() => forecastBody(dayStart('2026-03-01'), dayStart(addDays(TODAY, 1))))
    await storage.config.putSettings('weather', { enabled: true, latitude: LAT, longitude: LON })
    const { s, events } = await service(storage, om.fetchImpl)
    expect(await s.backfill()).toBe(1)
    const g = (await storage.history.readDay(KIND_WEATHER, 0, gap))!
    expect([g.interval, g.rows.length, g.rows[0][W.tempC100]]).toEqual([3600, 24, -250])
    expect(om.urls.map(u => u.hostname)).toEqual(['api.open-meteo.com', 'archive-api.open-meteo.com'])
    expect(events.backfilled).toEqual([gap])
    expect(s.statusJson()).toMatchObject({ backfill: { days_done: 2, days_total: 2 } })
  })

  it('records an error and does not write', async () => {
    freezeAt(TODAY, 9)
    const { storage } = await tmpStorage()
    const fetchImpl = (async () => new Response('{"error":true,"reason":"Latitude must be in range of -90 to 90"}', { status: 400 })) as unknown as typeof fetch
    await storage.config.putSettings('weather', { enabled: true, latitude: LAT, longitude: LON })
    const { s } = await service(storage, fetchImpl)
    expect(await s.poll()).toBe(false)
    s.stop()
    expect(s.statusJson()).toMatchObject({ last_fetch: null, last_error: { http_status: 400, response: 'Latitude must be in range of -90 to 90' } })
    expect(await storage.history.listDates(KIND_WEATHER, 0)).toEqual([])
  })
})
