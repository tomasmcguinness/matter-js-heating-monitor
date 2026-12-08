// /api/history/* (storage/history_api.c and the subscription log's handler in
// storage/subscription_log.cpp). Errors here are JSON, as they were there.

import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Monitor } from '../../monitor.js'
import { KIND_HOME, KIND_RADIATOR, KIND_ROOM, KIND_WEATHER, type SeriesKind } from '../../storage/index.js'
import { dayJson, requestedPoints } from '../../domain/history.js'
import { addDays, clockIsSet, dayStart, isValidDate, today } from '../../util/time.js'
import { sunTimes } from '../../domain/sun.js'
import { q, type Query } from '../params.js'

/** ?date= (must be YYYY-MM-DD) or today; undefined when neither is possible. */
function requestedDate(query: Query): string | undefined {
  if (query.date !== undefined) return isValidDate(query.date) ? query.date : undefined
  return clockIsSet() ? today() : undefined
}

/** ?id= for rooms and radiators: 0..255 on the firmware; any non-negative integer here. */
function requestedId(query: Query): number | undefined {
  const s = query.id
  if (s === undefined || !/^\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : undefined
}

const badDate = (reply: FastifyReply) => reply.code(400).send({ error: 'bad or missing date' })
const badId = (reply: FastifyReply) => reply.code(400).send({ error: 'bad or missing id' })

export function registerHistoryRoutes(app: FastifyInstance, monitor: Monitor): void {
  const store = monitor.storage.history

  const series = async (kind: SeriesKind, id: number, query: Query, reply: FastifyReply) => {
    const date = requestedDate(query)
    if (!date) return badDate(reply)
    return dayJson(await store.readDay(kind, id, date), requestedPoints(query.points))
  }
  const dates = async (kind: SeriesKind, id: number) => ({ storage: 'ok', dates: await store.listDates(kind, id) })

  // The home day also carries the day's sunrise and sunset when a weather location is saved (no
  // firmware counterpart), so the charts can draw daylight under the mode strip.
  app.get('/api/history', async (req, reply) => {
    const body = await series(KIND_HOME, 0, q(req), reply)
    const loc = monitor.weather.location
    const date = requestedDate(q(req))
    if (!loc || !date || reply.sent) return body
    const t = sunTimes(date, loc.latitude, loc.longitude)
    return {
      ...body,
      sun: { sunrise: t.sunrise, sunset: t.sunset, daylight_s: t.daylightS, day_start: dayStart(date), day_end: dayStart(addDays(date, 1)) },
    }
  })
  app.get('/api/history/dates', async () => dates(KIND_HOME, 0))

  for (const [path, kind] of [
    ['room', KIND_ROOM],
    ['radiator', KIND_RADIATOR],
  ] as const) {
    app.get(`/api/history/${path}`, async (req, reply) => {
      const id = requestedId(q(req))
      if (id === undefined) return badId(reply)
      return series(kind, id, q(req), reply)
    })
    app.get(`/api/history/${path}/dates`, async (req, reply) => {
      const id = requestedId(q(req))
      if (id === undefined) return badId(reply)
      return dates(kind, id)
    })
  }

  // The Open-Meteo weather series (no firmware counterpart).
  app.get('/api/history/weather', async (req, reply) => series(KIND_WEATHER, 0, q(req), reply))
  app.get('/api/history/weather/dates', async () => dates(KIND_WEATHER, 0))

  app.get('/api/history/totals', async () => monitor.totals.json())

  app.get('/api/history/comfort', async req => monitor.comfort.json(q(req).days))

  app.get('/api/history/balance', async (req, reply) => {
    const body = await monitor.balance.json(q(req).date)
    return body ?? reply.code(400).send({ error: 'bad date' })
  })

  app.get('/api/history/subscriptions', async (req, reply) => {
    const raw = q(req).date
    if (raw !== undefined && !isValidDate(raw)) return reply.code(400).send({ error: 'bad date' })
    const date = raw ?? (clockIsSet() ? today() : undefined)
    if (!date) return { storage: 'ok', events: [], lastAlive: null }
    return monitor.sublog.day(date)
  })

  app.get('/api/history/*', async (_req, reply) => reply.code(404).send({ error: 'unknown history resource' }))
}
