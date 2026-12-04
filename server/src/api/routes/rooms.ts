// /api/rooms and /api/radiators (rooms_*_handler, room_*_handler and
// radiators_*_handler in app_main.cpp).
//
// Differences from the firmware: a missing room or radiator is a 404 (the
// firmware dereferenced NULL), and ids are not narrowed to uint8.

import type { FastifyInstance } from 'fastify'
import type { Monitor } from '../../monitor.js'
import type { StoredRadiator, StoredRoom, UfhShare } from '../../storage/index.js'
import { roomUfhSharePct } from '../../domain/rooms.js'
import {
  EMITTER_TYPE_UFH_MANIFOLD,
  ROOM_MAX_UFH_SHARES,
  UFH_MAX_LOOPS,
  UFH_MAX_LOOP_FLOW_DLPM,
  UFH_MAX_POINTS,
  addUfhPoint,
  clearUfhPoints,
  deleteUfhPoint,
  isUfhManifold,
  pointFlowLph,
  ufhPrediction,
} from '../../domain/ufh.js'
import { homeIsDefrosting } from '../../domain/home.js'
import { clockIsSet, nowUnix } from '../../util/time.js'
import { body, parseNodeId } from '../params.js'
import { sendText } from '../http.js'

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const int = (v: unknown, dflt = 0) => (isNum(v) ? Math.trunc(v) : dflt)

