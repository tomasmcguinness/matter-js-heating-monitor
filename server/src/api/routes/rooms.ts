// /api/rooms and /api/radiators (rooms_*_handler, room_*_handler and
// radiators_*_handler in app_main.cpp).
//
// Differences from the firmware: a missing room or radiator is a 404 (the
// firmware dereferenced NULL), and ids are not narrowed to uint8.

import type { FastifyInstance } from 'fastify'
import type { Monitor } from '../../monitor.js'
import type { StoredRadiator, StoredRoom } from '../../storage/index.js'
import { body, parseNodeId } from '../params.js'
import { sendText } from '../http.js'

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const int = (v: unknown, dflt = 0) => (isNum(v) ? Math.trunc(v) : dflt)

export function registerRoomRoutes(app: FastifyInstance, monitor: Monitor): void {
  const { rooms, radiators, nodes, heating, mqtt } = monitor

  const radiatorSummary = (r: StoredRadiator) => {
    const l = radiators.live(r.radiatorId)
    return { radiatorId: r.radiatorId, name: r.name, type: r.type, flowTemp: l.flowTemp, returnTemp: l.returnTemp, currentOutput: l.heatOutput }
  }
  const roomRadiators = (room: StoredRoom) =>
    room.radiatorIds.map(id => radiators.find(id)).filter((r): r is StoredRadiator => r !== undefined)

  // ---- radiators -------------------------------------------------------------------

  const radiatorInput = (b: Record<string, unknown>) => ({
    name: typeof b.name === 'string' ? b.name : '',
    mqttName: typeof b.mqttName === 'string' ? b.mqttName : '',
    type: int(b.type),
    output: int(b.output),
    flowSensor: { nodeId: int(b.flowSensorNodeId), endpointId: int(b.flowSensorEndpointId) },
    returnSensor: { nodeId: int(b.returnSensorNodeId), endpointId: int(b.returnSensorEndpointId) },
  })

  /** Copy the current readings from the radiator's sensors (as the firmware did on add/update). */
  const seedRadiator = (r: StoredRadiator) => {
    const l = radiators.live(r.radiatorId)
    l.flowTemp = nodes.measuredValue(r.flowSensor.nodeId, r.flowSensor.endpointId)
    l.returnTemp = nodes.measuredValue(r.returnSensor.nodeId, r.returnSensor.endpointId)
    heating.updateRadiatorOutputs(r)
  }

  app.post('/api/radiators', async (req, reply) => {
    const b = body(req)
    if (typeof b.name !== 'string') return sendText(reply, 400, 'Missing required field')
    const r = await radiators.add(radiatorInput(b))
    seedRadiator(r)
    heating.broadcastHomeState()
    mqtt.announceRadiator(r)
    return reply.code(200).send({ radiatorId: r.radiatorId })
  })

  app.get('/api/radiators', async () =>
    radiators.all.map(r => {
      const l = radiators.live(r.radiatorId)
      return {
        radiatorId: r.radiatorId,
        name: r.name,
        type: r.type,
        output: r.output,
        flowTemp: l.flowTemp,
        returnTemp: l.returnTemp,
        meanWaterTemperature: l.meanWaterTemperature,
        currentOutput: l.heatOutput,
      }
    }),
  )

  app.get<{ Params: { id: string } }>('/api/radiators/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const r = id === undefined ? undefined : radiators.find(id)
    if (!r) return sendText(reply, 404, 'No such radiator')
    const l = radiators.live(r.radiatorId)
    const room = rooms.roomOf(r.radiatorId)
    return {
      radiatorId: r.radiatorId,
      name: r.name,
      mqttName: r.mqttName,
      type: r.type,
      output: r.output,
      flowSensorNodeId: r.flowSensor.nodeId,
      flowSensorEndpointId: r.flowSensor.endpointId,
      returnSensorNodeId: r.returnSensor.nodeId,
      returnSensorEndpointId: r.returnSensor.endpointId,
      flowTemp: l.flowTemp,
      returnTemp: l.returnTemp,
      meanWaterTemperature: l.meanWaterTemperature,
      currentOutput: l.heatOutput,
      roomId: room?.roomId ?? null,
      roomName: room?.name ?? null,
      roomTemperature: room ? rooms.live(room.roomId).currentTemperature : null,
    }
  })

  app.put<{ Params: { id: string } }>('/api/radiators/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const existing = id === undefined ? undefined : radiators.find(id)
    if (!existing) return sendText(reply, 404, 'No such radiator')
    const b = body(req)
    if (typeof b.name !== 'string') return sendText(reply, 400, 'Missing required field')
    const previousMqttName = existing.mqttName
    const r = (await radiators.update(existing.radiatorId, radiatorInput(b)))!
    seedRadiator(r)
    if (previousMqttName !== r.mqttName) mqtt.removeRadiator(r.radiatorId, previousMqttName)
    mqtt.announceRadiator(r)
    return reply.code(201).type('text/plain').send('')
  })

  app.delete<{ Params: { id: string } }>('/api/radiators/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const r = id === undefined ? undefined : await radiators.remove(id)
    if (!r) return sendText(reply, 400, 'Failed to remove radiator')
    mqtt.removeRadiator(r.radiatorId, r.mqttName)
    heating.broadcastHomeState()
    return sendText(reply, 200, 'Done')
  })

  // ---- rooms -------------------------------------------------------------------------

  const radiatorIds = (v: unknown): number[] | undefined =>
    Array.isArray(v) ? v.filter(isNum).map(n => Math.trunc(n)) : undefined

  app.post('/api/rooms', async (req, reply) => {
    const b = body(req)
    if (typeof b.name !== 'string' || !isNum(b.targetTemperature) || !isNum(b.temperatureSensorNodeId) || !isNum(b.temperatureSensorEndpointId)) {
      return sendText(reply, 400, 'Missing required field')
    }
    const room = await rooms.add({
      name: b.name,
      mqttName: typeof b.mqttName === 'string' ? b.mqttName : '',
      targetTemperature: Math.trunc(b.targetTemperature),
      heatLossPerDegree: int(b.heatLossPerDegree),
      temperatureSensor: { nodeId: Math.trunc(b.temperatureSensorNodeId), endpointId: Math.trunc(b.temperatureSensorEndpointId) },
      radiatorIds: radiatorIds(b.radiatorIds) ?? [],
    })
    mqtt.announceRoom(room)
    // Its radiators now have a room, so they can have an output.
    for (const r of roomRadiators(room)) heating.updateRadiatorOutputs(r)
    heating.updateRoomHeatLoss(room)
    heating.broadcastHomeState()
    return reply.code(200).send({ roomId: room.roomId })
  })

  app.get('/api/rooms', async () =>
    [...rooms.all]
      .sort((a, b) => {
        const by = a.name.toLowerCase().localeCompare(b.name.toLowerCase())
        return by !== 0 ? by : a.roomId - b.roomId
      })
      .map(room => {
        const l = rooms.live(room.roomId)
        const rads = roomRadiators(room)
        const heatInput = rads.reduce((t, r) => t + (radiators.live(r.radiatorId).heatOutput ?? 0), 0) & 0xffff
        return {
          roomId: room.roomId,
          name: room.name,
          targetTemperature: room.targetTemperature,
          currentTemperature: l.currentTemperature,
          predictedHeatLoss: room.heatLossPerDegree,
          measuredHeatLoss: l.heatLoss.hasMeasured ? l.heatLoss.measuredPerDegree : null,
          heatLossDifference: l.heatLoss.hasMeasured ? l.heatLoss.difference : null,
          radiators: rads.map(radiatorSummary),
          heatInput,
        }
      }),
  )

  app.get<{ Params: { id: string } }>('/api/rooms/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const room = id === undefined ? undefined : rooms.find(id)
    if (!room) return sendText(reply, 404, 'No such room')
    const hl = rooms.live(room.roomId).heatLoss
    return {
      roomId: room.roomId,
      name: room.name,
      mqttName: room.mqttName,
      currentTemperature: nodes.measuredValue(room.temperatureSensor.nodeId, room.temperatureSensor.endpointId),
      targetTemperature: room.targetTemperature,
      temperatureSensorNodeId: room.temperatureSensor.nodeId,
      temperatureSensorEndpointId: room.temperatureSensor.endpointId,
      heatLossPerDegree: room.heatLossPerDegree,
      predictedHeatLossAtTargetTemperature: hl.hasPredicted ? hl.predictedAtTarget : null,
      measuredHeatLossAtTargetTemperature: hl.hasMeasured ? hl.measuredAtTarget : null,
      radiators: roomRadiators(room).map(radiatorSummary),
    }
  })

  app.put<{ Params: { id: string } }>('/api/rooms/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const existing = id === undefined ? undefined : rooms.find(id)
    if (!existing) return sendText(reply, 404, 'No such room')
    const b = body(req)
    if (typeof b.name !== 'string' || !isNum(b.targetTemperature) || !isNum(b.temperatureSensorNodeId) || !isNum(b.temperatureSensorEndpointId)) {
      return sendText(reply, 400, 'Missing required field')
    }
    const previousMqttName = existing.mqttName
    const before = new Set(existing.radiatorIds)
    const room = (await rooms.update(existing.roomId, {
      name: b.name,
      // Absent keeps the stored one.
      mqttName: typeof b.mqttName === 'string' ? b.mqttName : undefined,
      targetTemperature: Math.trunc(b.targetTemperature),
      heatLossPerDegree: int(b.heatLossPerDegree),
      temperatureSensor: { nodeId: Math.trunc(b.temperatureSensorNodeId), endpointId: Math.trunc(b.temperatureSensorEndpointId) },
      radiatorIds: radiatorIds(b.radiatorIds) ?? [],
    }))!
    if (previousMqttName !== room.mqttName) mqtt.removeRoom(room.roomId, previousMqttName)
    mqtt.announceRoom(room)
    // Radiators that joined or left the room change output.
    for (const rid of new Set([...before, ...room.radiatorIds])) {
      const r = radiators.find(rid)
      if (r) heating.updateRadiatorOutputs(r)
    }
    heating.updateRoomHeatLoss(room)
    return sendText(reply, 200, 'Updated')
  })

  app.delete<{ Params: { id: string } }>('/api/rooms/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const room = id === undefined ? undefined : await rooms.remove(id)
    if (room) {
      mqtt.removeRoom(room.roomId, room.mqttName)
      for (const rid of room.radiatorIds) {
        const r = radiators.find(rid)
        if (r) heating.updateRadiatorOutputs(r)
      }
    }
    heating.broadcastHomeState()
    return sendText(reply, 200, 'Done')
  })
}
