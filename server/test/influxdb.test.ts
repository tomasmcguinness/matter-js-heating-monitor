// The InfluxDB export: line protocol, live writes, catching up from the history
// files after a restart or failure, and backfill.

import { afterEach, describe, expect, it } from 'vitest'
import { gunzipSync } from 'node:zlib'
import { H, KIND_HOME, KIND_RADIATOR, KIND_ROOM, KIND_WEATHER, fieldCount, type SeriesKind, type Storage } from '../src/storage/index.js'
import { InfluxDbExporter, homeLiveFields, lineFor, radiatorLiveFields, roomLiveFields, type LiveFields } from '../src/services/influxdb.js'
import { emptyHeatLoss } from '../src/domain/rooms.js'
import { weatherRow } from '../src/domain/weather.js'
import { dayStart } from '../src/util/time.js'
import { sunTimes } from '../src/domain/sun.js'
import { emptyHomeLive } from '../src/domain/home.js'
import { at, freezeAt, tmpStorage } from './helpers.js'

const DAY1 = '2026-01-14'
const DAY2 = '2026-01-15'

function homeRow(heatW: number | null, flowC100: number | null = null, heating: number | null = null): (number | null)[] {
  const r: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
  r[H.heatPowerW] = heatW
  r[H.flowTempC100] = flowC100
  r[H.heatingRunning] = heating
  return r
}

interface Sent {
  url: string
  headers: Record<string, string>
  lines: string[]
}

function fakeInflux(statuses: number[] = []) {
  const sent: Sent[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const status = statuses.length ? statuses.shift()! : 204
    if (status === 204) {
      sent.push({
        url,
        headers: init.headers as Record<string, string>,
        lines: gunzipSync(init.body as Buffer).toString('utf8').split('\n'),
      })
    }
    return new Response(status === 204 ? null : '{"code":"internal error"}', { status })
  }) as unknown as typeof fetch
  return { sent, fetchImpl, lines: () => sent.flatMap(s => s.lines) }
}

const exporters: InfluxDbExporter[] = []
afterEach(async () => {
  while (exporters.length) await exporters.pop()!.stop()
})

function exporter(
  storage: Storage,
  fetchImpl: typeof fetch,
  flushedUntil: () => number = () => 0,
  live?: (kind: SeriesKind, id: number) => LiveFields | null,
) {
  const names: Record<string, string> = { [`${KIND_ROOM}/1`]: 'Living room', [`${KIND_RADIATOR}/2`]: 'Bay' }
  const e = new InfluxDbExporter(
    storage.config,
    {
      history: storage.history,
      flushedUntil,
      interval: () => 5,
      name: (kind: SeriesKind, id: number) => names[`${kind}/${id}`] ?? null,
      home: () => ({ ...emptyHomeLive(), heatMeterPower: 4_200_000 }),
      weatherLocation: () => ({ latitude: 51.5, longitude: -0.12 }),
      live,
    },
    fetchImpl,
  )
  exporters.push(e)
  return e
}

async function seedDay(storage: Storage, date: string, slots: number) {
  const base = at(date)
  const header = (kind: SeriesKind) => ({ kind, interval: 5, baseTs: base })
  const ts = Array.from({ length: slots }, (_, i) => base + i * 5)
  await storage.history.appendSamples(KIND_HOME, 0, date, header(KIND_HOME), ts.map((t, i) => ({ ts: t, row: homeRow(1000 + i, 3550, 1) })))
  await storage.history.appendSamples(KIND_ROOM, 1, date, header(KIND_ROOM), ts.map(t => ({ ts: t, row: [2050, null, 2100, null] })))
}

