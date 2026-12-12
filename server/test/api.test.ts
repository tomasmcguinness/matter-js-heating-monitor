// The HTTP API through fastify.inject: the firmware's paths, status codes,
// error texts and JSON shapes, and the MCP endpoint over recorded history.

import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { HeatingConfig } from '../src/config.js'
import { Monitor } from '../src/monitor.js'
import { buildServer } from '../src/api/http.js'
import { H, KIND_HOME, KIND_RADIATOR, KIND_ROOM, fieldCount } from '../src/storage/index.js'
import { sunTimes } from '../src/domain/sun.js'
import { at, freezeAt, tmpDir } from './helpers.js'

let app: FastifyInstance | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

async function server() {
  const dataDir = await tmpDir()
  const config: HeatingConfig = {
    httpPort: 0,
    httpHost: '127.0.0.1',
    timezone: 'Europe/London',
    dataDir,
    storage: { driver: 'json' },
    uiDir: path.join(dataDir, 'no-ui'),
    matter: { enabled: false, fabricLabel: 'test', fabricId: 1, port: 0, regulatoryCountryCode: 'XX' },
    name: 'Heating Monitor',
    mdns: { hostname: '' },
    deviceId: 'heating_monitor_test',
  }
  const monitor = new Monitor(config)
  await monitor.load()
  app = await buildServer(monitor)
  return { app, monitor }
}

const json = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) })

