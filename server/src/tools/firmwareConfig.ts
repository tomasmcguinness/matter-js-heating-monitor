// Decode the heating monitor firmware's configuration from its NVS partition:
// the blobs and keys written by managers/{node,room,radiator,home}_manager.cpp,
// mqtt/mqtt_settings.cpp, emoncms/emoncms_uploader.cpp and
// storage/time_settings.c. Blobs are packed little-endian C structs, read in
// the order the firmware's load_*_from_nvs read them.
//
// The firmware loaded each list by prepending, so its in-memory order was the
// reverse of the blob's and flipped on every boot; the blob order is kept here.

import type {
  EmoncmsSettings,
  HomeConfig,
  MqttSettings,
  MyHeatPumpSettings,
  NodesData,
  RadiatorsData,
  RoomsData,
  StoredEndpoint,
  StoredNode,
  TimeSettings,
} from '../storage/index.js'
import type { NvsEntry, NvsValue } from './nvs.js'
import { ROOM_MAX_UFH_SHARES, UFH_MAX_LOOPS, addUfhPoint, isUfhManifold } from '../domain/ufh.js'

export interface FirmwareConfig {
  nodes?: NodesData
  rooms?: RoomsData
  radiators?: RadiatorsData
  home?: HomeConfig
  mqtt?: MqttSettings
  emoncms?: Partial<EmoncmsSettings>
  time?: Partial<TimeSettings>
  myheatpump?: Partial<MyHeatPumpSettings>
}

/** First node id the firmware hands out (node_manager.cpp). */
const NODE_ID_SEED = 10000

class Reader {
  private at = 0
  constructor(private readonly buf: Buffer) {}
  get remaining(): number {
    return this.buf.length - this.at
  }
  private need(n: number): void {
    if (this.at + n > this.buf.length) throw new Error(`blob ends early (wanted ${n} bytes at ${this.at} of ${this.buf.length})`)
  }
  u8(): number {
    this.need(1)
    return this.buf.readUInt8(this.at++)
  }
  u16(): number {
    this.need(2)
    const v = this.buf.readUInt16LE(this.at)
    this.at += 2
    return v
  }
  u32(): number {
    this.need(4)
    const v = this.buf.readUInt32LE(this.at)
    this.at += 4
    return v
  }
  /** uint64 as a number: node ids are far below 2^53. */
  u64(): number {
    this.need(8)
    const v = this.buf.readBigUInt64LE(this.at)
    this.at += 8
    return Number(v)
  }
  str(len: number): string {
    this.need(len)
    const s = this.buf.toString('utf8', this.at, this.at + len)
    this.at += len
    return s
  }
}

const orNull = (s: string): string | null => (s === '' ? null : s)

/** node_manager.cpp load_nodes_from_nvs. */
export function decodeNodes(blob: Buffer, currentId: number | undefined): NodesData {
  const r = new Reader(blob)
  const nodes: StoredNode[] = []
  const count = r.u16()
  for (let i = 0; i < count; i++) {
    const nodeId = r.u64()
    const isIcd = r.u8() !== 0
    const vendorName = r.str(r.u16())
    const productName = r.str(r.u16())
    const name = r.str(r.u8())
    const label = r.str(r.u8())
    const powerSource = r.u8()
    const extAddress = r.u64()
    const endpoints: StoredEndpoint[] = []
    const epCount = r.u16()
    for (let e = 0; e < epCount; e++) {
      const endpointId = r.u16()
      const epName = r.str(r.u8())
      const epPower = r.u8()
      const deviceTypes: number[] = []
      const dtCount = r.u16()
      for (let d = 0; d < dtCount; d++) deviceTypes.push(r.u32())
      endpoints.push({ endpointId, name: orNull(epName), powerSource: epPower, deviceTypes })
    }
    nodes.push({
      nodeId,
      isIcd,
      vendorName: orNull(vendorName),
      productName: orNull(productName),
      name: orNull(name),
      label: orNull(label),
      powerSource,
      extAddress,
      endpoints,
    })
  }
  // current_id is the last id handed out; without one the firmware started at the seed.
  const next = Math.max(currentId !== undefined ? currentId + 1 : NODE_ID_SEED, ...nodes.map(n => n.nodeId + 1))
  return { nextNodeId: next, nodes }
}

