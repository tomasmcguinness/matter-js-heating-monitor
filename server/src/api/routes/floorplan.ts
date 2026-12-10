// The 3D house page's data (no firmware counterpart): a home exported from heatlossdb ("Download
// home": the RoomPlan scan with its edits), and the map linking its scanned rooms to this
// monitor's rooms, with mock places for radiators until heatlossdb records them. Both are kept
// as opaque JSON: the UI parses the scan, and the server only checks the outer shape.
//
// The firmware has neither route. The UI falls back to keeping both in the browser on a 404.

import type { FastifyInstance } from 'fastify'
import type { Monitor } from '../../monitor.js'
import { body } from '../params.js'
import { sendText } from '../http.js'

/** A scan with its edits runs to a few MB; the server's default limit is 1 MB. */
const FLOORPLAN_BODY_LIMIT = 32 * 1024 * 1024

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function registerFloorplanRoutes(app: FastifyInstance, monitor: Monitor): void {
  const cs = monitor.storage.config

  app.get('/api/floorplan', async (_req, reply) => {
    const plan = await cs.getSettings<unknown>('floorplan')
    return plan ?? sendText(reply, 404, 'No floorplan')
  })

  app.put('/api/floorplan', { bodyLimit: FLOORPLAN_BODY_LIMIT }, async (req, reply) => {
    const b = body(req)
    // A RoomPlan CapturedStructure always has a walls array.
    if (!isObject(b) || !Array.isArray(b.walls)) return sendText(reply, 400, 'Not a heatlossdb home or RoomPlan scan')
    await cs.putSettings('floorplan', b)
    return sendText(reply, 200, 'Saved')
  })

  app.delete('/api/floorplan', async (_req, reply) => {
    await cs.putSettings('floorplan', null)
    await cs.putSettings('floorplan-map', null)
    return sendText(reply, 200, 'Done')
  })

  app.get('/api/floorplan/map', async () => (await cs.getSettings<unknown>('floorplan-map')) ?? { rooms: {}, radiators: {} })

  app.put('/api/floorplan/map', async (req, reply) => {
    const b = body(req)
    if (!isObject(b) || !isObject(b.rooms) || !isObject(b.radiators)) return sendText(reply, 400, 'Expected {rooms, radiators}')
    await cs.putSettings('floorplan-map', { rooms: b.rooms, radiators: b.radiators })
    return sendText(reply, 200, 'Saved')
  })
}