describe('REST API', () => {
  it('manages radiators and rooms with the firmware status codes', async () => {
    const { app } = await server()
    const rad = { name: 'Bay', mqttName: '', type: 1, output: 1500, flowSensorNodeId: 0, flowSensorEndpointId: 0, returnSensorNodeId: 0, returnSensorEndpointId: 0 }
    let r = await app.inject({ method: 'POST', url: '/api/radiators', ...json(rad) })
    expect([r.statusCode, r.json()]).toEqual([200, { radiatorId: 1 }])

    const room = { name: 'lounge', targetTemperature: 2100, temperatureSensorNodeId: 0, temperatureSensorEndpointId: 0, radiatorIds: [1] }
    r = await app.inject({ method: 'POST', url: '/api/rooms', ...json(room) })
    expect([r.statusCode, r.json()]).toEqual([200, { roomId: 1 }])
    await app.inject({ method: 'POST', url: '/api/rooms', ...json({ ...room, name: 'Attic', radiatorIds: [] }) })

    r = await app.inject({ method: 'POST', url: '/api/rooms', ...json({ name: 'No target' }) })
    expect([r.statusCode, r.body]).toEqual([400, 'Missing required field'])

    // Sorted by name, case-insensitively.
    r = await app.inject({ url: '/api/rooms' })
    expect(r.json().map((x: { name: string }) => x.name)).toEqual(['Attic', 'lounge'])
    expect(r.json()[1]).toMatchObject({ predictedHeatLoss: 0, measuredHeatLoss: null, radiators: [{ radiatorId: 1, name: 'Bay' }] })

    r = await app.inject({ url: '/api/radiators/1' })
    expect(r.json()).toMatchObject({ roomId: 1, roomName: 'lounge', roomTemperature: null, output: 1500 })

    r = await app.inject({ method: 'PUT', url: '/api/radiators/1', ...json({ ...rad, output: 1600 }) })
    expect([r.statusCode, r.body]).toEqual([201, ''])
    r = await app.inject({ method: 'PUT', url: '/api/rooms/1', ...json({ ...room, targetTemperature: 2000 }) })
    expect([r.statusCode, r.body]).toEqual([200, 'Updated'])
    expect((await app.inject({ url: '/api/rooms/1' })).json()).toMatchObject({ targetTemperature: 2000, mqttName: '' })

    r = await app.inject({ method: 'DELETE', url: '/api/radiators/9' })
    expect([r.statusCode, r.body]).toEqual([400, 'Failed to remove radiator'])
    r = await app.inject({ method: 'DELETE', url: '/api/radiators/1' })
    expect([r.statusCode, r.body]).toEqual([200, 'Done'])
    r = await app.inject({ method: 'POST', url: '/api/reset' })
    expect([r.statusCode, (await app.inject({ url: '/api/rooms' })).json()]).toEqual([200, []])
  })

  it('gives rooms shares of a UFH manifold, with the firmware errors', async () => {
    const { app } = await server()
    const emitter = { name: 'UFH', mqttName: '', type: 100, output: 0, flowSensorNodeId: 0, flowSensorEndpointId: 0, returnSensorNodeId: 0, returnSensorEndpointId: 0 }
    await app.inject({ method: 'POST', url: '/api/radiators', ...json(emitter) })
    await app.inject({ method: 'POST', url: '/api/radiators', ...json({ ...emitter, name: 'Rad', type: 1, output: 1000 }) })
    const room = { name: 'Kitchen', targetTemperature: 2000, temperatureSensorNodeId: 0, temperatureSensorEndpointId: 0, radiatorIds: [] }
    const post = (b: object) => app.inject({ method: 'POST', url: '/api/rooms', ...json({ ...room, ...b }) })
    const refused = async (b: object, text: string) => expect([(await post(b)).statusCode, (await post(b)).body]).toEqual([400, text])

    await refused({ radiatorIds: [1] }, "A UFH manifold cannot be one of a room's radiators; give the room a share of it instead")
    await refused({ ufhShares: {} }, 'ufhShares must be an array')
    await refused({ ufhShares: [{ emitterId: 1 }] }, 'Each UFH share needs a numeric emitterId and pct')
    await refused({ ufhShares: [{ emitterId: 1, pct: 101 }] }, 'A UFH share must be 0 to 100')
    await refused({ ufhShares: [{ emitterId: 9, pct: 10 }] }, 'A UFH share names an emitter that is not a UFH manifold')
    await refused({ ufhShares: [{ emitterId: 2, pct: 10 }] }, 'A UFH share names an emitter that is not a UFH manifold')
    await refused({ ufhShares: [{ emitterId: 1, pct: 10 }, { emitterId: 1, pct: 10 }] }, 'A room has two shares of one UFH manifold')

    let r = await post({ ufhShares: [{ emitterId: 1, pct: 70 }, { emitterId: 1, pct: 0 }] })
    expect(r.json()).toEqual({ roomId: 1 })
    await refused({ name: 'Utility', ufhShares: [{ emitterId: 1, pct: 31 }] }, "The rooms' shares of a UFH manifold add up to more than 100%")
    // A room's own share is not counted against it.
    r = await app.inject({ method: 'PUT', url: '/api/rooms/1', ...json({ ...room, ufhShares: [{ emitterId: 1, pct: 100 }] }) })
    expect([r.statusCode, r.body]).toEqual([200, 'Updated'])
    expect((await app.inject({ url: '/api/rooms/1' })).json()).toMatchObject({ ufhShares: [{ emitterId: 1, name: 'UFH', pct: 100, input: null }], ufhInput: null })
    expect((await app.inject({ method: 'PUT', url: '/api/rooms/9', ...json(room) })).statusCode).toBe(404)

    r = await app.inject({ url: '/api/radiators/1' })
    expect(r.json()).toMatchObject({ kind: 'ufhManifold', roomId: null, shares: [{ roomId: 1, roomName: 'Kitchen', pct: 100, input: null }] })
    expect(r.json().ufh).toMatchObject({ loopCount: 0, maxPoints: 8, points: [], canCalibrate: false, predicted: [] })

    // Not heating, so no calibration.
    r = await app.inject({ method: 'PUT', url: '/api/radiators/1/loops', ...json({ loops: [2.5] }) })
    expect([r.statusCode, r.body]).toEqual([409, 'The heat pump is not space heating. Read the loops and save them during a heating run.'])
    r = await app.inject({ method: 'PUT', url: '/api/radiators/1/loops', ...json({ loops: [] }) })
    expect([r.statusCode, r.body]).toEqual([400, 'Give between 1 and 16 loops'])
    r = await app.inject({ method: 'PUT', url: '/api/radiators/2/loops', ...json({ loops: [2] }) })
    expect([r.statusCode, r.body]).toEqual([404, 'No such UFH manifold'])
    r = await app.inject({ method: 'DELETE', url: '/api/radiators/1/loops/0' })
    expect([r.statusCode, r.body]).toEqual([404, 'No such calibration point'])

    // No longer a manifold: the shares go.
    r = await app.inject({ method: 'PUT', url: '/api/radiators/1', ...json({ ...emitter, type: 1 }) })
    expect(r.statusCode).toBe(201)
    expect((await app.inject({ url: '/api/rooms/1' })).json().ufhShares).toEqual([])
    // And a radiator in a room cannot become one.
    await app.inject({ method: 'PUT', url: '/api/rooms/1', ...json({ ...room, radiatorIds: [2] }) })
    r = await app.inject({ method: 'PUT', url: '/api/radiators/2', ...json(emitter) })
    expect([r.statusCode, r.body]).toEqual([400, 'This radiator is in a room; take it out of the room before making it a UFH manifold'])
  })

  it('validates the home picks and the settings', async () => {
    const { app } = await server()
    let r = await app.inject({ method: 'PUT', url: '/api/home', ...json({ outdoorTemperatureSensorNodeId: 1 }) })
    expect([r.statusCode, r.body]).toEqual([400, 'Missing or invalid field'])
    const pairs = ['outdoorTemperatureSensor', 'flowTemperatureSensor', 'returnTemperatureSensor', 'flowRateSensor', 'electricalMeter', 'heatMeter']
    const home = Object.fromEntries(pairs.flatMap(p => [[`${p}NodeId`, 0], [`${p}EndpointId`, 0]]))
    r = await app.inject({ method: 'PUT', url: '/api/home', ...json({ ...home, loggingIntervalSeconds: 10 }) })
    expect([r.statusCode, r.body]).toEqual([201, 'ADDED'])
    expect((await app.inject({ url: '/api/home' })).json()).toMatchObject({ loggingIntervalSeconds: 10, outdoorTemperature: null })

    r = await app.inject({ method: 'PUT', url: '/api/mqtt/config', ...json({ url: 'http://nope' }) })
    expect(r.statusCode).toBe(400)
    r = await app.inject({ method: 'PUT', url: '/api/emoncms/config', ...json({ interval_s: 5 }) })
    expect(r.statusCode).toBe(400)
    r = await app.inject({ method: 'PUT', url: '/api/influxdb/config', ...json({ url: 'influx:8086' }) })
    expect([r.statusCode, r.body]).toEqual([400, 'The URL must start with http:// or https://, and the bucket must not be empty.'])
    r = await app.inject({ method: 'PUT', url: '/api/influxdb/config', ...json({ url: 'http://influx:8086', bucket: 'heat', token: 't' }) })
    expect(r.json()).toEqual({ enabled: false, url: 'http://influx:8086', org: '', bucket: 'heat', token_set: true })
    r = await app.inject({ method: 'POST', url: '/api/influxdb/backfill', ...json({}) })
    expect([r.statusCode, r.body]).toEqual([409, 'The InfluxDB export is not enabled'])
    expect((await app.inject({ url: '/api/influxdb/status' })).json()).toMatchObject({ exported_until: null, catching_up: false })
    const weatherBad = 'The latitude must be between -90 and 90 and the longitude between -180 and 180, and both are needed to switch weather on.'
    r = await app.inject({ method: 'PUT', url: '/api/weather/config', ...json({ enabled: true }) })
    expect([r.statusCode, r.body]).toEqual([400, weatherBad])
    r = await app.inject({ method: 'PUT', url: '/api/weather/config', ...json({ latitude: '51.5' }) })
    expect([r.statusCode, r.body]).toEqual([400, weatherBad])
    r = await app.inject({ method: 'PUT', url: '/api/weather/config', ...json({ latitude: 51.5, longitude: -0.12 }) })
    expect(r.json()).toEqual({ enabled: false, latitude: 51.5, longitude: -0.12 })
    r = await app.inject({ method: 'POST', url: '/api/weather/backfill' })
    expect([r.statusCode, r.body]).toEqual([409, 'Weather is not enabled'])
    expect((await app.inject({ url: '/api/weather' })).json()).toMatchObject({ enabled: false, time: null, location: { latitude: 51.5, longitude: -0.12 } })
    // With a location saved, a home day carries its sunrise and sunset for the charts.
    const june = sunTimes('2026-06-21', 51.5, -0.12)
    expect((await app.inject({ url: '/api/history?date=2026-06-21' })).json().sun).toEqual({
      sunrise: june.sunrise,
      sunset: june.sunset,
      daylight_s: june.daylightS,
      day_start: at('2026-06-21'),
      day_end: at('2026-06-22'),
    })
    expect((await app.inject({ url: '/api/history?date=2026-02-30' })).json()).toEqual({ error: 'bad or missing date' })
    r = await app.inject({ method: 'PUT', url: '/api/time/config', ...json({ zone: 'Mars/Olympus_Mons' }) })
    expect(r.statusCode).toBe(400)
    r = await app.inject({ method: 'PUT', url: '/api/time/config', ...json({ zone: 'Europe/Paris' }) })
    expect(r.json()).toMatchObject({ zone: 'Europe/Paris', active_zone: 'Europe/London' })

    r = await app.inject({ method: 'POST', url: '/api/rooms', headers: { 'content-type': 'application/json' }, payload: '{nope' })
    expect([r.statusCode, r.body]).toEqual([400, 'Invalid JSON'])
    r = await app.inject({ url: '/api/nope' })
    expect([r.statusCode, r.body]).toEqual([404, 'No such endpoint: /api/nope'])
  })

  it('reports history errors as JSON', async () => {
    const { app } = await server()
    expect((await app.inject({ url: '/api/history?date=2026-02-30' })).json()).toEqual({ error: 'bad or missing date' })
    expect((await app.inject({ url: '/api/history/room?date=2026-01-15' })).json()).toEqual({ error: 'bad or missing id' })
    expect((await app.inject({ url: '/api/history/subscriptions?date=x' })).json()).toEqual({ error: 'bad date' })
    const r = await app.inject({ url: '/api/history/nope' })
    expect([r.statusCode, r.json()]).toEqual([404, { error: 'unknown history resource' }])
    expect((await app.inject({ url: '/api/history/dates' })).json()).toEqual({ storage: 'ok', dates: [] })
    expect((await app.inject({ url: '/api/history/weather/dates' })).json()).toEqual({ storage: 'ok', dates: [] })
    expect((await app.inject({ url: '/api/history/weather?date=2026-01-15' })).json()).toEqual({ storage: 'ok', points: [], reason: 'no data for that day' })
  })
})