describe('line protocol', () => {
  it('writes plain units, integer flags and escaped name tags', () => {
    expect(lineFor(KIND_HOME, 0, null, 100, homeRow(3500, 4512, 1))).toBe('heating_home heat_output_w=3500,flow_temp_c=45.12,heating_running=1i 100')
    expect(lineFor(KIND_ROOM, 3, 'Kid, room=2', 100, [1990, null, 2000, null])).toBe(
      'heating_room,room=Kid\\,\\ room\\=2,room_id=3 temperature_c=19.9,target_temp_c=20 100',
    )
    expect(lineFor(KIND_RADIATOR, 2, null, 100, [4000, 3500, null, null])).toBe('heating_radiator,radiator_id=2 flow_temp_c=40,return_temp_c=35 100')
    expect(lineFor(KIND_HOME, 0, null, 100, homeRow(null))).toBeNull()
  })

  it('appends the live figures as floats, after the recorded ones', () => {
    expect(lineFor(KIND_HOME, 0, null, 100, homeRow(3500), { emitter_output_w: 3540, ufh_output_w: 1749 })).toBe(
      'heating_home heat_output_w=3500,emitter_output_w=3540,ufh_output_w=1749 100',
    )
    expect(lineFor(KIND_RADIATOR, 2, null, 100, [null, null, null, null], { output_w: 0 })).toBe('heating_radiator,radiator_id=2 output_w=0 100')
    expect(lineFor(KIND_HOME, 0, null, 100, homeRow(null), {})).toBeNull()
  })
})

describe('live figures', () => {
  const home = (over: Partial<ReturnType<typeof emptyHomeLive>> = {}) => ({
    ...emptyHomeLive(),
    outdoorTemperature: 1030,
    totalRadiatorOutput: 1791,
    totalUfhOutput: 1749,
    ufhUnassignedOutput: 19,
    totalPredictedHeatLossAtCurrentTemperature: 3542,
    totalMeasuredHeatLossAtCurrentTemperature: 3456,
    ...over,
  })

  it('gives the home its emitter totals, split, and heat loss', () => {
    expect(homeLiveFields(home(), [233, null, 1558], true)).toEqual({
      radiator_output_w: 1791,
      ufh_output_w: 1749,
      emitter_output_w: 3540,
      ufh_unassigned_w: 19,
      predicted_heat_loss_w: 3542,
      measured_heat_loss_w: 3456,
    })
  })

  it('leaves out what is not known', () => {
    // No radiator reading, no manifold, no outdoor temperature.
    expect(homeLiveFields(home({ totalRadiatorOutput: 0, totalUfhOutput: null, ufhUnassignedOutput: null, outdoorTemperature: null }), [null], true)).toEqual({})
    // UFH alone still makes an emitter total; no room with a measured figure means no measured total.
    expect(homeLiveFields(home({ totalRadiatorOutput: 0 }), [], false)).toEqual({
      ufh_output_w: 1749,
      emitter_output_w: 1749,
      ufh_unassigned_w: 19,
      predicted_heat_loss_w: 3542,
    })
  })

  it('gives a room its heat input and heat loss', () => {
    const heatLoss = { ...emptyHeatLoss(), hasPredicted: true, hasMeasured: true, predictedAtCurrent: 910, measuredPerDegree: 146, measuredAtCurrent: 1661 }
    expect(roomLiveFields({ currentTemperature: 2168, heatLoss, ufhInput: 1486 }, [183])).toEqual({
      radiator_input_w: 183,
      ufh_input_w: 1486,
      heat_input_w: 1669,
      predicted_heat_loss_w: 910,
      measured_heat_loss_w: 1661,
      measured_w_per_k: 146,
    })
    // A radiator with no reading and no room temperature: only what is known.
    const predictedOnly = { ...emptyHeatLoss(), hasPredicted: true }
    expect(roomLiveFields({ currentTemperature: null, heatLoss: predictedOnly, ufhInput: null }, [null])).toEqual({})
  })

  it("gives a radiator its output and a manifold its flow", () => {
    expect(radiatorLiveFields({ flowTemp: 3238, returnTemp: 2603, meanWaterTemperature: 2920, heatOutput: 315, ufhFlowLph: null })).toEqual({ output_w: 315 })
    expect(radiatorLiveFields({ flowTemp: 3228, returnTemp: 2585, meanWaterTemperature: 2906, heatOutput: 1749, ufhFlowLph: 234 })).toEqual({
      output_w: 1749,
      ufh_flow_lph: 234,
    })
    expect(radiatorLiveFields({ flowTemp: null, returnTemp: null, meanWaterTemperature: null, heatOutput: null, ufhFlowLph: null })).toEqual({})
  })
})

