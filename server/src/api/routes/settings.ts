// Settings and status: /api/mqtt/config, /api/emoncms/*, /api/influxdb/* and
// /api/weather* (no firmware counterpart), /api/time/config
// (app_main.cpp) and /api/status (storage/status_api.c).

import os from 'node:os'
import type { FastifyInstance } from 'fastify'
import type { Monitor } from '../../monitor.js'
import { VERSION } from '../../monitor.js'
import { body } from '../params.js'
import { sendText } from '../http.js'

/** copy_json_string: absent is "keep"; present must be a string. */
function strings(b: Record<string, unknown>, keys: string[]): Record<string, string | undefined> | null {
  const out: Record<string, string | undefined> = {}
  for (const k of keys) {
    const v = b[k]
    if (v === undefined) continue
    if (typeof v !== 'string') return null
    out[k] = v
  }
  return out
}

export function registerSettingsRoutes(app: FastifyInstance, monitor: Monitor): void {
  const { mqtt, emoncms, time } = monitor

  // ---- MQTT ------------------------------------------------------------------------
  const mqttJson = () => ({
    url: mqtt.settings.url,
    username: mqtt.settings.username,
    password_set: mqtt.settings.password !== '',
    connected: mqtt.connected,
  })
  app.get('/api/mqtt/config', async () => mqttJson())
  app.put('/api/mqtt/config', async (req, reply) => {
    const s = strings(body(req), ['url', 'username', 'password'])
    const bad = 'The URL must be empty or start with mqtt://, and must not contain a username or password.'
    if (!s) return sendText(reply, 400, bad)
    const ok = await mqtt.save({
      url: s.url ?? mqtt.settings.url,
      username: s.username ?? mqtt.settings.username,
      // Blank keeps the stored password.
      password: s.password ?? '',
    })
    if (!ok) return sendText(reply, 400, bad)
    await mqtt.restart()
    return mqttJson()
  })

  // ---- emoncms ---------------------------------------------------------------------
  app.get('/api/emoncms/config', async () => emoncms.configJson())
  app.put('/api/emoncms/config', async (req, reply) => {
    const b = body(req)
    const bad = 'The URL must start with http:// or https://, the node must not be empty and the interval must be between 10 and 3600 seconds.'
    const s = strings(b, ['base_url', 'api_key', 'node'])
    if (!s) return sendText(reply, 400, bad)
    const ok = await emoncms.update({
      ...s,
      enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
      interval_s: typeof b.interval_s === 'number' ? Math.trunc(b.interval_s) : undefined,
    })
    if (!ok) return sendText(reply, 400, bad)
    return emoncms.configJson()
  })
  app.get('/api/emoncms/status', async () => emoncms.statusJson())
  app.post('/api/emoncms/test', async (_req, reply) => {
    const t = await emoncms.test()
    // Nothing was sent, and `response` says why.
    if (!t.sent) reply.code(409)
    return t.result
  })

  // ---- MyHeatPump ------------------------------------------------------------------
  // Fields left out keep their saved values. An empty api_key keeps the stored
  // key, and "clear_key": true removes it.
  app.get('/api/myheatpump/config', async () => monitor.myheatpump.configJson())
  app.put('/api/myheatpump/config', async (req, reply) => {
    const b = body(req)
    const bad = 'The URL must be empty or start with http:// or https://, and the interval must be between 10 and 3600 seconds.'
    const s = strings(b, ['base_url', 'api_key'])
    if (!s) return sendText(reply, 400, bad)
    let interval: number | undefined
    if (typeof b.interval_s === 'number') interval = b.interval_s >= 0 && b.interval_s <= 65535 ? Math.trunc(b.interval_s) : 0
    const ok = await monitor.myheatpump.update(
      {
        base_url: s.base_url,
        api_key: s.api_key,
        enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
        interval_s: interval,
      },
      b.clear_key === true,
    )
    if (!ok) return sendText(reply, 400, bad)
    return monitor.myheatpump.configJson()
  })
  app.get('/api/myheatpump/status', async () => monitor.myheatpump.statusJson())

  // ---- InfluxDB (no firmware counterpart) ------------------------------------------
  // Fields left out keep their saved values. An empty token keeps the stored
  // one, and "clear_token": true removes it.
  const influx = monitor.influxdb
  app.get('/api/influxdb/config', async () => influx.configJson())
  app.put('/api/influxdb/config', async (req, reply) => {
    const b = body(req)
    const bad = 'The URL must start with http:// or https://, and the bucket must not be empty.'
    const s = strings(b, ['url', 'org', 'bucket', 'token'])
    if (!s) return sendText(reply, 400, bad)
    const ok = await influx.update(
      { ...s, enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined },
      b.clear_token === true,
    )
    if (!ok) return sendText(reply, 400, bad)
    return influx.configJson()
  })
  app.get('/api/influxdb/status', async () => influx.statusJson())
  app.post('/api/influxdb/test', async (_req, reply) => {
    const t = await influx.test()
    // Nothing was sent, and `response` says why.
    if (!t.sent) reply.code(409)
    return t.result
  })
  // {"from": "YYYY-MM-DD"} writes the history again from that day; without it, from the first day recorded.
  app.post('/api/influxdb/backfill', async (req, reply) => {
    const from = body(req).from
    if (from !== undefined && typeof from !== 'string') return sendText(reply, 400, 'The date must be YYYY-MM-DD')
    const r = await influx.backfill(from)
    if (!r.ok) return sendText(reply, r.reason.startsWith('The date') ? 400 : 409, r.reason)
    return { from: r.from, ...influx.statusJson() }
  })

  // ---- weather (Open-Meteo; no firmware counterpart) -------------------------------
  // Fields left out keep their saved values; null clears the location.
  const weather = monitor.weather
  app.get('/api/weather', async () => weather.currentJson())
  app.get('/api/weather/config', async () => weather.configJson())
  app.put('/api/weather/config', async (req, reply) => {
    const b = body(req)
    const bad = 'The latitude must be between -90 and 90 and the longitude between -180 and 180, and both are needed to switch weather on.'
    const coord = (v: unknown): number | null | undefined | false =>
      v === undefined ? undefined : v === null ? null : typeof v === 'number' ? v : false
    const latitude = coord(b.latitude)
    const longitude = coord(b.longitude)
    if (latitude === false || longitude === false || (b.enabled !== undefined && typeof b.enabled !== 'boolean')) {
      return sendText(reply, 400, bad)
    }
    const ok = await weather.update({ latitude, longitude, enabled: b.enabled as boolean | undefined })
    if (!ok) return sendText(reply, 400, bad)
    return weather.configJson()
  })
  app.get('/api/weather/status', async () => weather.statusJson())
  // Fills every day with home history and no weather; runs in the background.
  app.post('/api/weather/backfill', async (_req, reply) => {
    if (!weather.location || !(weather.configJson().enabled as boolean)) return sendText(reply, 409, 'Weather is not enabled')
    void weather.backfill()
    return weather.statusJson()
  })

  // ---- time ------------------------------------------------------------------------
  app.get('/api/time/config', async () => time.json())
  app.put('/api/time/config', async (req, reply) => {
    const s = strings(body(req), ['zone', 'ntp_server'])
    if (!s || !(await time.update({ zone: s.zone, ntp_server: s.ntp_server }))) {
      return sendText(reply, 400, 'The time zone must be one of those listed, and the NTP server a host name or IP address with no spaces.')
    }
    return time.json()
  })

  // ---- status ----------------------------------------------------------------------
  // The SD card section reports the data directory's filesystem; the device
  // section maps the ESP32's figures onto the Node process: heap is the V8
  // heap, "PSRAM" is the host's memory.
  app.get('/api/status', async () => {
    const { totalBytes, freeBytes } = await monitor.storage.stats()
    const mem = process.memoryUsage()
    const heapFree = Math.max(0, mem.heapTotal - mem.heapUsed)
    return {
      sd: { state: 'mounted', capacityBytes: totalBytes, totalBytes, freeBytes },
      device: {
        firmware: VERSION,
        idf: `Node.js ${process.version}`,
        uptimeSeconds: Math.floor((Date.now() - monitor.startedAt) / 1000),
        freeHeap: heapFree,
        minFreeHeap: heapFree,
        psramFree: os.freemem(),
        psramTotal: os.totalmem(),
        resetReason: 'Power on',
      },
    }
  })
}
