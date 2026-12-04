// /api/home, /api/sensors and /api/reset (home_*_handler, sensors_get_handler
// and reset_post_handler in app_main.cpp).

import type { FastifyInstance } from 'fastify'
import type { Monitor } from '../../monitor.js'
import { body } from '../params.js'
import { sendText } from '../http.js'

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export function registerHomeRoutes(app: FastifyInstance, monitor: Monitor): void {
  const { home, heating, nodes, history } = monitor

  app.get('/api/home', async () => {
    heating.updateHome()
    return heating.buildHomeJson()
  })

  app.put('/api/home', async (req, reply) => {
    const b = body(req)
    // Flow, return and flow rate are still required, as they were, though nothing reads them.
    const required = [
      'outdoorTemperatureSensorNodeId',
      'outdoorTemperatureSensorEndpointId',
      'flowTemperatureSensorNodeId',
      'flowTemperatureSensorEndpointId',
      'returnTemperatureSensorNodeId',
      'returnTemperatureSensorEndpointId',
      'flowRateSensorNodeId',
      'flowRateSensorEndpointId',
      'electricalMeterNodeId',
      'electricalMeterEndpointId',
      'heatMeterNodeId',
      'heatMeterEndpointId',
    ]
    if (required.some(k => !isNum(b[k]))) return sendText(reply, 400, 'Missing or invalid field')
    const ref = (n: unknown, e: unknown) => ({ nodeId: Math.trunc(n as number), endpointId: Math.trunc(e as number) })
    const c = home.config
    c.outdoorTemperatureSensor = ref(b.outdoorTemperatureSensorNodeId, b.outdoorTemperatureSensorEndpointId)
    c.electricalMeter = ref(b.electricalMeterNodeId, b.electricalMeterEndpointId)
    c.heatMeter = ref(b.heatMeterNodeId, b.heatMeterEndpointId)
    if (isNum(b.heatPumpNodeId) && isNum(b.heatPumpEndpointId)) {
      c.heatPump = ref(b.heatPumpNodeId, b.heatPumpEndpointId)
      heating.updateHeatPumpRunning()
    }
    if (isNum(b.commodityPriceNodeId) && isNum(b.commodityPriceEndpointId)) {
      c.commodityPrice = ref(b.commodityPriceNodeId, b.commodityPriceEndpointId)
    }
    if (isNum(b.loggingIntervalSeconds)) history.setInterval(b.loggingIntervalSeconds)
    c.loggingIntervalSeconds = history.interval
    await home.save()
    home.live.outdoorTemperature = nodes.measuredValue(c.outdoorTemperatureSensor.nodeId, c.outdoorTemperatureSensor.endpointId)
    heating.updateAllRoomsHeatLoss()
    heating.broadcastHomeState()
    return sendText(reply, 201, 'ADDED')
  })

  app.get('/api/sensors', async () => {
    const out: Record<string, unknown>[] = []
    for (const n of nodes.nodes) {
      for (const e of n.endpoints) {
        for (const dt of e.deviceTypes) {
          out.push({ nodeId: n.nodeId, deviceTypeId: dt, nodeName: n.name, endpointId: e.endpointId, endpointName: e.name })
        }
      }
    }
    return out
  })

  /** Forget every room and radiator (radiator_manager_reset_and_reload, room_manager_reset_and_reload). */
  app.post('/api/reset', async (_req, reply) => {
    for (const r of monitor.radiators.all) monitor.mqtt.removeRadiator(r.radiatorId, r.mqttName)
    for (const r of monitor.rooms.all) monitor.mqtt.removeRoom(r.roomId, r.mqttName)
    await monitor.radiators.reset()
    await monitor.rooms.reset()
    heating.broadcastHomeState()
    return sendText(reply, 200, 'Done')
  })
}
