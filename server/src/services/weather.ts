// Weather from Open-Meteo (no firmware counterpart): the conditions that drive
// a house's heat loss besides the outdoor temperature -- wind, sun, cloud,
// rain, humidity, pressure -- recorded as the KIND_WEATHER history series.
//
// Every 15 minutes the forecast API is asked for yesterday and today at 15
// minute resolution (cloud cover and pressure are hourly there, and gusts are
// 15-minutely only in North America, so those fall back to the hour's value).
// Each value up to now that is newer than its day file's end is appended, so a
// gap of up to a day fills itself.
//
// A backfill writes whole days for every date the home history has and the
// weather series does not: from the forecast API at 15 minutes for the last 90
// days where it has them (it returns null beyond about 60), and from the
// archive API hourly for the rest. It runs when weather is
// first switched on, at each start, and on request.

import {
  KIND_HOME,
  KIND_WEATHER,
  type ConfigStore,
  type HistoryStore,
  type WeatherSettings,
} from '../storage/index.js'
import { hasWeather, weatherJson, weatherRow, type WeatherValues } from '../domain/weather.js'
import { sunPosition, sunTimes } from '../domain/sun.js'
import { addDays, clockIsSet, dayStart, localDate, nowUnix, today } from '../util/time.js'
import { log } from '../util/log.js'

export const DEFAULT_WEATHER: WeatherSettings = { enabled: false, latitude: null, longitude: null }

export const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
export const ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive'
const VARS_15 = [
  'temperature_2m',
  'relative_humidity_2m',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
  'shortwave_radiation',
  'direct_radiation',
  'diffuse_radiation',
  'precipitation',
] as const
const VARS_HOURLY = [...VARS_15, 'cloud_cover', 'pressure_msl'] as const
/** Taken from the hour when the 15-minute value is missing. Instantaneous, so the nearest hour stands in. */
const HOURLY_FALLBACK = ['wind_gusts_10m', 'cloud_cover', 'pressure_msl'] as const

const QUARTER_S = 900
const HOUR_S = 3600
/** The forecast API keeps 92 past days; a margin keeps whole local days inside it. */
const FORECAST_PAST_DAYS = 92
const FORECAST_BACKFILL_DAYS = 90
const ARCHIVE_CHUNK_DAYS = 366
const POLL_OFFSET_S = 60
const RETRY_MS = 120_000
const BACKFILL_PACE_MS = 1000
const HTTP_TIMEOUT_MS = 30_000
const RESPONSE_MAX = 200

type Series = Record<string, (number | null)[] | undefined> & { time?: number[] }
interface OpenMeteoResponse {
  minutely_15?: Series
  hourly?: Series
  error?: boolean
  reason?: string
}

export interface WeatherResult {
  success: boolean
  http_status: number
  response: string
}

export interface WeatherSinks {
  /** New samples were appended (the InfluxDB export picks them up). */
  appended(): void
  /** Whole days were written behind the export, from this date. */
  backfilled(earliest: string): void
}

export function validWeather(c: WeatherSettings): boolean {
  const ok = (v: number | null, max: number) => v === null || (Number.isFinite(v) && Math.abs(v) <= max)
  if (!ok(c.latitude, 90) || !ok(c.longitude, 180)) return false
  // Switched on only with a location.
  return !c.enabled || (c.latitude !== null && c.longitude !== null)
}