/** room_manager.cpp load_rooms_from_nvs. */
export function decodeRooms(blob: Buffer, currentId: number | undefined): RoomsData {
  const r = new Reader(blob)
  const rooms: RoomsData['rooms'] = []
  const count = r.u8()
  for (let i = 0; i < count; i++) {
    const roomId = r.u8()
    const sensorNode = r.u64()
    const sensorEp = r.u16()
    const name = r.str(r.u8())
    const mqttName = r.str(r.u8())
    const targetTemperature = r.u16()
    const radiatorIds: number[] = []
    const radCount = r.u8()
    for (let k = 0; k < radCount; k++) radiatorIds.push(r.u8())
    const heatLossPerDegree = r.u8()
    rooms.push({
      roomId,
      name,
      mqttName,
      targetTemperature,
      heatLossPerDegree,
      temperatureSensor: { nodeId: sensorNode, endpointId: sensorEp },
      radiatorIds,
    })
  }
  const next = Math.max(currentId !== undefined ? currentId + 1 : 1, ...rooms.map(x => x.roomId + 1))
  return { nextRoomId: next, rooms }
}

/** radiator_manager.cpp load_radiators_from_nvs. */
export function decodeRadiators(blob: Buffer, currentId: number | undefined): RadiatorsData {
  const r = new Reader(blob)
  const radiators: RadiatorsData['radiators'] = []
  const count = r.u8()
  for (let i = 0; i < count; i++) {
    const radiatorId = r.u8()
    const name = r.str(r.u8())
    const mqttName = r.str(r.u8())
    const type = r.u8()
    const output = r.u16()
    const flowNode = r.u64()
    const flowEp = r.u16()
    const returnNode = r.u64()
    const returnEp = r.u16()
    radiators.push({
      radiatorId,
      name,
      mqttName,
      type,
      output,
      flowSensor: { nodeId: flowNode, endpointId: flowEp },
      returnSensor: { nodeId: returnNode, endpointId: returnEp },
    })
  }
  const next = Math.max(currentId !== undefined ? currentId + 1 : 1, ...radiators.map(x => x.radiatorId + 1))
  return { nextRadiatorId: next, radiators }
}

/** home_manager.cpp load_home_from_nvs; the heat pump and commodity price pairs were appended later. */
export function decodeHome(blob: Buffer): HomeConfig {
  const r = new Reader(blob)
  const ref = () => {
    const nodeId = r.u64()
    return { nodeId, endpointId: r.u16() }
  }
  const outdoorTemperatureSensor = ref()
  const electricalMeter = ref()
  const heatMeter = ref()
  const loggingIntervalSeconds = r.u16()
  const none = { nodeId: 0, endpointId: 0 }
  const heatPump = r.remaining >= 10 ? ref() : none
  const commodityPrice = r.remaining >= 10 ? ref() : none
  const outdoorHumiditySensor = r.remaining >= 10 ? ref() : none
  return { outdoorTemperatureSensor, electricalMeter, heatMeter, heatPump, commodityPrice, outdoorHumiditySensor, loggingIntervalSeconds }
}

/**
 * room_manager.cpp load_ufh_shares_from_nvs: rooms/room_ufh is u8 version (1),
 * u8 count, then {u8 room_id, u8 emitter_id, u8 pct} each. A share for a room
 * that no longer exists, or of 0%, is dropped.
 */
export function applyRoomUfh(rooms: RoomsData, blob: Buffer): void {
  if (blob.length < 2 || blob[0] !== 1 || blob.length < 2 + blob[1] * 3) return
  for (let i = 0, at = 2; i < blob[1]; i++, at += 3) {
    const room = rooms.rooms.find(r => r.roomId === blob[at])
    if (!room || blob[at + 2] === 0 || (room.ufhShares?.length ?? 0) >= ROOM_MAX_UFH_SHARES) continue
    ;(room.ufhShares ??= []).push({ emitterId: blob[at + 1], pct: blob[at + 2] })
  }
}

/**
 * radiator_manager.cpp load_ufh_loops_from_nvs: radiators/ufh_loops is u8
 * version, u8 manifold count, then per manifold u8 id, u8 loops, (version 2:
 * u8 points,) and per point u16 ref flow l/h, u32 time, loops x u16 0.1 l/min.
 * Version 1 had one point per manifold.
 */
