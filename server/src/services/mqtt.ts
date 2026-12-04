// MQTT publishing and Home Assistant discovery (port of mqtt/ha_discovery.cpp,
// mqtt/mqtt_settings.cpp, mqtt/mqtt_publisher.cpp and the MQTT parts of
// app_main.cpp).
//
// The home, every room and every radiator are announced with retained
// device-based discovery on homeassistant/device/<id>/config; rooms and
// radiators link back to the home with via_device. State goes to
// heating_monitor/home, heating_monitor/rooms/<mqtt_name|room_<id>> and
// heating_monitor/radiators/<mqtt_name|radiator_<id>>. A reading that is not
// there is published as JSON null, never 0.
//
// The firmware's publisher task kept one latest-value slot per topic so a
// report burst became one publish; MQTT.js queues for us, and the same
// coalescing is kept with a short per-topic timer.

import mqtt, { type MqttClient } from 'mqtt'
import type { ConfigStore, MqttSettings, StoredRadiator, StoredRoom } from '../storage/index.js'
import { isUfhManifold } from '../domain/ufh.js'
import { log } from '../util/log.js'

export const AVAILABILITY_TOPIC = 'heating_monitor/status'
const HOME_STATE_TOPIC = 'heating_monitor/home'
/** Retained: the rooms and emitters, for subscribers that model the house (config_topic.cpp). */
export const CONFIG_TOPIC = 'heating_monitor/config'
const CONFIG_SCHEMA = 1
const PROJECT_URL = 'https://github.com/tomasmcguinness/matter-js-heating-monitor'
const COALESCE_MS = 100

interface Sensor {
  key: string
  name: string
  deviceClass?: string
  unit?: string
  binary?: boolean
}

const HOME_SENSORS: Sensor[] = [
  { key: 'heat_power', name: 'Heat output', deviceClass: 'power', unit: 'W' },
  { key: 'electrical_power', name: 'Electricity input', deviceClass: 'power', unit: 'W' },
  { key: 'flow_temperature', name: 'Flow temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'return_temperature', name: 'Return temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'flow_rate', name: 'Flow rate', deviceClass: 'volume_flow_rate', unit: 'L/h' },
  { key: 'outdoor_temperature', name: 'Outdoor temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'average_internal_temperature', name: 'Average indoor temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'cop', name: 'COP' },
  { key: 'electrical_voltage', name: 'Voltage', deviceClass: 'voltage', unit: 'V' },
  { key: 'electrical_current', name: 'Current', deviceClass: 'current', unit: 'A' },
  { key: 'total_predicted_heat_loss_per_degree', name: 'Predicted heat loss', unit: 'W/°C' },
  { key: 'total_measured_heat_loss_per_degree', name: 'Measured heat loss', unit: 'W/°C' },
  { key: 'heating_running', name: 'Heating running', deviceClass: 'running', binary: true },
  { key: 'dhw_running', name: 'Hot water running', deviceClass: 'running', binary: true },
  { key: 'defrosting', name: 'Defrosting', binary: true },
]

const ROOM_SENSORS: Sensor[] = [
  { key: 'current_temperature', name: 'Temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'measured_heat_loss_per_degree', name: 'Measured heat loss', unit: 'W/°C' },
  { key: 'predicted_heat_loss_per_degree', name: 'Predicted heat loss', unit: 'W/°C' },
  { key: 'heat_loss_difference', name: 'Heat loss vs predicted', unit: '%' },
]

const RADIATOR_SENSORS: Sensor[] = [
  { key: 'flow_temperature', name: 'Flow temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'return_temperature', name: 'Return temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'mean_water_temperature', name: 'Mean water temperature', deviceClass: 'temperature', unit: '°C' },
  { key: 'output', name: 'Heat output', deviceClass: 'power', unit: 'W' },
]

export const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '_')

export const roomStateTopic = (r: { roomId: number; mqttName: string }) =>
  `heating_monitor/rooms/${r.mqttName || `room_${r.roomId}`}`
export const radiatorStateTopic = (r: { radiatorId: number; mqttName: string }) =>
  `heating_monitor/radiators/${r.mqttName || `radiator_${r.radiatorId}`}`

export const DEFAULT_MQTT: MqttSettings = { url: '', username: '', password: '' }

/** The URL must be empty (MQTT off) or mqtt:// with no credentials in it. */
export const validMqttUrl = (url: string) => url === '' || (url.startsWith('mqtt://') && !url.includes('@'))

export class MqttService {
  #settings: MqttSettings = { ...DEFAULT_MQTT }
  #client: MqttClient | undefined
  #pending = new Map<string, { payload: string; retain: boolean }>()
  #timer: NodeJS.Timeout | undefined
  #configPending = false
  /** Supplies the rooms and radiators to announce on connect. */
  children: () => { rooms: readonly StoredRoom[]; radiators: readonly StoredRadiator[] } = () => ({ rooms: [], radiators: [] })