describe('InfluxDB export', () => {
  it('writes live records and advances the cursor', async () => {
    freezeAt(DAY2, 12)
    const { storage } = await tmpStorage()
    const influx = fakeInflux()
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2, 12))
    expect(await e.update({ enabled: true, url: 'http://influx:8086/', org: 'home', bucket: 'heating', token: 'secret' })).toBe(true)
    expect(e.configJson()).toEqual({ enabled: true, url: 'http://influx:8086/', org: 'home', bucket: 'heating', token_set: true })
    expect(e.exportedUntil).toBe(at(DAY2, 12))
    await e.kick()

    const t = at(DAY2, 12)
    e.record(t + 5, [
      { kind: KIND_HOME, id: 0, row: homeRow(2000) },
      { kind: KIND_ROOM, id: 1, row: [2050, null, 2100, null] },
      { kind: KIND_RADIATOR, id: 9, row: [null, null, null, null] },
    ])
    e.record(t + 10, [{ kind: KIND_HOME, id: 0, row: homeRow(2100) }])
    await e.kick()

    expect(influx.sent).toHaveLength(1)
    expect(influx.sent[0].url).toBe('http://influx:8086/api/v2/write?bucket=heating&precision=s&org=home')
    expect(influx.sent[0].headers).toMatchObject({ Authorization: 'Token secret', 'Content-Encoding': 'gzip' })
    expect(influx.lines()).toEqual([
      `heating_home heat_output_w=2000 ${t + 5}`,
      `heating_room,room=Living\\ room,room_id=1 temperature_c=20.5,target_temp_c=21 ${t + 5}`,
      `heating_home heat_output_w=2100 ${t + 10}`,
    ])
    expect(e.exportedUntil).toBe(t + 10)
    expect(e.statusJson()).toMatchObject({ points_written: 3, queued: 0, writes_failed: 0 })
  })

  it('adds the live figures to live points only', async () => {
    freezeAt(DAY2, 12)
    const { storage } = await tmpStorage()
    await seedDay(storage, DAY2, 2)
    const influx = fakeInflux()
    const live = (kind: SeriesKind, id: number): LiveFields | null =>
      kind === KIND_HOME ? { emitter_output_w: 3540 } : kind === KIND_ROOM && id === 1 ? { heat_input_w: 315 } : null
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2, 12), live)
    await e.update({ enabled: true, url: 'http://influx:8086', org: '', bucket: 'heating', token: '' })
    await e.backfill(DAY2)
    await e.kick()

    // The files have been sent up to the flush (12:00); this is the next tick.
    const t = at(DAY2, 12) + 5
    e.record(t, [
      { kind: KIND_HOME, id: 0, row: homeRow(3500) },
      { kind: KIND_ROOM, id: 1, row: [2128, null, 2100, null] },
    ])
    await e.kick()

    const lines = influx.lines()
    // The day file's points have no live figures; the live ones do.
    expect(lines.filter(l => l.startsWith('heating_home') && l.endsWith(` ${at(DAY2)}`))).toEqual([`heating_home heat_output_w=1000,flow_temp_c=35.5,heating_running=1i ${at(DAY2)}`])
    expect(lines.slice(-2)).toEqual([
      `heating_home heat_output_w=3500,emitter_output_w=3540 ${t}`,
      `heating_room,room=Living\\ room,room_id=1 temperature_c=21.28,target_temp_c=21,heat_input_w=315 ${t}`,
    ])
  })

  it('keeps what failed and sends it on the retry', async () => {
    freezeAt(DAY2, 12)
    const { storage } = await tmpStorage()
    const influx = fakeInflux([503])
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2, 12))
    await e.update({ enabled: true, url: 'http://influx:8086', bucket: 'heating' })
    await e.kick()
    const t = at(DAY2, 12)
    e.record(t + 5, [{ kind: KIND_HOME, id: 0, row: homeRow(2000) }])
    await e.kick()
    expect(e.exportedUntil).toBe(t)
    expect(e.statusJson()).toMatchObject({ writes_failed: 1, queued: 1, last_error: { http_status: 503 } })
    expect(influx.sent).toHaveLength(0)
  })

  it('catches up from the history files after a restart', async () => {
    freezeAt(DAY2, 1)
    const { storage } = await tmpStorage()
    await seedDay(storage, DAY2, 12)
    await storage.config.putSettings('influxdb', { enabled: true, url: 'http://influx:8086', org: '', bucket: 'heating', token: '' })
    // Written up to slot 5 (00:00:25) before the restart.
    await storage.config.putSettings('influxdb-cursor', { exportedUntil: at(DAY2) + 25 })
    const influx = fakeInflux()
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2) + 55)
    await e.load()
    e.start()
    await e.kick()

    const homes = influx.lines().filter(l => l.startsWith('heating_home'))
    expect(homes.map(l => Number(l.split(' ')[2]))).toEqual([30, 35, 40, 45, 50, 55].map(s => at(DAY2) + s))
    expect(homes[0]).toBe(`heating_home heat_output_w=1006,flow_temp_c=35.5,heating_running=1i ${at(DAY2) + 30}`)
    expect(influx.lines().filter(l => l.startsWith('heating_room,room=Living\\ room,room_id=1 '))).toHaveLength(6)
    expect(e.exportedUntil).toBe(at(DAY2) + 55)
    expect(e.statusJson()).toMatchObject({ catching_up: false })
    expect(await storage.config.getSettings('influxdb-cursor')).toMatchObject({ exportedUntil: at(DAY2) + 55 })
  })

  it('waits for the files before filling a gap ahead of the queue', async () => {
    freezeAt(DAY2, 1)
    const { storage } = await tmpStorage()
    await seedDay(storage, DAY2, 12)
    await storage.config.putSettings('influxdb', { enabled: true, url: 'http://influx:8086', org: '', bucket: 'heating', token: '' })
    await storage.config.putSettings('influxdb-cursor', { exportedUntil: at(DAY2) + 25 })
    const influx = fakeInflux()
    let flushed = 0
    const e = exporter(storage, influx.fetchImpl, () => flushed)
    await e.load()
    e.start()
    e.record(at(DAY2) + 60, [{ kind: KIND_HOME, id: 0, row: homeRow(5) }])
    await e.kick()
    expect(influx.sent).toHaveLength(0)

    flushed = at(DAY2) + 60
    await e.kick()
    const homes = influx.lines().filter(l => l.startsWith('heating_home'))
    expect(homes.map(l => Number(l.split(' ')[2]) - at(DAY2))).toEqual([30, 35, 40, 45, 50, 55, 60])
    expect(e.exportedUntil).toBe(at(DAY2) + 60)
  })

  it('backfills from a date, or from the first day recorded', async () => {
    freezeAt(DAY2, 1)
    const { storage } = await tmpStorage()
    await seedDay(storage, DAY1, 3)
    await seedDay(storage, DAY2, 3)
    const influx = fakeInflux()
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2) + 10)
    expect(await e.backfill()).toEqual({ ok: false, reason: 'The InfluxDB export is not enabled' })
    await e.update({ enabled: true, url: 'http://influx:8086', bucket: 'heating' })
    await e.kick()
    expect(influx.sent).toHaveLength(0)

    expect(await e.backfill(DAY2)).toEqual({ ok: true, from: DAY2 })
    await e.kick()
    expect(influx.lines().filter(l => l.startsWith('heating_home'))).toHaveLength(3)

    influx.sent.length = 0
    expect(await e.backfill()).toEqual({ ok: true, from: DAY1 })
    await e.kick()
    const homes = influx.lines().filter(l => l.startsWith('heating_home'))
    expect(homes.map(l => Number(l.split(' ')[2]))).toEqual([0, 5, 10].flatMap(s => [at(DAY1) + s]).concat([0, 5, 10].map(s => at(DAY2) + s)))
    expect(e.exportedUntil).toBe(at(DAY2) + 10)
    expect(await e.backfill('2026-02-30')).toEqual({ ok: false, reason: 'The date must be YYYY-MM-DD' })
  })

  it('tests with the current readings', async () => {
    freezeAt(DAY2, 12)
    const { storage } = await tmpStorage()
    const influx = fakeInflux()
    const e = exporter(storage, influx.fetchImpl)
    await e.update({ url: 'http://influx:8086', bucket: 'heating' })
    expect(await e.test()).toEqual({ sent: true, result: { success: true, http_status: 204, response: '' } })
    expect(influx.lines()).toEqual([`heating_home heat_output_w=4200 ${at(DAY2, 12)}`])
    expect(await e.update({ url: 'ftp://x' })).toBe(false)
    expect(await e.update({ bucket: ' ' })).toBe(false)
  })
})

