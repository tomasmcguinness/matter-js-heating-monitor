// /ws: the firmware's WebSocket (ws_get_handler in app_main.cpp). The server
// pushes JSON messages tagged with a `channel`:
//   home     -- the GET /api/home snapshot, debounced 250 ms after a report burst
//   radiator -- {radiatorId, flowTemp?, returnTemp?, currentOutput}
//   room     -- {roomId, temperature}
// Client messages are ignored, as on the firmware.

import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import type { Monitor } from '../monitor.js'

export function registerWebSocket(app: FastifyInstance, monitor: Monitor): void {
  const clients = new Set<WebSocket>()

  monitor.broadcast = (msg: unknown) => {
    if (clients.size === 0) return
    const text = JSON.stringify(msg)
    for (const c of clients) if (c.readyState === c.OPEN) c.send(text)
  }

  app.get('/ws', { websocket: true }, socket => {
    clients.add(socket)
    socket.on('close', () => clients.delete(socket))
    socket.on('error', () => clients.delete(socket))
  })

  app.addHook('onClose', async () => {
    for (const c of clients) c.close()
    clients.clear()
  })
}
