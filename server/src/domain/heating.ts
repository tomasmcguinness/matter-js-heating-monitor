// The live heating model: what each Matter report does to the home, its rooms
// and radiators, and what is pushed as a result. A port of attribute_data_cb,
// the forget_*_if_unsubscribed family and update_heat_pump_running in
// app_main.cpp, plus the update chain of calculations_manager.cpp.
//
// Reports arrive here already decoded (matter/controller.ts maps matter.js
// attribute changes onto the on* methods), in the units the clusters use.
//
// Deliberate differences from the firmware:
// (The firmware now matches a radiator's probes on node and endpoint too.)

import {
  averageInternal,
  copX100,
  isHeatBitSet,
  radiatorOutput,
  roomHeatLoss,
} from './calculations.js'
import { HEAT_PUMP_DEFROST_LABEL, HeatPumpReadings, homeIsDefrosting, is, type CommodityPriceReadings, type HomeState } from './home.js'
import { isUfhManifold, ufhManifoldOutput } from './ufh.js'
import {
  DEVICE_TYPE_HEAT_PUMP,
  DEVICE_TYPE_TEMPERATURE_SENSOR,
  DEVICE_TYPE_THERMOSTAT,
  DEVICE_TYPE_WATER_HEATER,
  type NodeRegistry,
} from './nodes.js'
import type { RadiatorRegistry, RoomRegistry } from './rooms.js'
import type { StoredEndpoint, StoredNode, StoredRadiator, StoredRoom } from '../storage/index.js'
import { clockIsSet, nowUnix } from '../util/time.js'
import type { HomeExtras } from './history.js'

/** Readings outside -50..100 degC (0.01 degC) are no reading: a disconnected probe reads about -80. */
export const MIN_PLAUSIBLE_TEMPERATURE = -5000
export const MAX_PLAUSIBLE_TEMPERATURE = 10000

/** A report burst shares one home push, made after the last of it. */
export const HOME_BROADCAST_DEBOUNCE_MS = 250

/**
 * The rooms sharing a UFH manifold are recalculated (and their MQTT state
 * published) at most this often from heat meter flow reports; in between only
 * the figures are brought up to date (UFH_ROOM_UPDATE_US).
 */
export const UFH_ROOM_UPDATE_MS = 30_000

/** find_defrost_endpoint: the heat pump node's endpoint named "Defrost", any case. */
export function findDefrostEndpoint(node: StoredNode | undefined): StoredEndpoint | undefined {
  return node?.endpoints.find(e => e.name !== null && e.name.toLowerCase() === HEAT_PUMP_DEFROST_LABEL.toLowerCase())
}

export type ElectricalAttr = 'voltage' | 'activeCurrent' | 'activePower'
export type HeatMeterAttr = 'flow' | 'flowTemperature' | 'returnTemperature' | 'power'

/** Where results go: the WebSocket, MQTT. Set by the composition root. */
export interface HeatingSinks {
  broadcast(msg: Record<string, unknown>): void
  publishRadiator(radiator: StoredRadiator, payload: Record<string, unknown>): void
  publishRoom(room: StoredRoom, payload: Record<string, unknown>): void
  publishHome(payload: Record<string, unknown>): void
  /** Publish the retained MQTT config topic if it has been marked pending (config_topic_publish_pending). */
  publishConfigPending(): void
}

const nullSinks: HeatingSinks = {
  broadcast: () => {},
  publishRadiator: () => {},
  publishRoom: () => {},
  publishHome: () => {},
  publishConfigPending: () => {},
}

const orNull = (present: boolean, v: number) => (present ? v : null)

export class Heating {
  sinks: HeatingSinks = nullSinks
  /** History logger intervals for the home JSON (configured, active). */
  intervals: () => { configured: number; active: number } = () => ({ configured: 5, active: 5 })
  #homeTimer: NodeJS.Timeout | undefined
  #ufhRoomsAt = 0

  constructor(
    readonly nodes: NodeRegistry,
    readonly rooms: RoomRegistry,
    readonly radiators: RadiatorRegistry,
    readonly home: HomeState,
    readonly heatPump: HeatPumpReadings,
    readonly prices: CommodityPriceReadings,
  ) {}

