// Rooms and radiators (port of managers/room_manager.cpp and
// radiator_manager.cpp). Configuration persists to config/rooms.json and
// config/radiators.json; the live readings and derived figures are transient.
//
// Ids come from a counter that only goes up, as the firmware's NVS current_id
// did, so a deleted room's history is never adopted by a new one. The
// firmware's ids were uint8 (at most 255); here they are unbounded.

import type { RoomHeatLoss } from './calculations.js'
import type { ConfigStore, RadiatorsData, RoomsData, SensorRef, StoredRadiator, StoredRoom } from '../storage/index.js'

export interface RoomLive {
  currentTemperature: number | null
  heatLoss: RoomHeatLoss
}

export interface RadiatorLive {
  flowTemp: number | null
  returnTemp: number | null
  meanWaterTemperature: number | null
  heatOutput: number | null
}

export const emptyHeatLoss = (): RoomHeatLoss => ({
  hasPredicted: false,
  hasMeasured: false,
  predictedAtTarget: 0,
  predictedAtCurrent: 0,
  measuredPerDegree: 0,
  measuredAtTarget: 0,
  measuredAtCurrent: 0,
  difference: 0,
})

export interface RoomInput {
  name: string
  mqttName?: string
  targetTemperature: number
  heatLossPerDegree: number
  temperatureSensor: SensorRef
  radiatorIds?: number[]
}

export class RoomRegistry {
  #data: RoomsData = { nextRoomId: 1, rooms: [] }
  #live = new Map<number, RoomLive>()

  constructor(private store: ConfigStore) {}

  async load(): Promise<void> {
    const d = await this.store.getRooms()
    if (d) this.#data = { nextRoomId: d.nextRoomId ?? 1, rooms: d.rooms ?? [] }
  }

  save(): Promise<void> {
    return this.store.putRooms(this.#data)
  }

  get all(): readonly StoredRoom[] {
    return this.#data.rooms
  }

  find(id: number): StoredRoom | undefined {
    return this.#data.rooms.find(r => r.roomId === id)
  }

  live(id: number): RoomLive {
    let l = this.#live.get(id)
    if (!l) this.#live.set(id, (l = { currentTemperature: null, heatLoss: emptyHeatLoss() }))
    return l
  }

  /** The room a radiator is in: room.radiatorIds is the only link, as on the firmware. */
  roomOf(radiatorId: number): StoredRoom | undefined {
    return this.#data.rooms.find(r => r.radiatorIds.includes(radiatorId))
  }

  async add(input: RoomInput): Promise<StoredRoom> {
    const room: StoredRoom = {
      roomId: this.#data.nextRoomId++,
      name: input.name,
      mqttName: input.mqttName ?? '',
      targetTemperature: input.targetTemperature,
      heatLossPerDegree: input.heatLossPerDegree,
      temperatureSensor: { ...input.temperatureSensor },
      radiatorIds: [...(input.radiatorIds ?? [])],
    }
    this.#data.rooms.push(room)
    await this.save()
    return room
  }

  /** mqttName undefined leaves it as it is (update_room with a NULL mqtt_name). */
  async update(id: number, input: RoomInput): Promise<StoredRoom | undefined> {
    const room = this.find(id)
    if (!room) return undefined
    room.name = input.name
    if (input.mqttName !== undefined) room.mqttName = input.mqttName
    room.targetTemperature = input.targetTemperature
    room.heatLossPerDegree = input.heatLossPerDegree
    room.temperatureSensor = { ...input.temperatureSensor }
    room.radiatorIds = [...(input.radiatorIds ?? [])]
    await this.save()
    return room
  }

  async remove(id: number): Promise<StoredRoom | undefined> {
    const room = this.find(id)
    if (!room) return undefined
    this.#data.rooms = this.#data.rooms.filter(r => r !== room)
    this.#live.delete(id)
    await this.save()
    return room
  }

  /** POST /api/reset: forget every room (the id counter restarts, as erasing the NVS namespace did). */
  async reset(): Promise<void> {
    this.#data = { nextRoomId: 1, rooms: [] }
    this.#live.clear()
    await this.save()
  }

  async replaceAll(data: RoomsData): Promise<void> {
    this.#data = data
    this.#live.clear()
    await this.save()
  }
}

export interface RadiatorInput {
  name: string
  mqttName: string
  type: number
  output: number
  flowSensor: SensorRef
  returnSensor: SensorRef
}

export class RadiatorRegistry {
  #data: RadiatorsData = { nextRadiatorId: 1, radiators: [] }
  #live = new Map<number, RadiatorLive>()

  constructor(private store: ConfigStore) {}

  async load(): Promise<void> {
    const d = await this.store.getRadiators()
    if (d) this.#data = { nextRadiatorId: d.nextRadiatorId ?? 1, radiators: d.radiators ?? [] }
  }

  save(): Promise<void> {
    return this.store.putRadiators(this.#data)
  }

  get all(): readonly StoredRadiator[] {
    return this.#data.radiators
  }

  find(id: number): StoredRadiator | undefined {
    return this.#data.radiators.find(r => r.radiatorId === id)
  }

  live(id: number): RadiatorLive {
    let l = this.#live.get(id)
    if (!l) this.#live.set(id, (l = { flowTemp: null, returnTemp: null, meanWaterTemperature: null, heatOutput: null }))
    return l
  }

  async add(input: RadiatorInput): Promise<StoredRadiator> {
    const r: StoredRadiator = {
      radiatorId: this.#data.nextRadiatorId++,
      name: input.name,
      mqttName: input.mqttName,
      type: input.type,
      output: input.output,
      flowSensor: { ...input.flowSensor },
      returnSensor: { ...input.returnSensor },
    }
    this.#data.radiators.push(r)
    await this.save()
    return r
  }

  async update(id: number, input: RadiatorInput): Promise<StoredRadiator | undefined> {
    const r = this.find(id)
    if (!r) return undefined
    Object.assign(r, {
      name: input.name,
      mqttName: input.mqttName,
      type: input.type,
      output: input.output,
      flowSensor: { ...input.flowSensor },
      returnSensor: { ...input.returnSensor },
    })
    await this.save()
    return r
  }

  async remove(id: number): Promise<StoredRadiator | undefined> {
    const r = this.find(id)
    if (!r) return undefined
    this.#data.radiators = this.#data.radiators.filter(x => x !== r)
    this.#live.delete(id)
    await this.save()
    return r
  }

  async reset(): Promise<void> {
    this.#data = { nextRadiatorId: 1, radiators: [] }
    this.#live.clear()
    await this.save()
  }

  async replaceAll(data: RadiatorsData): Promise<void> {
    this.#data = data
    this.#live.clear()
    await this.save()
  }
}