describe('InfluxDB weather export', () => {
  const weather = (ts: number) => ({ ts, row: weatherRow(ts, { temperature_2m: 7.25, wind_speed_10m: 3.4, cloud_cover: 60 }, 51.5, -0.12) })
  const appendWeather = (storage: Storage, date: string, ts: number[]) =>
    storage.history.appendSamples(KIND_WEATHER, 0, date, { kind: KIND_WEATHER, interval: 900, baseTs: dayStart(date) }, ts.map(weather))

  it('writes weather lines, with its own cursor, even behind the history', async () => {
    freezeAt(DAY2, 12, 7)
    const { storage } = await tmpStorage()
    const influx = fakeInflux()
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2, 12, 7))
    await e.update({ enabled: true, url: 'http://influx:8086', bucket: 'heating' })
    await e.kick()
    // The history has been written to 12:07:05; the weather model's 12:00 and 12:15 samples arrive after.
    e.record(at(DAY2, 12, 7) + 5, [{ kind: KIND_HOME, id: 0, row: homeRow(10) }])
    await e.kick()
    await appendWeather(storage, DAY2, [at(DAY2, 12, 0), at(DAY2, 12, 15)])
    await e.kickWeather()

    const lines = influx.lines().filter(l => l.startsWith('heating_weather'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(new RegExp(`^heating_weather temperature_c=7.25,wind_speed_ms=3.4,cloud_cover_pct=60,sun_elevation_deg=[0-9.]+,sun_azimuth_deg=[0-9.]+,is_day=1i ${at(DAY2, 12, 15)}$`))
    expect(e.weatherExportedUntil).toBe(at(DAY2, 12, 15))
    expect(e.exportedUntil).toBe(at(DAY2, 12, 7) + 5)
    expect(await storage.config.getSettings('influxdb-cursor')).toMatchObject({ weatherExportedUntil: at(DAY2, 12, 15) })
  })

  it('sends a backfilled weather day with its sun times', async () => {
    freezeAt(DAY2, 12)
    const { storage } = await tmpStorage()
    const influx = fakeInflux()
    const e = exporter(storage, influx.fetchImpl, () => at(DAY2, 12))
    await e.update({ enabled: true, url: 'http://influx:8086', bucket: 'heating' })
    await e.kick()
    await appendWeather(storage, DAY1, [at(DAY1, 0), at(DAY1, 6), at(DAY1, 23, 45)])
    await e.rewindWeather(DAY1)

    const lines = influx.lines()
    const sun = lines.find(l => l.startsWith('heating_sun '))!
    const times = sunTimes(DAY1, 51.5, -0.12)
    expect(sun).toBe(`heating_sun sunrise=${times.sunrise}i,daylight_s=${times.daylightS}i,sunset=${times.sunset}i ${at(DAY1)}`)
    expect(lines.filter(l => l.startsWith('heating_weather '))).toHaveLength(3)
    expect(e.weatherExportedUntil).toBe(at(DAY1, 23, 45))
    // The history cursor is untouched.
    expect(e.exportedUntil).toBe(at(DAY2, 12))
    // Nothing new: nothing sent again.
    influx.sent.length = 0
    await e.kickWeather()
    expect(influx.sent).toHaveLength(0)
  })
})