  stop(): void {
    clearTimeout(this.#homeTimer)
    this.#homeTimer = undefined
  }

  // ---- calculations (calculations_manager.cpp) -------------------------------------

  private get heating(): boolean {
    return this.home.live.heatingRunning === true
  }

  /** Whether the heat pump is defrosting: its flag, or the heat meter reading negative. */
  get defrosting(): boolean {
    return homeIsDefrosting(this.home.live)
  }

  private publishRadiatorState(radiator: StoredRadiator): void {
    const live = this.radiators.live(radiator.radiatorId)
    this.sinks.publishRadiator(radiator, {
      flow_temperature: live.flowTemp === null ? null : live.flowTemp / 100,
      return_temperature: live.returnTemp === null ? null : live.returnTemp / 100,
      mean_water_temperature: live.meanWaterTemperature === null ? null : live.meanWaterTemperature / 100,
      output: live.heatOutput,
    })
  }

  updateRadiatorOutputs(radiator: StoredRadiator): void {
    const live = this.radiators.live(radiator.radiatorId)

    // A UFH manifold's output is its calibrated flow times the drop across its
    // probes, worked out by updateUfhOutputs() with the rooms' shares and the
    // home's totals. Its probes still give it a mean water temperature. The rooms
    // sharing it are recalculated by the caller (updateUfhRooms).
    if (isUfhManifold(radiator)) {
      live.meanWaterTemperature = live.flowTemp !== null && live.returnTemp !== null ? Math.trunc((live.flowTemp + live.returnTemp) / 2) : null
      this.updateUfhOutputs()
      this.publishRadiatorState(radiator)
      this.updateHome()
      return
    }

    const room = this.rooms.roomOf(radiator.radiatorId)
    const r = radiatorOutput({
      flowTemp: live.flowTemp,
      returnTemp: live.returnTemp,
      roomTemp: room ? this.rooms.live(room.roomId).currentTemperature : undefined,
      ratedOutputDt50: radiator.output,
      // Nor during a defrost: the heat pump draws heat back out of the water,
      // even though the heating run's flag stays on.
      heating: this.heating && !this.defrosting,
    })
    live.meanWaterTemperature = r.meanWaterTemperature
    live.heatOutput = r.heatOutput

    this.publishRadiatorState(radiator)

    if (room) this.updateRoomHeatLoss(room)
    this.updateHome()
  }

  /**
   * update_ufh_outputs: every manifold's output, each room's UFH input from its
   * shares, and the home's UFH totals. Cheap, so it runs from every path that
   * needs a current figure.
   */
  updateUfhOutputs(): void {
    const h = this.home.live
    const heatingKnown = h.heatingRunning !== null
    const spaceHeating = h.heatingRunning === true && h.dhwRunning !== true && !this.defrosting
    let count = 0
    let allKnown = true
    let total = 0
    for (const r of this.radiators.all) {
      if (!isUfhManifold(r)) continue
      count++
      const live = this.radiators.live(r.radiatorId)
      const out = ufhManifoldOutput({
        radiator: r,
        flowTemp: live.flowTemp,
        returnTemp: live.returnTemp,
        heatMeterFlow: h.heatMeterFlow,
        heatingKnown,
        spaceHeating,
      })
      live.ufhFlowLph = out.flowLph
      live.heatOutput = out.heatOutput
      if (out.heatOutput === null) allKnown = false
      else total += out.heatOutput
    }

    // Each room's input from its shares; absent if any manifold it shares has no output.
    let assigned = 0
    for (const room of this.rooms.all) {
      const live = this.rooms.live(room.roomId)
      const shares = room.ufhShares ?? []
      let input: number | null = shares.length ? 0 : null
      for (const share of shares) {
        const manifold = this.radiators.find(share.emitterId)
        if (!manifold || !isUfhManifold(manifold)) continue
        const out = this.radiators.live(manifold.radiatorId).heatOutput
        if (out === null) {
          input = null
          break
        }
        input! += Math.floor((out * share.pct) / 100)
      }
      live.ufhInput = input === null ? null : Math.min(input, 0xffff)
      assigned += live.ufhInput ?? 0
    }

    h.ufhManifoldCount = count
    const known = allKnown && count > 0
    h.totalUfhOutput = known ? Math.min(total, 0xffff) : null
    h.ufhUnassignedOutput = known ? (total > assigned ? total - assigned : 0) : null
  }

  updateRoomHeatLoss(room: StoredRoom): void {
    // Brings this room's UFH input up to date with the heat meter and the probes.
    this.updateUfhOutputs()

    const live = this.rooms.live(room.roomId)
    live.currentTemperature = this.nodes.measuredValue(room.temperatureSensor.nodeId, room.temperatureSensor.endpointId)

    const outputs: number[] = []
    for (const id of room.radiatorIds) {
      const r = this.radiators.find(id)
      if (!r || isUfhManifold(r)) continue
      const out = this.radiators.live(id).heatOutput
      if (out !== null) outputs.push(out)
    }
    live.heatLoss = roomHeatLoss({
      outdoorTemp: this.home.live.outdoorTemperature,
      roomTemp: live.currentTemperature,
      targetTemp: room.targetTemperature,
      predictedPerDegree: room.heatLossPerDegree,
      radiatorOutputs: outputs,
      ufhInput: room.ufhShares?.length ? live.ufhInput : undefined,
    })
    const hl = live.heatLoss
    this.sinks.publishRoom(room, {
      current_temperature: live.currentTemperature === null ? null : live.currentTemperature / 100,
      predicted_heat_loss_per_degree: room.heatLossPerDegree,
      measured_heat_loss_per_degree: orNull(hl.hasMeasured, hl.measuredPerDegree),
      heat_loss_difference: orNull(hl.hasMeasured && room.heatLossPerDegree > 0, hl.difference),
    })
    this.updateHome()
  }

  /** When the outdoor temperature changes every room is affected. */
  updateAllRoomsHeatLoss(): void {
    for (const room of this.rooms.all) this.updateRoomHeatLoss(room)
    this.updateHome()
  }

  updateHome(): void {
    const h = this.home.live
    h.totalPredictedHeatLossPerDegree = 0
    h.totalMeasuredHeatLossPerDegree = 0
    h.totalPredictedHeatLossAtTargetTemperature = 0
    h.totalPredictedHeatLossAtCurrentTemperature = 0
    h.totalMeasuredHeatLossAtTargetTemperature = 0
    h.totalMeasuredHeatLossAtCurrentTemperature = 0

    const indoor: (number | null)[] = []
    for (const room of this.rooms.all) {
      const live = this.rooms.live(room.roomId)
      if (room.temperatureSensor.nodeId !== 0) indoor.push(live.currentTemperature)
      const hl = live.heatLoss
      h.totalPredictedHeatLossPerDegree += room.heatLossPerDegree
      if (hl.measuredPerDegree > 0) h.totalMeasuredHeatLossPerDegree += hl.measuredPerDegree
      h.totalPredictedHeatLossAtTargetTemperature += hl.predictedAtTarget
      h.totalPredictedHeatLossAtCurrentTemperature += hl.predictedAtCurrent
      h.totalMeasuredHeatLossAtTargetTemperature += hl.measuredAtTarget
      h.totalMeasuredHeatLossAtCurrentTemperature += hl.measuredAtCurrent
    }
    h.averageInternalTemperature = averageInternal(indoor)

    // Manifolds are counted under UFH.
    h.totalRadiatorOutput = 0
    h.radiatorCount = 0
    for (const r of this.radiators.all) {
      if (isUfhManifold(r)) continue
      const out = this.radiators.live(r.radiatorId).heatOutput
      if (out !== null) h.totalRadiatorOutput += out
      h.radiatorCount++
    }
    h.totalRadiatorOutput &= 0xffff

    // Only radiators in a room can have an output, so those are the ones the total needs.
    h.hasTotalRadiatorOutput = this.rooms.all.every(room =>
      room.radiatorIds.every(id => {
        const r = this.radiators.find(id)
        return !r || isUfhManifold(r) || this.radiators.live(id).heatOutput !== null
      }),
    )

    this.sinks.publishConfigPending()
    this.updateUfhOutputs()

    h.cop = copX100(h.heatMeterPower, h.electricalPower)

    const div = (v: number | null, d: number) => (v === null ? null : v / d)
    this.sinks.publishHome({
      heat_power: div(h.heatMeterPower, 1000),
      electrical_power: div(h.electricalPower, 1000),
      flow_temperature: div(h.heatMeterFlowTemperature, 100),
      return_temperature: div(h.heatMeterReturnTemperature, 100),
      flow_rate: h.heatMeterFlow,
      outdoor_temperature: div(h.outdoorTemperature, 100),
      average_internal_temperature: div(h.averageInternalTemperature, 100),
      cop: div(h.cop, 100),
      electrical_voltage: div(h.electricalVoltage, 1000),
      electrical_current: div(h.electricalCurrent, 1000),
      dhw_running: h.dhwRunning,
      heating_running: h.heatingRunning,
      defrosting: h.defrosting,
      total_predicted_heat_loss_per_degree: h.totalPredictedHeatLossPerDegree,
      total_measured_heat_loss_per_degree: h.totalMeasuredHeatLossPerDegree,
    })
  }

  /**
   * Heating vs hot water from the picked heat pump node: the Heat bit of
   * ThermostatRunningState on a Water Heater endpoint is hot water, on any
   * other Thermostat endpoint heating; ORed across endpoints of a kind; null
   * until one of that kind has reported.
   */
  updateHeatPumpRunning(): void {
    let heating: boolean | null = null
    let dhw: boolean | null = null
    let defrosting: boolean | null = null
    const hp = this.home.config.heatPump
    const node = hp.nodeId !== 0 ? this.nodes.find(hp.nodeId) : undefined
    // Defrost is a flag of its own, not a third mode.
    const defrost = findDefrostEndpoint(node)
    if (node && defrost) defrosting = this.heatPump.find(node.nodeId, defrost.endpointId)?.stateValue ?? null
    for (const ep of node?.endpoints ?? []) {
      const isWaterHeater = ep.deviceTypes.includes(DEVICE_TYPE_WATER_HEATER)
      if (!isWaterHeater && !ep.deviceTypes.includes(DEVICE_TYPE_THERMOSTAT)) continue
      const state = this.heatPump.find(hp.nodeId, ep.endpointId)
      if (!state || state.runningState === null) continue
      const running = isHeatBitSet(state.runningState)
      if (isWaterHeater) dhw = (dhw ?? false) || running
      else heating = (heating ?? false) || running
    }
    const wasHeating = this.heating
    const wasDhw = this.home.live.dhwRunning === true
    const wasDefrosting = this.defrosting
    this.home.live.dhwRunning = dhw
    this.home.live.heatingRunning = heating
    this.home.live.defrosting = defrosting
    const nowDefrosting = this.defrosting
    // Every radiator's output changes the moment heating or a defrost starts or stops.
    if ((heating === true) !== wasHeating || nowDefrosting !== wasDefrosting) this.recalculateAllRadiatorOutputs()
    // The manifolds are 0 W outside space heating, during hot water and during a defrost.
    if ((heating === true) !== wasHeating || (dhw === true) !== wasDhw || nowDefrosting !== wasDefrosting) this.updateUfhRooms(true)
  }

  /** recalculate_all_radiator_outputs: for a change that zeroes or restores them all at once. */
  recalculateAllRadiatorOutputs(): void {
    for (const r of this.radiators.all) {
      this.updateRadiatorOutputs(r)
      this.broadcastRadiator(r)
    }
  }

  /**
   * update_ufh_rooms: recalculate the rooms that take a share of a manifold,
   * whose input moves with the heat meter's flow, and push every manifold. At
   * most every UFH_ROOM_UPDATE_MS unless forced; in between only the figures.
   */
  updateUfhRooms(force: boolean): void {
    const now = Date.now()
    if (!force && this.#ufhRoomsAt !== 0 && now - this.#ufhRoomsAt < UFH_ROOM_UPDATE_MS) {
      this.updateUfhOutputs()
      return
    }
    this.#ufhRoomsAt = now
    for (const room of this.rooms.all) {
      if (room.ufhShares?.length || this.rooms.live(room.roomId).ufhInput !== null) this.updateRoomHeatLoss(room)
    }
    this.updateHome()
    for (const r of this.radiators.all) if (isUfhManifold(r)) this.broadcastRadiator(r)
  }

  // ---- pushes --------------------------------------------------------------------

  broadcastRadiator(r: StoredRadiator): void {
    const live = this.radiators.live(r.radiatorId)
    this.sinks.broadcast({
      channel: 'radiator',
      radiatorId: r.radiatorId,
      flowTemp: live.flowTemp,
      returnTemp: live.returnTemp,
      currentOutput: live.heatOutput,
    })
  }

  /** Recalculate the home and push the snapshot GET /api/home returns. */
  broadcastHomeState(): void {
    this.updateHome()
    this.sinks.broadcast({ ...this.buildHomeJson(), channel: 'home' })
  }

  scheduleHomeBroadcast(): void {
    if (this.#homeTimer) return
    this.#homeTimer = setTimeout(() => {
      this.#homeTimer = undefined
      this.broadcastHomeState()
    }, HOME_BROADCAST_DEBOUNCE_MS)
  }