describe('MCP', () => {
  const rpc = (method: string, params?: unknown, id: number | string = 1) => json({ jsonrpc: '2.0', id, method, params })
  const toolText = (r: { json(): any }) => JSON.parse(r.json().result.content[0].text)

  /** An hour of heating from 06:00 on 2026-01-15, at 5 s. */
  async function seeded() {
    const s = await server()
    const base = at('2026-01-15')
    const rows = Array.from({ length: 17280 }, (_, i) => {
      const row: (number | null)[] = new Array(fieldCount(KIND_HOME)).fill(null)
      const on = i >= 6 * 720 && i < 7 * 720
      row[H.heatPowerW] = on ? 3500 : 0
      row[H.elecPowerW] = on ? 700 : 20
      row[H.outdoorTempC100] = 400
      row[H.heatingRunning] = on ? 1 : 0
      row[H.dhwRunning] = 0
      return row
    })
    await s.monitor.storage.history.putDay(0, '2026-01-15', { kind: KIND_HOME, interval: 5, baseTs: base, rows })
    return s
  }

  it('initializes, lists tools with the local zone and refuses GET', async () => {
    const { app } = await server()
    let r = await app.inject({ method: 'POST', url: '/mcp', ...rpc('initialize', { protocolVersion: '2025-03-26' }) })
    expect(r.json().result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'heating-monitor' } })
    r = await app.inject({ method: 'POST', url: '/mcp', ...rpc('tools/list') })
    const tools = r.json().result.tools
    expect(tools.map((t: { name: string }) => t.name)).toEqual(['list_series', 'get_series', 'summarise_cycles', 'compare_periods', 'list_rooms'])
    expect(JSON.stringify(tools)).not.toContain('{{LOCAL_ZONE}}')
    expect(tools[1].inputSchema.properties.timezone.enum).toEqual(['Europe/London', 'UTC'])

    r = await app.inject({ method: 'POST', url: '/mcp', ...json({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    expect(r.statusCode).toBe(202)
    r = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: '{nope' })
    expect([r.statusCode, r.json().error.code]).toEqual([400, -32700])
    r = await app.inject({ method: 'POST', url: '/mcp', ...rpc('nope') })
    expect(r.json().error.code).toBe(-32601)
    r = await app.inject({ url: '/mcp' })
    expect([r.statusCode, r.headers.allow]).toEqual([405, 'POST'])
  })

  it('summarises cycles and returns series from recorded history', async () => {
    freezeAt('2026-01-16')
    const { app } = await seeded()
    let r = await app.inject({
      method: 'POST',
      url: '/mcp',
      ...rpc('tools/call', { name: 'summarise_cycles', arguments: { start: '2026-01-15', end: '2026-01-16' } }),
    })
    const cycles = toolText(r)
    expect(cycles.summary).toMatchObject({ runs: 1, heating_runs: 1, cop_heating: 5, mean_outdoor_c: 4, data_coverage_pct: 100 })
    expect(cycles.runs[0]).toMatchObject({ start: '2026-01-15T06:00:00+00:00', end: '2026-01-15T07:00:00+00:00', mode: 'heating', duration_min: 60 })

    r = await app.inject({
      method: 'POST',
      url: '/mcp',
      ...rpc('tools/call', { name: 'get_series', arguments: { series: ['electrical_input_w'], start: '2026-01-15T06:00', end: '2026-01-15T08:00', interval_seconds: 3600 } }),
    })
    // Fixed decimals as the firmware printed them.
    expect(r.json().result.content[0].text).toContain('"electrical_input_w":[700.0,20.0]')

    r = await app.inject({ method: 'POST', url: '/mcp', ...rpc('tools/call', { name: 'list_series' }) })
    expect(toolText(r)).toMatchObject({ native_interval_seconds: 5, earliest: '2026-01-15T00:00:00+00:00', latest: '2026-01-16T00:00:00+00:00' })
  })

  it('works out derived series from the recorded samples, and lists them per room and radiator', async () => {
    freezeAt('2026-01-16')
    const s = await seeded()
    const { app, monitor } = s
    const none = { nodeId: 0, endpointId: 0 }
    const rad = await monitor.radiators.add({ name: 'Bay', mqttName: '', type: 1, output: 1000, flowSensor: none, returnSensor: none })
    const room = await monitor.rooms.add({
      name: 'Living room',
      mqttName: '',
      targetTemperature: 2100,
      heatLossPerDegree: 150,
      temperatureSensor: { nodeId: 7, endpointId: 1 },
      radiatorIds: [rad.radiatorId],
    })
    const base = at('2026-01-15')
    const day = await monitor.storage.history.readDay(KIND_HOME, 0, '2026-01-15')
    for (const row of day!.rows) {
      row[H.heatPumpPowerW] = row[H.heatingRunning] === 1 ? 650 : 0
      row[H.priceE4] = 2500
    }
    await monitor.storage.history.putDay(0, '2026-01-15', day!)
    const flat = (row: (number | null)[]) => ({ interval: 5, baseTs: base, rows: Array.from({ length: 17280 }, () => [...row]) })
    await monitor.storage.history.putDay(room.roomId, '2026-01-15', { kind: KIND_ROOM, ...flat([2000, null, 2100, null, null]) })
    await monitor.storage.history.putDay(rad.radiatorId, '2026-01-15', { kind: KIND_RADIATOR, ...flat([4000, 3500, null, null, null]) })

    const series = [
      `radiator_${rad.radiatorId}_output_w`,
      `radiator_${rad.radiatorId}_delta_t_c`,
      `radiator_${rad.radiatorId}_room_delta_t_c`,
      `room_${room.roomId}_heat_input_w`,
      `room_${room.roomId}_measured_w_per_c`,
      'emitter_output_w',
      'electricity_cost_per_h',
      'heat_pump_power_w',
    ]
    const r = await app.inject({
      method: 'POST',
      url: '/mcp',
      ...rpc('tools/call', { name: 'get_series', arguments: { series, start: '2026-01-15T06:00', end: '2026-01-15T08:00', interval_seconds: 3600 } }),
    })
    // Heating 06:00-07:00 only: MWT 37.5 in a 20 degC room gives 255 W from 1000 W at dT 50; 255 W over 16 K is 15 W/K.
    expect(toolText(r).series).toEqual({
      [series[0]]: [255, 0],
      [series[1]]: [5, 5],
      [series[2]]: [17.5, 17.5],
      [series[3]]: [255, 0],
      [series[4]]: [15, null],
      emitter_output_w: [255, 0],
      electricity_cost_per_h: [0.175, 0.005],
      heat_pump_power_w: [650, 0],
    })
    expect(r.json().result.content[0].text).toContain(`"${series[0]}":[255.0,0.0]`)

    const rooms = toolText(await app.inject({ method: 'POST', url: '/mcp', ...rpc('tools/call', { name: 'list_rooms' }) }))
    expect(rooms.rooms[0].series).toContain(`room_${room.roomId}_heat_input_w`)
    expect(rooms.rooms[0].series).not.toContain(`room_${room.roomId}_ufh_input_w`)
    expect(rooms.rooms[0].radiators[0].series).toContain(`radiator_${rad.radiatorId}_output_w`)
    const list = toolText(await app.inject({ method: 'POST', url: '/mcp', ...rpc('tools/call', { name: 'list_series' }) }))
    expect(list.series.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining(['heating_setpoint_c', 'electricity_price', 'emitter_output_w', 'system_delta_t_c']))
  })

  it('reports argument problems as tool errors the model can act on', async () => {
    const { app } = await server()
    const call = (name: string, args: unknown) => app.inject({ method: 'POST', url: '/mcp', ...rpc('tools/call', { name, arguments: args }) })
    let r = await call('get_series', { series: ['nope'], start: '2026-01-15', end: '2026-01-16' })
    expect(r.json().result.isError).toBe(true)
    expect(r.json().result.content[0].text).toMatch(/^Unknown series "nope"/)
    r = await call('summarise_cycles', { start: '2026-01-01', end: '2026-03-01' })
    expect(r.json().result.content[0].text).toMatch(/longer than 31 days/)
    r = await call('summarise_cycles', { start: '2026-01-01', end: '2026-01-02', timezone: 'America/New_York' })
    expect(r.json().result.content[0].text).toMatch(/only knows the timezones Europe\/London and UTC/)
    r = await call('compare_periods', { period_a: { start: '2026-01-01', end: '2026-01-02' }, period_b: { start: 'x', end: 'y' } })
    expect(r.json().result.content[0].text).toMatch(/^period_b: /)
    r = await call('nope', {})
    expect(r.json().error).toEqual({ code: -32602, message: 'Unknown tool' })
  })
})