  constructor(
    private store: ConfigStore,
    readonly homeDeviceId: string,
    private version: string,
  ) {}

  get settings(): MqttSettings {
    return this.#settings
  }

  get connected(): boolean {
    return this.#client?.connected ?? false
  }

  async load(): Promise<void> {
    const s = await this.store.getSettings<MqttSettings>('mqtt')
    if (s) this.#settings = { ...DEFAULT_MQTT, ...s }
  }

  /** Save; an empty password keeps the stored one. Returns false if invalid. */
  async save(next: MqttSettings): Promise<boolean> {
    if (!validMqttUrl(next.url)) return false
    this.#settings = { ...next, password: next.password || this.#settings.password }
    await this.store.putSettings('mqtt', this.#settings)
    return true
  }

  start(): void {
    const { url, username, password } = this.#settings
    if (!url) return
    const client = mqtt.connect(url, {
      username: username || undefined,
      password: password || undefined,
      will: { topic: AVAILABILITY_TOPIC, payload: Buffer.from('offline'), qos: 0, retain: true },
      reconnectPeriod: 5000,
    })
    client.on('connect', () => {
      log.info('mqtt', `Connected to ${url}`)
      // Republished on every connect as well as being retained at the broker.
      client.publish(AVAILABILITY_TOPIC, 'online', { retain: true })
      this.announceHome()
      const { rooms, radiators } = this.children()
      for (const r of rooms) this.announceRoom(r)
      for (const r of radiators) this.announceRadiator(r)
      this.markConfigPending()
    })
    client.on('error', e => log.warn('mqtt', `MQTT error: ${e.message}`))
    this.#client = client
  }

  async stop(): Promise<void> {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#pending.clear()
    const c = this.#client
    this.#client = undefined
    if (c) await c.endAsync().catch(() => undefined)
  }

  async restart(): Promise<void> {
    await this.stop()
    this.start()
  }

  publish(topic: string, payload: unknown, retain = false): void {
    if (!this.#client) return
    this.#pending.set(topic, { payload: typeof payload === 'string' ? payload : JSON.stringify(payload), retain })
    if (!this.#timer) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined
        const batch = [...this.#pending]
        this.#pending.clear()
        for (const [t, p] of batch) this.#client?.publish(t, p.payload, { retain: p.retain })
      }, COALESCE_MS)
    }
  }

  publishHome(payload: Record<string, unknown>): void {
    this.publish(HOME_STATE_TOPIC, payload)
  }
  publishRoom(room: StoredRoom, payload: Record<string, unknown>): void {
    this.publish(roomStateTopic(room), payload)
  }
  publishRadiator(radiator: StoredRadiator, payload: Record<string, unknown>): void {
    this.publish(radiatorStateTopic(radiator), payload)
  }

  // ---- heating_monitor/config ---------------------------------------------------------

  /**
   * config_topic_mark_pending: after any room or emitter change. The firmware
   * sends it from the next update_home(); here it goes out on the next turn of
   * the event loop (or on the next connect).
   */
  markConfigPending(): void {
    this.#configPending = true
    setImmediate(() => this.publishConfigPending())
  }

  /** config_topic_publish_pending */
  publishConfigPending(): void {
    if (!this.#configPending || !this.connected) return
    this.#configPending = false
    this.publish(CONFIG_TOPIC, configPayload(this.homeDeviceId, this.children()), true)
  }

  // ---- discovery ------------------------------------------------------------------

  childDeviceId(kind: 'room' | 'radiator', id: number, mqttName: string): string {
    return mqttName ? `${this.homeDeviceId}_${kind}_${slugify(mqttName)}` : `${this.homeDeviceId}_${kind}_${id}`
  }

  #component(s: Sensor, deviceId: string, entityPrefix: string | null): Record<string, unknown> {
    const platform = s.binary ? 'binary_sensor' : 'sensor'
    const c: Record<string, unknown> = { p: platform, name: s.name }
    if (s.deviceClass) c.device_class = s.deviceClass
    if (s.unit) c.unit_of_measurement = s.unit
    if (s.binary) {
      c.value_template = `{% if value_json.${s.key} is none %}None{% else %}{{ 'ON' if value_json.${s.key} else 'OFF' }}{% endif %}`
    } else {
      c.state_class = 'measurement'
      c.value_template = `{% if value_json.${s.key} is not none %}{{ value_json.${s.key} }}{% endif %}`
    }
    c.unique_id = `${deviceId}_${s.key}`
    if (entityPrefix) c.default_entity_id = `${platform}.${entityPrefix}_${s.key}`
    return c
  }

  #publishDevice(d: {
    id: string
    name: string
    model: string
    suggestedArea?: string
    isChild: boolean
    stateTopic: string
    entityPrefix: string | null
    sensors: Sensor[]
  }): void {
    const dev: Record<string, unknown> = { ids: [d.id], name: d.name, mf: 'Tomas McGuinness', mdl: d.model, sw: this.version }
    if (d.suggestedArea) dev.sa = d.suggestedArea
    if (d.isChild) dev.via_device = this.homeDeviceId
    const cmps: Record<string, unknown> = {}
    for (const s of d.sensors) cmps[s.key] = this.#component(s, d.id, d.entityPrefix)
    this.publish(
      `homeassistant/device/${d.id}/config`,
      {
        dev,
        o: { name: 'Heating Monitor', sw: this.version, url: PROJECT_URL },
        cmps,
        state_topic: d.stateTopic,
        availability_topic: AVAILABILITY_TOPIC,
        payload_available: 'online',
        payload_not_available: 'offline',
      },
      true,
    )
  }

  announceHome(): void {
    this.#publishDevice({
      id: this.homeDeviceId,
      name: 'Heating Monitor',
      model: 'Heating Monitor (Node.js)',
      isChild: false,
      stateTopic: HOME_STATE_TOPIC,
      entityPrefix: null,
      sensors: HOME_SENSORS,
    })
  }

  announceRoom(room: StoredRoom): void {
    this.#publishDevice({
      id: this.childDeviceId('room', room.roomId, room.mqttName),
      name: room.name,
      model: 'Room',
      suggestedArea: room.name,
      isChild: true,
      stateTopic: roomStateTopic(room),
      entityPrefix: room.mqttName ? slugify(room.mqttName) : `room_${room.roomId}`,
      sensors: ROOM_SENSORS,
    })
  }

  announceRadiator(r: StoredRadiator): void {
    this.#publishDevice({
      id: this.childDeviceId('radiator', r.radiatorId, r.mqttName),
      name: `${r.name} Radiator`,
      model: 'Radiator',
      isChild: true,
      stateTopic: radiatorStateTopic(r),
      entityPrefix: r.mqttName ? `${slugify(r.mqttName)}_radiator` : `radiator_${r.radiatorId}`,
      sensors: RADIATOR_SENSORS,
    })
  }

  /** An empty retained config removes the device from Home Assistant. */
  removeRoom(roomId: number, mqttName: string): void {
    this.publish(`homeassistant/device/${this.childDeviceId('room', roomId, mqttName)}/config`, '', true)
  }

  removeRadiator(radiatorId: number, mqttName: string): void {
    this.publish(`homeassistant/device/${this.childDeviceId('radiator', radiatorId, mqttName)}/config`, '', true)
  }
}

