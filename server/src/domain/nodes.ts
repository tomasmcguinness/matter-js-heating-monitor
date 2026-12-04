// Paired Matter nodes and their endpoints (port of managers/node_manager.cpp).
//
// The persisted part (names, endpoints, device types) is config/nodes.json; the
// live part (subscription state, last seen, measured values, battery) is
// transient, as it was on the firmware: it is rebuilt from the next
// subscription's priming report after a restart.

import {
  POWER_SOURCE_UNKNOWN,
  type ConfigStore,
  type NodesData,
  type StoredEndpoint,
  type StoredNode,
} from '../storage/index.js'

export const DEVICE_TYPE_THERMOSTAT = 769
export const DEVICE_TYPE_TEMPERATURE_SENSOR = 770
export const DEVICE_TYPE_FLOW_SENSOR = 774
export const DEVICE_TYPE_HEAT_PUMP = 777
export const DEVICE_TYPE_WATER_HEATER = 1295
export const DEVICE_TYPE_ELECTRICAL_SENSOR = 1296
export const DEVICE_TYPE_ELECTRICAL_ENERGY_TARIFF = 1299

/** First node id handed out (firmware node_manager get_next_node_id). */
export const FIRST_NODE_ID = 10000

export interface LiveEndpoint {
  /** TemperatureMeasurement.MeasuredValue, 0.01 degC; null = no reading. */
  measuredValue: number | null
  batteryPercent: number | null
  batteryVoltage: number | null
}

export interface LiveNode {
  hasSubscription: boolean
  /** A connection attempt is in flight. */
  pending: boolean
  /** Unix seconds of the last report; 0 = nothing since this process started. */
  lastSeen: number
  batteryPercent: number | null
  batteryVoltage: number | null
  endpoints: Map<number, LiveEndpoint>
}

const newLive = (): LiveNode => ({
  hasSubscription: false,
  pending: false,
  lastSeen: 0,
  batteryPercent: null,
  batteryVoltage: null,
  endpoints: new Map(),
})

export class NodeRegistry {
  #data: NodesData = { nextNodeId: FIRST_NODE_ID, nodes: [] }
  #live = new Map<number, LiveNode>()

  constructor(private store: ConfigStore) {}

  async load(): Promise<void> {
    const d = await this.store.getNodes()
    if (d) this.#data = { nextNodeId: Math.max(d.nextNodeId ?? FIRST_NODE_ID, FIRST_NODE_ID), nodes: d.nodes ?? [] }
  }

  save(): Promise<void> {
    return this.store.putNodes(this.#data)
  }

  get nodes(): readonly StoredNode[] {
    return this.#data.nodes
  }

  get nextNodeId(): number {
    return this.#data.nextNodeId
  }

  /** Never hand out an id at or below one already in use (after a fabric import). */
  async reserveNodeIdsBelow(next: number): Promise<void> {
    if (next > this.#data.nextNodeId) {
      this.#data.nextNodeId = next
      await this.save()
    }
  }

  find(nodeId: number): StoredNode | undefined {
    return this.#data.nodes.find(n => n.nodeId === nodeId)
  }

  live(nodeId: number): LiveNode {
    let l = this.#live.get(nodeId)
    if (!l) this.#live.set(nodeId, (l = newLive()))
    return l
  }

  liveEndpoint(nodeId: number, endpointId: number): LiveEndpoint {
    const l = this.live(nodeId)
    let e = l.endpoints.get(endpointId)
    if (!e) l.endpoints.set(endpointId, (e = { measuredValue: null, batteryPercent: null, batteryVoltage: null }))
    return e
  }

  /** Add (or reset) a node after commissioning. */
  async add(nodeId: number, isIcd: boolean): Promise<StoredNode> {
    let node = this.find(nodeId)
    if (!node) {
      node = {
        nodeId,
        isIcd,
        vendorName: null,
        productName: null,
        name: null,
        label: null,
        powerSource: POWER_SOURCE_UNKNOWN,
        extAddress: 0,
        endpoints: [],
      }
      this.#data.nodes.push(node)
    }
    if (nodeId >= this.#data.nextNodeId) this.#data.nextNodeId = nodeId + 1
    await this.save()
    return node
  }

  async remove(nodeId: number): Promise<boolean> {
    const before = this.#data.nodes.length
    this.#data.nodes = this.#data.nodes.filter(n => n.nodeId !== nodeId)
    this.#live.delete(nodeId)
    if (this.#data.nodes.length === before) return false
    await this.save()
    return true
  }

  async rename(nodeId: number, name: string): Promise<boolean> {
    const node = this.find(nodeId)
    if (!node) return false
    node.name = name
    await this.save()
    return true
  }

  /** Replace what an interview found, keeping the user's name. */
  async applyInterview(
    nodeId: number,
    info: { vendorName: string | null; productName: string | null; label: string | null; powerSource: number; extAddress: number; endpoints: StoredEndpoint[] },
  ): Promise<void> {
    const node = this.find(nodeId) ?? (await this.add(nodeId, false))
    node.vendorName = info.vendorName
    node.productName = info.productName
    node.label = info.label
    node.powerSource = info.powerSource
    node.extAddress = info.extAddress
    node.endpoints = info.endpoints
    await this.save()
  }

  endpoint(nodeId: number, endpointId: number): StoredEndpoint | undefined {
    return this.find(nodeId)?.endpoints.find(e => e.endpointId === endpointId)
  }

  hasDeviceType(nodeId: number, deviceType: number): boolean {
    return this.find(nodeId)?.endpoints.some(e => e.deviceTypes.includes(deviceType)) ?? false
  }

  /** get_endpoint_measured_value: the endpoint's temperature, or null. */
  measuredValue(nodeId: number, endpointId: number): number | null {
    if (nodeId === 0) return null
    return this.#live.get(nodeId)?.endpoints.get(endpointId)?.measuredValue ?? null
  }

  isSubscribed(nodeId: number): boolean {
    return nodeId !== 0 && (this.#live.get(nodeId)?.hasSubscription ?? false)
  }

  /** clear_node_measured_values */
  clearMeasuredValues(nodeId: number): void {
    for (const e of this.#live.get(nodeId)?.endpoints.values() ?? []) e.measuredValue = null
  }

  /** "none" | "missing" | "subscribed" | "pending" | "unsubscribed" (home_sensor_subscription_state). */
  subscriptionState(nodeId: number): string {
    if (nodeId === 0) return 'none'
    if (!this.find(nodeId)) return 'missing'
    const l = this.#live.get(nodeId)
    if (l?.hasSubscription) return 'subscribed'
    return l?.pending ? 'pending' : 'unsubscribed'
  }

  /** Replace everything (NVS import). */
  async replaceAll(data: NodesData): Promise<void> {
    this.#data = data
    this.#live.clear()
    await this.save()
  }
}