export function applyUfhLoops(radiators: RadiatorsData, blob: Buffer): void {
  if (blob.length < 2) return
  const version = blob[0]
  if (version !== 1 && version !== 2) return
  let at = 2
  for (let i = 0; i < blob[1]; i++) {
    const header = version === 1 ? 2 : 3
    if (at + header > blob.length) break
    const id = blob[at]
    const loops = blob[at + 1]
    const points = version === 1 ? 1 : blob[at + 2]
    const pointSize = 2 + 4 + loops * 2
    at += header
    if (at + pointSize * points > blob.length) break
    const r = radiators.radiators.find(x => x.radiatorId === id)
    const usable = r !== undefined && isUfhManifold(r) && loops > 0 && loops <= UFH_MAX_LOOPS
    for (let p = 0; p < points; p++, at += pointSize) {
      if (!usable) continue
      const ref = blob.readUInt16LE(at)
      const ts = blob.readUInt32LE(at + 2)
      const flows = Array.from({ length: loops }, (_, k) => blob.readUInt16LE(at + 6 + k * 2))
      if (ref > 0) addUfhPoint(r, flows, ref, ts)
    }
  }
}

/** Everything the firmware kept in NVS that this server keeps in its config store. */
export function readFirmwareConfig(entries: NvsEntry[]): FirmwareConfig {
  const get = (ns: string, key: string): NvsValue | undefined => entries.find(e => e.namespace === ns && e.key === key)?.value
  const blob = (ns: string, key: string): Buffer | undefined => {
    const v = get(ns, key)
    return Buffer.isBuffer(v) ? v : undefined
  }
  const numOf = (ns: string, key: string): number | undefined => {
    const v = get(ns, key)
    return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : undefined
  }
  const strOf = (ns: string, key: string): string | undefined => {
    const v = get(ns, key)
    return typeof v === 'string' ? v : undefined
  }

  const out: FirmwareConfig = {}
  const nodes = blob('matter_nodes', 'node_list')
  const nodeCurrent = numOf('matter_nodes', 'current_id')
  if (nodes) out.nodes = decodeNodes(nodes, nodeCurrent)
  else if (nodeCurrent !== undefined) out.nodes = { nextNodeId: nodeCurrent + 1, nodes: [] }
  const rooms = blob('rooms', 'room_list')
  if (rooms) out.rooms = decodeRooms(rooms, numOf('rooms', 'current_id'))
  const roomUfh = blob('rooms', 'room_ufh')
  if (out.rooms && roomUfh) applyRoomUfh(out.rooms, roomUfh)
  const radiators = blob('radiators', 'radiator_list')
  if (radiators) out.radiators = decodeRadiators(radiators, numOf('radiators', 'current_id'))
  const ufhLoops = blob('radiators', 'ufh_loops')
  if (out.radiators && ufhLoops) applyUfhLoops(out.radiators, ufhLoops)
  const home = blob('home_manager', 'home')
  if (home) out.home = decodeHome(home)

  if (strOf('mqtt', 'url') !== undefined) {
    out.mqtt = { url: strOf('mqtt', 'url') ?? '', username: strOf('mqtt', 'username') ?? '', password: strOf('mqtt', 'password') ?? '' }
  }
  const emon: Partial<EmoncmsSettings> = {}
  const enabled = numOf('emoncms', 'enabled')
  if (enabled !== undefined) emon.enabled = enabled !== 0
  for (const k of ['base_url', 'api_key', 'node'] as const) {
    const v = strOf('emoncms', k)
    if (v !== undefined) emon[k] = v
  }
  const interval = numOf('emoncms', 'interval_s')
  if (interval !== undefined) emon.interval_s = interval
  if (Object.keys(emon).length) out.emoncms = emon
  const zone = strOf('time', 'zone')
  const ntp = strOf('time', 'ntp')
  if (zone !== undefined || ntp !== undefined) out.time = { ...(zone ? { zone } : {}), ...(ntp ? { ntp_server: ntp } : {}) }

  const mhp: Partial<MyHeatPumpSettings> = {}
  const mhpEnabled = numOf('myheatpump', 'enabled')
  if (mhpEnabled !== undefined) mhp.enabled = mhpEnabled !== 0
  for (const k of ['base_url', 'api_key'] as const) {
    const v = strOf('myheatpump', k)
    if (v !== undefined) mhp[k] = v
  }
  const mhpInterval = numOf('myheatpump', 'interval_s')
  if (mhpInterval !== undefined) mhp.interval_s = mhpInterval
  if (Object.keys(mhp).length) out.myheatpump = mhp
  return out
}