export function registerRoomRoutes(app: FastifyInstance, monitor: Monitor): void {
  const { rooms, radiators, nodes, heating, mqtt, home } = monitor

  const radiatorSummary = (r: StoredRadiator) => {
    const l = radiators.live(r.radiatorId)
    return { radiatorId: r.radiatorId, name: r.name, type: r.type, flowTemp: l.flowTemp, returnTemp: l.returnTemp, currentOutput: l.heatOutput }
  }
  const roomRadiators = (room: StoredRoom) =>
    room.radiatorIds.map(id => radiators.find(id)).filter((r): r is StoredRadiator => r !== undefined)

  /** A UFH share's watts now: null while the manifold has no output. */
  const shareInput = (manifold: StoredRadiator | undefined, pct: number) => {
    const out = manifold ? radiators.live(manifold.radiatorId).heatOutput : null
    return out === null ? null : Math.floor((out * pct) / 100)
  }

  /** add_room_ufh_json */
  const roomUfhJson = (room: StoredRoom) => ({
    ufhShares: (room.ufhShares ?? []).map(s => {
      const m = radiators.find(s.emitterId)
      return { emitterId: s.emitterId, name: m?.name ?? '', pct: s.pct, input: shareInput(m, s.pct) }
    }),
    ufhInput: rooms.live(room.roomId).ufhInput,
  })

  /**
   * parse_ufh_shares: checked in full before anything changes. roomId is the
   * room being edited (0 for a new one), whose own shares are not counted
   * against the 100% a manifold can give out.
   */
  const parseUfhShares = (json: unknown, roomId: number): { shares: UfhShare[] } | { problem: string } => {
    if (!Array.isArray(json)) return { problem: 'ufhShares must be an array' }
    const shares: UfhShare[] = []
    for (const share of json) {
      const s = (share ?? {}) as Record<string, unknown>
      if (!isNum(s.emitterId) || !isNum(s.pct)) return { problem: 'Each UFH share needs a numeric emitterId and pct' }
      const pct = Math.trunc(s.pct)
      if (pct < 0 || pct > 100) return { problem: 'A UFH share must be 0 to 100' }
      if (pct === 0) continue
      const emitterId = Math.trunc(s.emitterId)
      if (emitterId <= 0) return { problem: 'A UFH share names an emitter that does not exist' }
      const manifold = radiators.find(emitterId)
      if (!manifold || !isUfhManifold(manifold)) return { problem: 'A UFH share names an emitter that is not a UFH manifold' }
      if (shares.some(x => x.emitterId === emitterId)) return { problem: 'A room has two shares of one UFH manifold' }
      if (shares.length === ROOM_MAX_UFH_SHARES) return { problem: 'Too many UFH shares' }
      let total = pct
      for (const room of rooms.all) if (room.roomId !== roomId) total += roomUfhSharePct(room, emitterId)
      if (total > 100) return { problem: "The rooms' shares of a UFH manifold add up to more than 100%" }
      shares.push({ emitterId, pct })
    }
    return { shares }
  }

  /** check_room_radiator_ids: rooms take a share of a manifold instead. */
  const checkRoomRadiatorIds = (json: unknown): string | null => {
    for (const v of Array.isArray(json) ? json : []) {
      const r = isNum(v) ? radiators.find(Math.trunc(v)) : undefined
      if (r && isUfhManifold(r)) return "A UFH manifold cannot be one of a room's radiators; give the room a share of it instead"
    }
    return null
  }

  /** ufh_calibration_blocker: whether the heat meter's flow now is the flow the manifold was fed. */
  const calibrationBlocker = (): string | null => {
    const h = home.live
    if (h.heatingRunning !== true) return 'The heat pump is not space heating. Read the loops and save them during a heating run.'
    if (homeIsDefrosting(h)) {
      return "The heat pump is defrosting, so the heat meter's flow is not the heating flow. Save the loops once it is heating again."
    }
    if (h.dhwRunning === true) {
      return "The heat pump is making hot water, so the heat meter's flow is the cylinder's. Save the loops during a heating run."
    }
    if (h.heatMeterFlow === null || h.heatMeterFlow === 0) return 'The heat meter is not reporting a flow.'
    return null
  }

  /** add_ufh_calibration */
  const ufhJson = (r: StoredRadiator) => {
    const loopCount = r.ufhLoopCount ?? 0
    const blocker = calibrationBlocker()
    return {
      loopCount,
      maxPoints: UFH_MAX_POINTS,
      points: (r.ufhPoints ?? []).map(p => ({
        loops: p.loopFlowDlpm.slice(0, loopCount).map(d => d / 10),
        refFlowLph: p.refFlowLph,
        calibratedAt: p.calibratedAt !== 0 ? p.calibratedAt : null,
        totalLph: pointFlowLph(loopCount, p),
      })),
      currentFlowLph: radiators.live(r.radiatorId).ufhFlowLph,
      heatMeterFlowLph: home.live.heatMeterFlow,
      canCalibrate: blocker === null,
      calibrationBlocker: blocker,
      predicted: ufhPrediction(r, home.live.heatMeterFlow),
    }
  }

  /** respond_ufh_calibration_changed */
  const calibrationChanged = (r: StoredRadiator) => {
    heating.updateUfhRooms(true)
    heating.broadcastRadiator(r)
    heating.broadcastHomeState()
    mqtt.markConfigPending()
    return { ufh: ufhJson(r) }
  }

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
    // A new UFH manifold counts in the home's UFH totals (absent until it is calibrated).
    if (isUfhManifold(r)) heating.updateUfhRooms(true)
    heating.broadcastHomeState()
    mqtt.markConfigPending()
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
        kind: isUfhManifold(r) ? 'ufhManifold' : 'radiator',
        // A manifold's flow now, scaled from its calibration; null until it is calibrated.
        ...(isUfhManifold(r) ? { ufhFlowLph: l.ufhFlowLph, ufhCalibrated: (r.ufhPoints?.length ?? 0) > 0 } : {}),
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
    // A manifold is in no room's list: the rooms that take a share of it are under `shares`.
    const room = isUfhManifold(r) ? undefined : rooms.roomOf(r.radiatorId)
    const manifold = isUfhManifold(r)
      ? {
          shares: rooms.all
            .map(rm => ({ rm, pct: roomUfhSharePct(rm, r.radiatorId) }))
            .filter(x => x.pct > 0)
            .map(({ rm, pct }) => ({ roomId: rm.roomId, roomName: rm.name, pct, input: shareInput(r, pct) })),
          ufh: ufhJson(r),
        }
      : {}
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
      kind: isUfhManifold(r) ? 'ufhManifold' : 'radiator',
      roomId: room?.roomId ?? null,
      roomName: room?.name ?? null,
      roomTemperature: room ? rooms.live(room.roomId).currentTemperature : null,
      ...manifold,
    }
  })

  // PUT /api/radiators/:id/loops {"loops": [l/min, ...]}: add a calibration point,
  // or replace the one taken at nearly the same heat meter flow.
  app.put<{ Params: { id: string } }>('/api/radiators/:id/loops', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const r = id === undefined ? undefined : radiators.find(id)
    if (!r || !isUfhManifold(r)) return sendText(reply, 404, 'No such UFH manifold')
    const loops = body(req).loops
    const count = Array.isArray(loops) ? loops.length : 0
    if (count < 1 || count > UFH_MAX_LOOPS) return sendText(reply, 400, 'Give between 1 and 16 loops')
    const flows: number[] = []
    for (const v of loops as unknown[]) {
      const dlpm = isNum(v) ? v * 10 + 0.5 : 0
      if (dlpm < 1 || dlpm > UFH_MAX_LOOP_FLOW_DLPM + 0.5) return sendText(reply, 400, "Each loop's flow must be between 0.1 and 99.9 l/min")
      flows.push(Math.trunc(dlpm))
    }
    const blocker = calibrationBlocker()
    if (blocker) return sendText(reply, 409, blocker)
    const result = addUfhPoint(r, flows, home.live.heatMeterFlow!, clockIsSet() ? nowUnix() : 0)
    if (!result.ok) {
      if (result.error === 'loopCount') {
        return sendText(
          reply,
          409,
          `This manifold's calibration points have ${r.ufhLoopCount} loops. Delete them before saving a point with ${count}.`,
        )
      }
      if (result.error === 'full') return sendText(reply, 409, 'This manifold already has 8 calibration points. Delete one first.')
      return sendText(reply, 500, 'Could not save the calibration point')
    }
    await radiators.save()
    return calibrationChanged(r)
  })

  // DELETE /api/radiators/:id/loops[/:index]: one calibration point, or all of them.
  const deleteLoops = async (rawId: string, index: number | undefined, reply: Parameters<typeof sendText>[0]) => {
    const id = parseNodeId(rawId)
    const r = id === undefined ? undefined : radiators.find(id)
    if (!r || !isUfhManifold(r)) return sendText(reply, 404, 'No such UFH manifold')
    if (index === undefined) clearUfhPoints(r)
    else if (!deleteUfhPoint(r, index)) return sendText(reply, 404, 'No such calibration point')
    await radiators.save()
    return calibrationChanged(r)
  }
  app.delete<{ Params: { id: string } }>('/api/radiators/:id/loops', async (req, reply) => deleteLoops(req.params.id, undefined, reply))
  app.delete<{ Params: { id: string; index: string } }>('/api/radiators/:id/loops/:index', async (req, reply) => {
    const index = /^\d+$/.test(req.params.index) ? Number(req.params.index) : -1
    if (index < 0) return sendText(reply, 404, 'No such calibration point')
    return deleteLoops(req.params.id, index, reply)
  })

  app.put<{ Params: { id: string } }>('/api/radiators/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const b = body(req)
    if (
      typeof b.name !== 'string' ||
      typeof b.mqttName !== 'string' ||
      ![b.type, b.output, b.flowSensorNodeId, b.flowSensorEndpointId, b.returnSensorNodeId, b.returnSensorEndpointId].every(isNum)
    ) {
      return sendText(reply, 400, 'Missing required field')
    }
    const existing = id === undefined ? undefined : radiators.find(id)
    if (!existing) return sendText(reply, 404, 'No such radiator')
    const wasManifold = isUfhManifold(existing)
    const becomesManifold = int(b.type) === EMITTER_TYPE_UFH_MANIFOLD
    // Rooms list radiators and take shares of manifolds; one emitter cannot be both.
    if (becomesManifold && !wasManifold && rooms.roomOf(existing.radiatorId)) {
      return sendText(reply, 400, 'This radiator is in a room; take it out of the room before making it a UFH manifold')
    }
    const previousMqttName = existing.mqttName
    const r = (await radiators.update(existing.radiatorId, radiatorInput(b)))!
    // No longer a manifold: the rooms' shares of it go.
    if (wasManifold && !becomesManifold && rooms.forgetUfhEmitter(r.radiatorId)) await rooms.save()
    seedRadiator(r)
    if (wasManifold || becomesManifold) heating.updateUfhRooms(true)
    heating.broadcastRadiator(r)
    heating.broadcastHomeState()
    mqtt.markConfigPending()
    if (previousMqttName !== r.mqttName) mqtt.removeRadiator(r.radiatorId, previousMqttName)
    mqtt.announceRadiator(r)
    return reply.code(201).type('text/plain').send('')
  })

  app.delete<{ Params: { id: string } }>('/api/radiators/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const r = id === undefined ? undefined : await radiators.remove(id)
    if (!r) return sendText(reply, 400, 'Failed to remove radiator')
    // The rooms' shares of a deleted manifold go with it.
    if (isUfhManifold(r)) {
      if (rooms.forgetUfhEmitter(r.radiatorId)) await rooms.save()
      heating.updateUfhRooms(true)
    }
    mqtt.removeRadiator(r.radiatorId, r.mqttName)
    mqtt.markConfigPending()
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
    // Checked before the room is created, so a refused request creates nothing.
    let problem = checkRoomRadiatorIds(b.radiatorIds)
    let shares: UfhShare[] | undefined
    if (!problem && b.ufhShares !== undefined) {
      const parsed = parseUfhShares(b.ufhShares, 0)
      if ('problem' in parsed) problem = parsed.problem
      else shares = parsed.shares
    }
    if (problem) return sendText(reply, 400, problem)
    const room = await rooms.add({
      name: b.name,
      mqttName: typeof b.mqttName === 'string' ? b.mqttName : '',
      targetTemperature: Math.trunc(b.targetTemperature),
      heatLossPerDegree: int(b.heatLossPerDegree),
      temperatureSensor: { nodeId: Math.trunc(b.temperatureSensorNodeId), endpointId: Math.trunc(b.temperatureSensorEndpointId) },
      radiatorIds: radiatorIds(b.radiatorIds) ?? [],
      ufhShares: shares,
    })
    mqtt.markConfigPending()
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
        const radiatorInput = rads.reduce((t, r) => t + (radiators.live(r.radiatorId).heatOutput ?? 0), 0)
        return {
          roomId: room.roomId,
          name: room.name,
          targetTemperature: room.targetTemperature,
          currentTemperature: l.currentTemperature,
          predictedHeatLoss: room.heatLossPerDegree,
          measuredHeatLoss: l.heatLoss.hasMeasured ? l.heatLoss.measuredPerDegree : null,
          heatLossDifference: l.heatLoss.hasMeasured ? l.heatLoss.difference : null,
          radiators: rads.map(radiatorSummary),
          ...roomUfhJson(room),
          // Everything the room is given: its radiators plus its UFH shares.
          radiatorInput,
          heatInput: radiatorInput + (l.ufhInput ?? 0),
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
      ...roomUfhJson(room),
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
    // Optional: absent leaves the room's UFH shares as they are. Checked before anything changes.
    let problem = checkRoomRadiatorIds(b.radiatorIds)
    let shares: UfhShare[] | undefined
    if (!problem && b.ufhShares !== undefined) {
      const parsed = parseUfhShares(b.ufhShares, existing.roomId)
      if ('problem' in parsed) problem = parsed.problem
      else shares = parsed.shares
    }
    if (problem) return sendText(reply, 400, problem)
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
      ufhShares: shares,
    }))!
    mqtt.markConfigPending()
    if (previousMqttName !== room.mqttName) mqtt.removeRoom(room.roomId, previousMqttName)
    mqtt.announceRoom(room)
    // Radiators that joined or left the room change output.
    for (const rid of new Set([...before, ...room.radiatorIds])) {
      const r = radiators.find(rid)
      if (r) heating.updateRadiatorOutputs(r)
    }
    heating.updateRoomHeatLoss(room)
    heating.broadcastHomeState()
    return sendText(reply, 200, 'Updated')
  })

  app.delete<{ Params: { id: string } }>('/api/rooms/:id', async (req, reply) => {
    const id = parseNodeId(req.params.id)
    const room = id === undefined ? undefined : await rooms.remove(id)
    if (room) {
      mqtt.markConfigPending()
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