  // ---- reports (attribute_data_cb) -----------------------------------------------

  /** Every report stamps the node as seen, once the clock is real. */
  seen(nodeId: number): void {
    if (clockIsSet()) this.nodes.live(nodeId).lastSeen = nowUnix()
  }

  onTemperature(nodeId: number, endpointId: number, raw: number | null): void {
    let value = raw
    if (value !== null && (value < MIN_PLAUSIBLE_TEMPERATURE || value > MAX_PLAUSIBLE_TEMPERATURE)) value = null
    this.nodes.liveEndpoint(nodeId, endpointId).measuredValue = value

    const hc = this.home.config
    if (is(hc.outdoorTemperatureSensor, nodeId, endpointId)) {
      this.home.live.outdoorTemperature = value
      this.updateAllRoomsHeatLoss()
      this.scheduleHomeBroadcast()
      return
    }

    let matched = false
    for (const r of this.radiators.all) {
      const isFlow = r.flowSensor.nodeId === nodeId && r.flowSensor.endpointId === endpointId
      const isReturn = r.returnSensor.nodeId === nodeId && r.returnSensor.endpointId === endpointId
      if (!isFlow && !isReturn) continue
      const live = this.radiators.live(r.radiatorId)
      const msg: Record<string, unknown> = { channel: 'radiator', radiatorId: r.radiatorId }
      if (isFlow) {
        live.flowTemp = value
        msg.flowTemp = value
      }
      if (isReturn) {
        live.returnTemp = value
        msg.returnTemp = value
      }
      this.updateRadiatorOutputs(r)
      // After the recalculation, or the push would carry the previous output.
      msg.currentOutput = live.heatOutput
      this.sinks.broadcast(msg)
      // A manifold's probes gate its output, which every room's share depends on.
      if (isUfhManifold(r)) this.updateUfhRooms(true)
      matched = true
    }
    if (matched) this.scheduleHomeBroadcast()

    for (const room of this.rooms.all) {
      if (room.temperatureSensor.nodeId !== nodeId || room.temperatureSensor.endpointId !== endpointId) continue
      this.updateRoomHeatLoss(room)
      this.sinks.broadcast({ channel: 'room', roomId: room.roomId, temperature: this.rooms.live(room.roomId).currentTemperature })
      this.scheduleHomeBroadcast()
      matched = true
    }

    // One of the heat pump's own sensors, which the Heat Pump section shows.
    if (!matched && hc.heatPump.nodeId === nodeId) this.scheduleHomeBroadcast()
  }