/** Unix second -> values, from a response's 15-minute and hourly series. */
export function samplesFrom(res: OpenMeteoResponse, resolution: 'minutely_15' | 'hourly'): Map<number, WeatherValues> {
  const out = new Map<number, WeatherValues>()
  const take = (s: Series | undefined, vars: readonly string[], into: Map<number, WeatherValues>) => {
    if (!s?.time) return
    s.time.forEach((t, i) => {
      const v: Record<string, number | null> = {}
      for (const name of vars) v[name] = s[name]?.[i] ?? null
      into.set(t, v as WeatherValues)
    })
  }
  if (resolution === 'hourly') {
    take(res.hourly, VARS_HOURLY, out)
    return out
  }
  take(res.minutely_15, VARS_15, out)
  const hourly = new Map<number, WeatherValues>()
  take(res.hourly, VARS_HOURLY, hourly)
  for (const [t, v] of out) {
    const h = hourly.get(Math.round(t / HOUR_S) * HOUR_S)
    if (!h) continue
    for (const name of HOURLY_FALLBACK) if (v[name] === null || v[name] === undefined) v[name] = h[name] ?? null
  }
  return out
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export class WeatherService {
  #config: WeatherSettings = { ...DEFAULT_WEATHER }
  #timer: NodeJS.Timeout | undefined
  #generation = 0
  /** Polls and backfills run one at a time, so they never write a day at once. */
  #chain: Promise<unknown> = Promise.resolve()
  #latest: { ts: number; row: (number | null)[] } | null = null
  #status = {
    lastFetch: 0,
    lastError: null as (WeatherResult & { time: number }) | null,
    backfill: { running: false, daysDone: 0, daysTotal: 0, lastDate: null as string | null, finished: 0 },
  }
  /** Overridable for tests. */
  paceMs = BACKFILL_PACE_MS

  constructor(
    private store: ConfigStore,
    private history: HistoryStore,
    private sinks: WeatherSinks,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async load(): Promise<void> {
    const s = await this.store.getSettings<WeatherSettings>('weather')
    if (s) this.#config = { ...DEFAULT_WEATHER, ...s }
  }

  /** The location, when one is saved. */
  get location(): { latitude: number; longitude: number } | null {
    const { latitude, longitude } = this.#config
    return latitude === null || longitude === null ? null : { latitude, longitude }
  }

  configJson(): Record<string, unknown> {
    const c = this.#config
    return { enabled: c.enabled, latitude: c.latitude, longitude: c.longitude }
  }

  /** Absent fields are kept. Returns false if invalid. */
  async update(patch: Partial<WeatherSettings>): Promise<boolean> {
    const next = { ...this.#config }
    if (patch.latitude !== undefined) next.latitude = patch.latitude
    if (patch.longitude !== undefined) next.longitude = patch.longitude
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (!validWeather(next)) return false
    this.#config = next
    await this.store.putSettings('weather', next)
    this.start()
    return true
  }

  statusJson(): Record<string, unknown> {
    const s = this.#status
    const b = s.backfill
    return {
      last_fetch: s.lastFetch || null,
      last_error: s.lastError,
      newest_sample: this.#latest?.ts ?? null,
      backfill: {
        running: b.running,
        days_done: b.daysDone,
        days_total: b.daysTotal,
        last_date: b.lastDate,
        finished: b.finished || null,
      },
    }
  }

  /** GET /api/weather: the newest sample in plain units, and the sun now and today. */
  currentJson(): Record<string, unknown> {
    const loc = this.location
    const now = nowUnix()
    let sun: Record<string, unknown> | null = null
    if (loc && clockIsSet()) {
      const pos = sunPosition(now, loc.latitude, loc.longitude)
      const times = sunTimes(today(), loc.latitude, loc.longitude)
      sun = {
        elevation_deg: Math.round(pos.elevation * 100) / 100,
        azimuth_deg: Math.round(pos.azimuth * 100) / 100,
        sunrise: times.sunrise,
        sunset: times.sunset,
        daylight_s: times.daylightS,
      }
    }
    return {
      enabled: this.#config.enabled,
      location: loc,
      time: this.#latest?.ts ?? null,
      ...(this.#latest ? weatherJson(this.#latest.row) : {}),
      sun,
    }
  }

  start(): void {
    this.stop()
    if (!this.#config.enabled || !this.location) return
    const generation = this.#generation
    log.info('weather', `Recording Open-Meteo weather for ${this.location.latitude}, ${this.location.longitude}`)
    void this.#loadLatest()
    void this.poll().then(() => {
      if (generation === this.#generation) void this.backfill()
    })
  }

  stop(): void {
    this.#generation++
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  /** Resolves when the running poll or backfill is done. */
  idle(): Promise<void> {
    return this.#chain.then(() => undefined)
  }

  #schedule(delayMs?: number): void {
    clearTimeout(this.#timer)
    const now = nowUnix()
    const next = Math.floor(now / QUARTER_S) * QUARTER_S + QUARTER_S + POLL_OFFSET_S
    this.#timer = setTimeout(() => void this.poll(), delayMs ?? Math.max(1000, (next - now) * 1000))
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn)
    this.#chain = run.catch(() => undefined)
    return run
  }

  async #loadLatest(): Promise<void> {
    if (!clockIsSet()) return
    for (const date of [today(), addDays(today(), -1)]) {
      const day = await this.history.readDay(KIND_WEATHER, 0, date)
      if (!day) continue
      for (let i = day.rows.length - 1; i >= 0; i--) {
        if (hasWeather(day.rows[i])) {
          const ts = day.baseTs + i * day.interval
          if (!this.#latest || ts > this.#latest.ts) this.#latest = { ts, row: day.rows[i] }
          return
        }
      }
    }
  }

  /** Fetch yesterday and today and append what is new. Resolves true when it fetched. */
  poll(): Promise<boolean> {
    const generation = this.#generation
    return this.#serial(async () => {
      const loc = this.location
      if (!this.#config.enabled || !loc || generation !== this.#generation) return false
      if (!clockIsSet()) {
        this.#schedule(RETRY_MS)
        return false
      }
      const res = await this.#get(FORECAST_URL, {
        latitude: loc.latitude,
        longitude: loc.longitude,
        minutely_15: VARS_15.join(','),
        hourly: VARS_HOURLY.join(','),
        past_days: 1,
        forecast_days: 1,
      })
      if (generation !== this.#generation) return false
      if (!res) {
        this.#schedule(RETRY_MS)
        return false
      }
      const now = nowUnix()
      const byDate = new Map<string, { ts: number; row: (number | null)[] }[]>()
      for (const [ts, v] of samplesFrom(res, 'minutely_15')) {
        if (ts > now) continue
        const row = weatherRow(ts, v, loc.latitude, loc.longitude)
        if (!hasWeather(row)) continue
        const date = localDate(ts)
        const list = byDate.get(date) ?? []
        list.push({ ts, row })
        byDate.set(date, list)
        if (!this.#latest || ts >= this.#latest.ts) this.#latest = { ts, row }
      }
      for (const [date, samples] of byDate) {
        await this.history.appendSamples(KIND_WEATHER, 0, date, { kind: KIND_WEATHER, interval: QUARTER_S, baseTs: dayStart(date) }, samples)
      }
      this.#schedule()
      if (byDate.size) this.sinks.appended()
      return true
    })
  }

  /**
   * Write whole days for every date with home history and no weather, except
   * today (the poll writes that). Resolves with the number of days written.
   */
  backfill(): Promise<number> {
    const generation = this.#generation
    return this.#serial(async () => {
      const loc = this.location
      if (!this.#config.enabled || !loc || !clockIsSet()) return 0
      const have = new Set(await this.history.listDates(KIND_WEATHER, 0))
      const todayDate = today()
      const missing = (await this.history.listDates(KIND_HOME, 0)).filter(d => d < todayDate && !have.has(d))
      const b = this.#status.backfill
      Object.assign(b, { running: true, daysDone: 0, daysTotal: missing.length, lastDate: null })
      const written: string[] = []
      try {
        if (!missing.length) return 0
        log.info('weather', `Backfilling weather for ${missing.length} days`)
        const recentFrom = addDays(todayDate, -FORECAST_BACKFILL_DAYS)
        const recent = missing.filter(d => d >= recentFrom)
        let old = missing.filter(d => d < recentFrom)

        if (recent.length) {
          const res = await this.#get(FORECAST_URL, {
            latitude: loc.latitude,
            longitude: loc.longitude,
            minutely_15: VARS_15.join(','),
            hourly: VARS_HOURLY.join(','),
            past_days: FORECAST_PAST_DAYS,
            forecast_days: 1,
          })
          if (generation !== this.#generation) return written.length
          if (res) {
            const done = await this.#writeDays(recent, samplesFrom(res, 'minutely_15'), QUARTER_S, loc)
            written.push(...done)
            // The forecast API lists 92 past days but fills only the last 60 or so; the rest
            // come back null and are fetched from the archive with the older days.
            const left = recent.filter(d => !done.includes(d))
            if (left.length) {
              old = [...old, ...left].sort()
              b.daysTotal += left.length
            }
          }
        }

        // Runs of up to a year per request, a day either side for the time zone.
        let requests = recent.length ? 1 : 0
        for (let i = 0; i < old.length; ) {
          let j = i
          while (j + 1 < old.length && old[j + 1] <= addDays(old[i], ARCHIVE_CHUNK_DAYS - 1)) j++
          const chunk = old.slice(i, j + 1)
          i = j + 1
          if (requests++) await sleep(this.paceMs)
          const res = await this.#get(ARCHIVE_URL, {
            latitude: loc.latitude,
            longitude: loc.longitude,
            hourly: VARS_HOURLY.join(','),
            start_date: addDays(chunk[0], -1),
            end_date: addDays(chunk[chunk.length - 1], 1),
          })
          if (generation !== this.#generation) return written.length
          if (!res) break
          written.push(...(await this.#writeDays(chunk, samplesFrom(res, 'hourly'), HOUR_S, loc)))
        }
      } finally {
        b.running = false
        b.finished = nowUnix()
        if (written.length) {
          written.sort()
          log.info('weather', `Backfilled weather for ${written.length} days from ${written[0]}`)
          this.sinks.backfilled(written[0])
        }
      }
      return written.length
    })
  }

  /** Write each date that has any reading; a date with none is left for a later backfill. */
  async #writeDays(
    dates: string[],
    samples: Map<number, WeatherValues>,
    interval: number,
    loc: { latitude: number; longitude: number },
  ): Promise<string[]> {
    const written: string[] = []
    const b = this.#status.backfill
    for (const date of dates) {
      const baseTs = dayStart(date)
      const slots = Math.ceil((dayStart(addDays(date, 1)) - baseTs) / interval)
      let any = false
      const rows: (number | null)[][] = []
      for (let i = 0; i < slots; i++) {
        const ts = baseTs + i * interval
        const v = samples.get(ts)
        const row = weatherRow(ts, v ?? {}, loc.latitude, loc.longitude)
        if (hasWeather(row)) any = true
        rows.push(row)
      }
      b.daysDone++
      b.lastDate = date
      if (!any) continue
      await this.history.putDay(0, date, { kind: KIND_WEATHER, interval, baseTs, rows })
      written.push(date)
    }
    return written
  }

  async #get(url: string, params: Record<string, string | number>): Promise<OpenMeteoResponse | null> {
    const query = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), timeformat: 'unixtime', wind_speed_unit: 'ms' })
    let result: WeatherResult
    try {
      const res = await this.fetchImpl(`${url}?${query}`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
      const text = await res.text()
      if (res.status === 200) {
        try {
          const body = JSON.parse(text) as OpenMeteoResponse
          if (!body.error) {
            this.#status.lastFetch = nowUnix()
            return body
          }
          result = { success: false, http_status: res.status, response: (body.reason ?? text).slice(0, RESPONSE_MAX) }
        } catch {
          result = { success: false, http_status: res.status, response: 'The response was not JSON' }
        }
      } else {
        let reason = text
        try {
          reason = (JSON.parse(text) as OpenMeteoResponse).reason ?? text
        } catch {
          // Keep the text.
        }
        result = { success: false, http_status: res.status, response: reason.slice(0, RESPONSE_MAX) }
      }
    } catch (e) {
      result = { success: false, http_status: 0, response: (e as Error).message.slice(0, RESPONSE_MAX) }
    }
    this.#status.lastError = { time: nowUnix(), ...result }
    log.warn('weather', `Open-Meteo request failed (HTTP ${result.http_status}): ${result.response}`)
    return null
  }
}
