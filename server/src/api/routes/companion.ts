// /api/companion/* (companion_api.cpp): the contract of the generic Matter
// Controller Companion iOS app. Not our API -- its paths, bodies and status
// codes come from that app; do not reshape them to suit this server.
//
// The node array is deliberately smaller than /api/nodes: only what the app
// uses. A field goes here because the app has a use for it.

import os from 'node:os'
import type { FastifyInstance } from 'fastify'
import type { Monitor } from '../../monitor.js'
import { body, parseNodeId } from '../params.js'
import { sendText } from '../http.js'
import { commissionAndReply, unpairNode } from './nodes.js'

/** The first non-internal IPv4 address, for the app to show and reach. */
function lanAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address
  }
  return null
}

/** An unset name reaches the app as null, never "", so it falls back to the product name. */
const opt = (s: string | null | undefined) => (s ? s : null)

export function registerCompanionRoutes(app: FastifyInstance, monitor: Monitor): void {
  app.get('/api/companion/info', async () => {
    const ip = lanAddress()
    const port = monitor.config.httpPort
    return { name: monitor.config.name, ip, url: ip ? `http://${ip}${port === 80 ? '' : `:${port}`}` : null }
  })

  app.get('/api/companion/nodes', async () =>
    monitor.nodes.nodes.map(n => ({
      nodeId: n.nodeId,
      vendorName: opt(n.vendorName),
      productName: opt(n.productName),
      nodeName: opt(n.name),
      hasSubscription: monitor.nodes.live(n.nodeId).hasSubscription,
      endpoints: n.endpoints.map(e => ({ endpointId: e.endpointId, endpointName: opt(e.name), deviceTypes: e.deviceTypes })),
    })),
  )

  app.post('/api/companion/nodes', async (req, reply) => commissionAndReply(monitor, body(req).setupCode, reply))

  app.put<{ Params: { nodeId: string; action: string } }>('/api/companion/nodes/:nodeId/:action', async (req, reply) => {
    if (req.params.action !== 'update') return sendText(reply, 404, 'Unknown action')
    const name = body(req).name
    if (typeof name !== 'string') return sendText(reply, 400, 'name is required')
    const id = parseNodeId(req.params.nodeId)
    if (id === undefined || !(await monitor.nodes.rename(id, name))) return sendText(reply, 404, 'No such node')
    return sendText(reply, 200, 'Done')
  })

  app.delete<{ Params: { nodeId: string } }>('/api/companion/nodes/:nodeId', async (req, reply) => {
    const id = parseNodeId(req.params.nodeId)
    if (id === undefined || !(await unpairNode(monitor, id))) return sendText(reply, 500, 'Could not remove the device')
    monitor.heating.broadcastHomeState()
    return reply.code(202).send()
  })
}