  onElectrical(nodeId: number, endpointId: number, attr: ElectricalAttr, value: number | null): void {
    const hc = this.home.config
    const isHomeMeter = is(hc.electricalMeter, nodeId, endpointId)
    // A heat pump is an Electrical Sensor too; its power is kept whether picked or not.
    if (attr === 'activePower' && this.nodes.hasDeviceType(nodeId, DEVICE_TYPE_HEAT_PUMP)) {
      this.heatPump.get(nodeId, endpointId).activePower = value
      if (!isHomeMeter && is(hc.heatPump, nodeId, endpointId)) this.scheduleHomeBroadcast()
    }
    if (!isHomeMeter) return
    const h = this.home.live
    if (attr === 'voltage') h.electricalVoltage = value
    else if (attr === 'activeCurrent') h.electricalCurrent = value
    else h.electricalPower = value
    this.scheduleHomeBroadcast()
  }

  onHeatMeter(nodeId: number, endpointId: number, attr: HeatMeterAttr, value: number | null): void {
    if (!is(this.home.config.heatMeter, nodeId, endpointId)) return
    const h = this.home.live
    if (attr === 'flow') {
      h.heatMeterFlow = value === null ? null : value & 0xffff
      // The manifolds' flow is scaled from this one.
      this.updateUfhRooms(false)
    } else if (attr === 'flowTemperature') h.heatMeterFlowTemperature = value
    else if (attr === 'returnTemperature') h.heatMeterReturnTemperature = value
    else {
      // The meter going negative is how a defrost shows from the meter. Only on the change.
      const was = this.defrosting
      h.heatMeterPower = value
      if (this.defrosting !== was) {
        this.recalculateAllRadiatorOutputs()
        this.updateUfhRooms(true)
      }
    }
    this.scheduleHomeBroadcast()
  }

