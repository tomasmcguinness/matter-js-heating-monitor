// HTTP server: the REST API (same routes, status codes and JSON shapes as the
// firmware's handlers in app_main.cpp and its *_api files), the WebSocket, the
// MCP endpoint and the built React UI with SPA fallback.

import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify'
import fastifyStatic from '@fastify/static'
import fastifyWebsocket from '@fastify/websocket'
import { existsSync } from 'node:fs'
import type { Monitor } from '../monitor.js'
import { registerNodeRoutes } from './routes/nodes.js'
import { registerRoomRoutes } from './routes/rooms.js'
import { registerHomeRoutes } from './routes/home.js'
import { registerHistoryRoutes } from './routes/history.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerCompanionRoutes } from './routes/companion.js'
import { registerFloorplanRoutes } from './routes/floorplan.js'
import { registerWebSocket } from './ws.js'
import { registerMcp } from './mcp.js'
import { log } from '../util/log.js'

/** Plain-text response, like httpd_resp_send with a status. */
export function sendError(reply: FastifyReply, status: number, message: string): FastifyReply {
  return reply.code(status).type('text/plain').send(message)
}

export const sendText = sendError

export async function buildServer(monitor: Monitor, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 })

  // Accept empty JSON bodies and report bad JSON as 400 "Invalid JSON", as cJSON_Parse failing did.
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString()
    if (!text.trim()) return done(null, undefined)
    try {
      done(null, JSON.parse(text))
    } catch {
      const err = new Error('Invalid JSON') as Error & { statusCode: number }
      err.statusCode = 400
      done(err, undefined)
    }
  })

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500
    if (status >= 500) log.error('http', err.message, err.stack)
    return sendError(reply, status, err.message || 'Internal error')
  })

  await app.register(fastifyWebsocket)
  registerWebSocket(app, monitor)
  registerNodeRoutes(app, monitor)
  registerRoomRoutes(app, monitor)
  registerHomeRoutes(app, monitor)
  registerHistoryRoutes(app, monitor)
  registerSettingsRoutes(app, monitor)
  registerCompanionRoutes(app, monitor)
  registerFloorplanRoutes(app, monitor)
  registerMcp(app, monitor)

  const notFound = (url: string, reply: FastifyReply) => sendError(reply, 404, `No such endpoint: ${url}`)
  const uiDir = monitor.config.uiDir
  if (existsSync(uiDir)) {
    await app.register(fastifyStatic, { root: uiDir, wildcard: false, maxAge: 604800 * 1000 })
    // SPA fallback: unknown GETs outside the API serve index.html.
    app.setNotFoundHandler((req, reply) => {
      const url = req.url.split('?')[0]
      if (req.method === 'GET' && !url.startsWith('/api/') && url !== '/mcp') return reply.sendFile('index.html')
      return notFound(url, reply)
    })
  } else {
    log.warn('http', `UI not built (${uiDir} missing) -- run "npm run build -w ui"; serving the API only`)
    app.setNotFoundHandler((req, reply) => notFound(req.url.split('?')[0], reply))
  }
  return app
}