describe('floorplan (3D house page)', () => {
  it('stores a heatlossdb home and its room map', async () => {
    const { app } = await server()
    let r = await app.inject({ url: '/api/floorplan' })
    expect([r.statusCode, r.body]).toEqual([404, 'No floorplan'])
    expect((await app.inject({ url: '/api/floorplan/map' })).json()).toEqual({ rooms: {}, radiators: {} })

    r = await app.inject({ method: 'PUT', url: '/api/floorplan', ...json({ rooms: [] }) })
    expect([r.statusCode, r.body]).toEqual([400, 'Not a heatlossdb home or RoomPlan scan'])

    // Bigger than the server's usual 1 MB body limit.
    const home = { walls: [], doors: [], windows: [], openings: [], pad: 'x'.repeat(2 * 1024 * 1024), edits: { rooms: {} } }
    r = await app.inject({ method: 'PUT', url: '/api/floorplan', ...json(home) })
    expect([r.statusCode, r.body]).toEqual([200, 'Saved'])
    expect((await app.inject({ url: '/api/floorplan' })).json()).toEqual(home)

    const map = { rooms: { 'scanroom-0': 1 }, radiators: { '2': { scanRoomId: 'scanroom-0', x: 1, z: 2, rotY: 0 } } }
    r = await app.inject({ method: 'PUT', url: '/api/floorplan/map', ...json({ rooms: {} }) })
    expect(r.statusCode).toBe(400)
    r = await app.inject({ method: 'PUT', url: '/api/floorplan/map', ...json(map) })
    expect([r.statusCode, r.body]).toEqual([200, 'Saved'])
    expect((await app.inject({ url: '/api/floorplan/map' })).json()).toEqual(map)

    r = await app.inject({ method: 'DELETE', url: '/api/floorplan' })
    expect(r.statusCode).toBe(200)
    expect((await app.inject({ url: '/api/floorplan' })).statusCode).toBe(404)
    expect((await app.inject({ url: '/api/floorplan/map' })).json()).toEqual({ rooms: {}, radiators: {} })
  })
})