  /**
   * RelativeHumidityMeasurement.MeasuredValue. Only the picked outdoor humidity
   * endpoint means anything; it is kept on the home, not the endpoint, since a
   * bridge can put humidity on the same endpoint as a temperature.
   */
  onHumidity(nodeId: number, endpointId: number, raw: number | null): void {
    if (!is(this.home.config.outdoorHumiditySensor, nodeId, endpointId)) return
    // 0.01 %, so 0 to 10000 by the spec. Anything else, or null, is no reading.
    this.home.live.outdoorHumidity = raw !== null && raw >= 0 && raw <= 10000 ? raw : null
    this.scheduleHomeBroadcast()
  }

  /** Thermostat / WaterHeaterManagement / WaterHeaterMode, for heat pump nodes. */
  onHeatPump(
    nodeId: number,
    endpointId: number,
    patch: Partial<Omit<ReturnType<HeatPumpReadings['get']>, 'activePower'>>,
  ): void {
    const e = this.heatPump.get(nodeId, endpointId)
    Object.assign(e, patch)
    if (this.home.config.heatPump.nodeId === nodeId) {
      this.updateHeatPumpRunning()
      this.scheduleHomeBroadcast()
    }
  }

  onCommodityPrice(
    nodeId: number,
    endpointId: number,
    patch: Partial<{ tariffUnit: number | null; currency: { currency: number; decimalPoints: number } | null; price: number | null }>,
  ): void {
    Object.assign(this.prices.get(nodeId, endpointId), patch)
    if (is(this.home.config.commodityPrice, nodeId, endpointId)) this.scheduleHomeBroadcast()
  }

