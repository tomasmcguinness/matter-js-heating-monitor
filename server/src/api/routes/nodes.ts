// /api/nodes (nodes_*_handler and node_*_handler in app_main.cpp) and
// DELETE /api/icd_counter/:nodeId.

import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Monitor } from '../../monitor.js'
import { CommissionError } from '../../matter/controller.js'
import { body, parseNodeId } from '../params.js'
import { sendText } from '../http.js'
import { log } from '../../util/log.js'

/** POST /api/nodes and the companion equivalent share this (send_commission_outcome). */
export async function commissionAndReply(monitor: Monitor, setupCode: unknown, reply: FastifyReply): Promise<FastifyReply> {
  if (typeof setupCode !== 'string') return sendText(reply, 400, 'setupCode is required')
  if (!monitor.matter.started) return sendText(reply, 500, 'Commissioning is unavailable')
  try {
    const nodeId = await monitor.matter.commission(setupCode)
    monitor.heating.broadcastHomeState()
    return reply.code(201).send({ nodeId })
  } catch (e) {
    if (e instanceof CommissionError) {
      if (e.kind === 'busy') return sendText(reply, 409, 'A commissioning request is already in progress')
      if (e.kind === 'timeout') return sendText(reply, 504, "The device didn't finish commissioning in time")
      return sendText(reply, 502, e.kind === 'invalid_code' ? `Commissioning failed: ${e.message}` : e.message)
    }
    return sendText(reply, 502, `Commissioning failed: ${(e as Error).message}`)
  }
}

/** unpair_node(): RemoveFabric on the device, then forget it everywhere. */
export async function unpairNode(monitor: Monitor, nodeId: number): Promise<boolean> {
  if (!monitor.nodes.find(nodeId) && !monitor.matter.peer(nodeId)) return false
  try {
    await monitor.matter.remove(nodeId)
  } catch (e) {
    log.warn('nodes', `Removing node ${nodeId} failed: ${(e as Error).message}`)
    return false
  }
  // Drop what it supplied, as a lost subscription does, before forgetting it.
  monitor.heating.onSubscription(nodeId, false)
  monitor.heating.forgetNode(nodeId)
  await monitor.nodes.remove(nodeId)
  return true
}

export function registerNodeRoutes(app: FastifyInstance, monitor: Monitor): void {
  const { nodes } = monitor

  app.post('/api/nodes', async (req, reply) => commissionAndReply(monitor, body(req).setupCode, reply))

  app.get('/api/nodes', async (_req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*')
    return nodes.nodes.map(n => {
      const live = nodes.live(n.nodeId)
      return {
        nodeId: n.nodeId,
        isIcd: n.isIcd,
        vendorName: n.vendorName,
        productName: n.productName,
        nodeName: n.name,
        powerSource: n.powerSource,
        batteryPercent: live.batteryPercent,
        batteryVoltage: live.batteryVoltage,
        extAddress: n.extAddress,
        hasSubscription: live.hasSubscription,
        lastSeen: live.lastSeen || null,
        endpoints: n.endpoints.map(e => {
          const le = live.endpoints.get(e.endpointId)
          return {
            endpointId: e.endpointId,
            endpointName: e.name,
            powerSource: e.powerSource,
            batteryPercent: le?.batteryPercent ?? null,
            batteryVoltage: le?.batteryVoltage ?? null,
            measuredValue: le?.measuredValue ?? null,
            deviceTypes: e.deviceTypes,
          }
        }),
      }
    })
  })

  app.get<{ Params: { nodeId: string } }>('/api/nodes/:nodeId', async (req, reply) => {
    const id = parseNodeId(req.params.nodeId)
    const n = id === undefined ? undefined : nodes.find(id)
    if (!n) return sendText(reply, 404, 'No such node')
    return { nodeId: n.nodeId, name: n.name, label: n.label }
  })

  app.delete<{ Params: { nodeId: string } }>('/api/nodes/:nodeId', async (req, reply) => {
    const id = parseNodeId(req.params.nodeId)
    if (id === undefined || !(await unpairNode(monitor, id))) return sendText(reply, 500, 'Could not remove the device')
    monitor.heating.broadcastHomeState()
    return reply.code(202).send()
  })

  app.put<{ Params: { nodeId: string; action: string } }>('/api/nodes/:nodeId/:action', async (req, reply) => {
    const id = parseNodeId(req.params.nodeId)
    if (id === undefined || !nodes.find(id)) return sendText(reply, 404, 'Failed')
    const done = (ok: boolean) => (ok ? sendText(reply, 200, 'Done') : sendText(reply, 500, 'Failed'))
    const attempt = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return done(true)
      } catch (e) {
        log.warn('nodes', `${req.params.action} on node ${id} failed: ${(e as Error).message}`)
        return done(false)
      }
    }
    switch (req.params.action) {
      case 'identify':
        return attempt(() => monitor.matter.identify(id))
      case 'interview':
        return attempt(() => monitor.matter.interview(id))
      case 'update': {
        const name = body(req).name
        if (typeof name !== 'string') return sendText(reply, 400, 'name is required')
        return done(await nodes.rename(id, name))
      }
      case 'subscribe':
        return attempt(() => monitor.matter.subscribe(id))
      case 'commissioning-window':
        try {
          return await monitor.matter.openCommissioningWindow(id)
        } catch (e) {
          if (e instanceof CommissionError) {
            if (e.kind === 'busy') return sendText(reply, 409, e.message)
            if (e.kind === 'timeout') return sendText(reply, 504, e.message)
            return sendText(reply, 502, e.message)
          }
          return sendText(reply, 500, `Failed to open commissioning window: ${(e as Error).message}`)
        }
      default:
        // The firmware answered an unknown action with 200 "Done".
        return done(true)
    }
  })

  // The firmware reset a node's ICD check-in counter; matter.js keeps its own
  // ICD state, so there is nothing to reset. Kept for API parity.
  app.delete('/api/icd_counter/:nodeId', async (_req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*')
    return sendText(reply, 201, 'Deleted')
  })
}