const nameOrNull = (v: string) => (v ? v : null)

/** The heating_monitor/config payload (config_topic.cpp build_room / build_emitter). */
export function configPayload(
  deviceId: string,
  { rooms, radiators }: { rooms: readonly StoredRoom[]; radiators: readonly StoredRadiator[] },
): Record<string, unknown> {
  return {
    schema: CONFIG_SCHEMA,
    device_id: deviceId,
    rooms: rooms.map(room => ({
      id: room.roomId,
      name: nameOrNull(room.name),
      mqtt_name: nameOrNull(room.mqttName),
      state_topic: roomStateTopic(room),
      target_c: room.targetTemperature / 100,
      heat_loss_w_per_c: room.heatLossPerDegree,
      radiator_ids: [...room.radiatorIds],
      ufh_shares: (room.ufhShares ?? []).map(s => ({ manifold_id: s.emitterId, pct: s.pct })),
    })),
    emitters: radiators.map(r => {
      const e: Record<string, unknown> = {
        id: r.radiatorId,
        name: nameOrNull(r.name),
        mqtt_name: nameOrNull(r.mqttName),
        state_topic: radiatorStateTopic(r),
        type: isUfhManifold(r) ? 'ufh' : 'radiator',
        rated_w: r.output,
      }
      if (isUfhManifold(r)) {
        // loop_flows_lpm and calibration_flow_lph predate the points: they carry the highest-flow one.
        const loops = r.ufhLoopCount ?? 0
        const points = r.ufhPoints ?? []
        const top = points[points.length - 1]
        e.loop_flows_lpm = top ? top.loopFlowDlpm.slice(0, loops).map(d => d / 10) : []
        e.calibration_flow_lph = top ? top.refFlowLph : null
        e.calibration_points = points.map(p => ({ loop_flows_lpm: p.loopFlowDlpm.slice(0, loops).map(d => d / 10), heat_meter_flow_lph: p.refFlowLph }))
      }
      return e
    }),
  }
}