  onBattery(nodeId: number, endpointId: number, patch: { percent?: number | null; voltage?: number | null }): void {
    const node = this.nodes.live(nodeId)
    const ep = this.nodes.liveEndpoint(nodeId, endpointId)
    if (patch.percent !== undefined) node.batteryPercent = ep.batteryPercent = patch.percent
    if (patch.voltage !== undefined) node.batteryVoltage = ep.batteryVoltage = patch.voltage
  }

  // ---- subscriptions ---------------------------------------------------------------

  /**
   * A node's subscription came up or went away. A reading does not outlive its
   * subscription: everything the node supplied is dropped, so history records
   * no reading, MQTT publishes null and the UI dashes.
   */
  onSubscription(nodeId: number, subscribed: boolean, pending = false): void {
    const live = this.nodes.live(nodeId)
    live.hasSubscription = subscribed
    live.pending = !subscribed && pending
    if (!subscribed) {
      this.forgetOutdoorTemperature(nodeId)
      this.forgetOutdoorHumidity(nodeId)
      this.forgetHeatPump(nodeId)
      this.prices.forgetNode(nodeId)
      this.forgetReadings(nodeId)
    }
    if (this.home.homeNodeIds().includes(nodeId)) this.broadcastHomeState()
  }

  private forgetOutdoorTemperature(nodeId: number): void {
    if (nodeId !== this.home.config.outdoorTemperatureSensor.nodeId || this.nodes.isSubscribed(nodeId)) return
    if (this.home.live.outdoorTemperature !== null) {
      this.home.live.outdoorTemperature = null
      this.updateHome()
    }
  }

  /** Nothing is derived from humidity; history and the UI just stop showing the last value. */
  private forgetOutdoorHumidity(nodeId: number): void {
    if (nodeId === 0 || nodeId !== this.home.config.outdoorHumiditySensor.nodeId || this.nodes.isSubscribed(nodeId)) return
    this.home.live.outdoorHumidity = null
  }

  private forgetHeatPump(nodeId: number): void {
    if (this.nodes.isSubscribed(nodeId)) return
    this.heatPump.forgetNode(nodeId)
    this.updateHeatPumpRunning()
  }

  /** forget_readings_if_unsubscribed */
  forgetReadings(nodeId: number): void {
    if (nodeId === 0 || this.nodes.isSubscribed(nodeId)) return
    this.nodes.clearMeasuredValues(nodeId)
    let changed = false
    const hc = this.home.config
    const h = this.home.live
    if (nodeId === hc.heatMeter.nodeId) {
      h.heatMeterFlow = h.heatMeterFlowTemperature = h.heatMeterReturnTemperature = h.heatMeterPower = null
      changed = true
    }
    if (nodeId === hc.electricalMeter.nodeId) {
      h.electricalVoltage = h.electricalCurrent = h.electricalPower = null
      changed = true
    }
    for (const r of this.radiators.all) {
      const lostFlow = r.flowSensor.nodeId === nodeId
      const lostReturn = r.returnSensor.nodeId === nodeId
      if (!lostFlow && !lostReturn) continue
      const live = this.radiators.live(r.radiatorId)
      if (lostFlow) live.flowTemp = null
      if (lostReturn) live.returnTemp = null
      this.updateRadiatorOutputs(r)
      this.broadcastRadiator(r)
      changed = true
    }
    const fedRooms = this.rooms.all.filter(r => r.temperatureSensor.nodeId === nodeId)
    if (fedRooms.length) changed = true
    if (!changed) return
    this.updateAllRoomsHeatLoss()
    for (const room of fedRooms) {
      this.sinks.broadcast({ channel: 'room', roomId: room.roomId, temperature: this.rooms.live(room.roomId).currentTemperature })
    }
    this.broadcastHomeState()
  }

  /** A node was unpaired. */
  forgetNode(nodeId: number): void {
    this.heatPump.forgetNode(nodeId)
    this.prices.forgetNode(nodeId)
  }

  // ---- views -----------------------------------------------------------------------

  /** build_home_json: the snapshot GET /api/home and the `home` channel share. */
  buildHomeJson(): Record<string, unknown> {
    const c = this.home.config
    const h = this.home.live
    const sub = (n: number) => this.nodes.subscriptionState(n)
    const { configured, active } = this.intervals()
    return {
      outdoorTemperature: h.outdoorTemperature,
      outdoorTemperatureSensorNodeId: c.outdoorTemperatureSensor.nodeId,
      outdoorTemperatureSensorEndpointId: c.outdoorTemperatureSensor.endpointId,
      outdoorTemperatureSensorSubscription: sub(c.outdoorTemperatureSensor.nodeId),
      outdoorHumidity: h.outdoorHumidity,
      outdoorHumiditySensorNodeId: c.outdoorHumiditySensor.nodeId,
      outdoorHumiditySensorEndpointId: c.outdoorHumiditySensor.endpointId,
      outdoorHumiditySensorSubscription: sub(c.outdoorHumiditySensor.nodeId),
      electricalMeterNodeId: c.electricalMeter.nodeId,
      electricalMeterEndpointId: c.electricalMeter.endpointId,
      electricalMeterSubscription: sub(c.electricalMeter.nodeId),
      heatMeterNodeId: c.heatMeter.nodeId,
      heatMeterEndpointId: c.heatMeter.endpointId,
      heatMeterSubscription: sub(c.heatMeter.nodeId),
      heatPumpNodeId: c.heatPump.nodeId,
      heatPumpEndpointId: c.heatPump.endpointId,
      heatPumpSubscription: sub(c.heatPump.nodeId),
      heatPump: this.heatPumpJson(),
      commodityPriceNodeId: c.commodityPrice.nodeId,
      commodityPriceEndpointId: c.commodityPrice.endpointId,
      commodityPriceSubscription: sub(c.commodityPrice.nodeId),
      commodityPrice: this.commodityPriceJson(),
      loggingIntervalSeconds: configured,
      loggingIntervalActiveSeconds: active,
      electricalVoltage: h.electricalVoltage,
      electricalCurrent: h.electricalCurrent,
      electricalPower: h.electricalPower,
      heatMeterFlowRate: h.heatMeterFlow,
      heatMeterFlowTemperature: h.heatMeterFlowTemperature,
      heatMeterReturnTemperature: h.heatMeterReturnTemperature,
      heatMeterPower: h.heatMeterPower,
      cop: h.cop,
      averageInternalTemperature: h.averageInternalTemperature,
      heatingRunning: h.heatingRunning,
      dhwRunning: h.dhwRunning,
      defrosting: h.defrosting,
      // The firmware counts home days on the card still in the old record
      // layout. JSON days are read at any width, so none ever need converting.
      historyNeedsConversion: 0,
      totalPredictedHeatLoss: h.totalPredictedHeatLossPerDegree,
      totalMeasuredHeatLoss: h.totalMeasuredHeatLossPerDegree,
      predictedHeatLossAtCurrentTemperature: h.totalPredictedHeatLossAtCurrentTemperature,
      measuredHeatLossAtCurrentTemperature: h.totalMeasuredHeatLossAtCurrentTemperature,
      radiatorCount: h.radiatorCount,
      totalRadiatorOutput: h.totalRadiatorOutput,
      ufhManifoldCount: h.ufhManifoldCount,
      totalUfhOutput: h.totalUfhOutput,
      ufhUnassignedOutput: h.ufhUnassignedOutput,
    }
  }

  private commodityPriceJson(): Record<string, unknown> | null {
    const c = this.home.config.commodityPrice
    const r = this.prices.find(c.nodeId, c.endpointId)
    if (!r || r.price === null || r.currency === null) return null
    return { price: r.price, decimalPoints: r.currency.decimalPoints, currency: r.currency.currency, tariffUnit: r.tariffUnit }
  }

  /**
   * The heat pump's and price's readings the home history record keeps (this
   * port only): the setpoint of its space heating Thermostat, its Water
   * Heater's setpoint, tank temperature and heat demand (the first endpoint of
   * each kind with a reading), its own power and the picked price.
   */
  homeExtras(): HomeExtras {
    const x: HomeExtras = {}
    const hp = this.home.config.heatPump
    const node = hp.nodeId !== 0 ? this.nodes.find(hp.nodeId) : undefined
    if (node) {
      x.heatPumpPower = this.heatPump.find(node.nodeId, hp.endpointId)?.activePower ?? null
      for (const ep of node.endpoints) {
        const isWaterHeater = ep.deviceTypes.includes(DEVICE_TYPE_WATER_HEATER)
        if (!isWaterHeater && !ep.deviceTypes.includes(DEVICE_TYPE_THERMOSTAT)) continue
        const s = this.heatPump.find(node.nodeId, ep.endpointId)
        if (!s) continue
        if (isWaterHeater) {
          x.dhwSetpoint ??= s.heatingSetpoint
          x.dhwTemperature ??= s.localTemperature
          x.dhwHeatDemand ??= s.heatDemand
        } else {
          x.heatingSetpoint ??= s.heatingSetpoint
        }
      }
    }
    const c = this.home.config.commodityPrice
    const p = this.prices.find(c.nodeId, c.endpointId)
    if (p && p.price !== null && p.currency !== null) x.priceE4 = Math.round(p.price * 10 ** (4 - p.currency.decimalPoints))
    return x
  }

  private heatPumpJson(): Record<string, unknown> | null {
    const hp = this.home.config.heatPump
    const node = hp.nodeId !== 0 ? this.nodes.find(hp.nodeId) : undefined
    if (!node) return null
    const self = this.heatPump.find(node.nodeId, hp.endpointId)
    // Only for a heat pump with a defrost endpoint, so one that cannot report it has no Defrost card.
    const defrost = findDefrostEndpoint(node) ? { defrosting: this.home.live.defrosting } : {}
    const temperatures: Record<string, unknown>[] = []
    const zones: Record<string, unknown>[] = []
    for (const ep of node.endpoints) {
      const isWaterHeater = ep.deviceTypes.includes(DEVICE_TYPE_WATER_HEATER)
      if (ep.deviceTypes.includes(DEVICE_TYPE_TEMPERATURE_SENSOR)) {
        temperatures.push({
          endpointId: ep.endpointId,
          name: ep.name,
          temperature: this.nodes.measuredValue(node.nodeId, ep.endpointId),
        })
      } else if (isWaterHeater || ep.deviceTypes.includes(DEVICE_TYPE_THERMOSTAT)) {
        const s = this.heatPump.find(node.nodeId, ep.endpointId)
        const zone: Record<string, unknown> = {
          endpointId: ep.endpointId,
          name: ep.name,
          waterHeater: isWaterHeater,
          localTemperature: s?.localTemperature ?? null,
          heatingSetpoint: s?.heatingSetpoint ?? null,
          systemMode: s?.systemMode ?? null,
          runningState: s?.runningState ?? null,
        }
        if (isWaterHeater) {
          zone.heatDemand = s?.heatDemand ?? null
          zone.boostState = s?.boostState ?? null
          zone.waterHeaterMode = s?.waterHeaterMode ?? null
          zone.waterHeaterModeLabel = HeatPumpReadings.modeLabel(s)
        }
        zones.push(zone)
      }
    }
    return { power: self?.activePower ?? null, ...defrost, temperatures, zones }
  }
}
