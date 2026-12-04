// The home: its picked sensors and live readings (port of
// managers/home_manager.cpp), plus the transient heat pump and commodity price
// readings (heat_pump_manager.cpp, commodity_price_manager.cpp).

import type { ConfigStore, HomeConfig, SensorRef } from '../storage/index.js'

const none = (): SensorRef => ({ nodeId: 0, endpointId: 0 })

export const defaultHomeConfig = (): HomeConfig => ({
  outdoorTemperatureSensor: none(),
  electricalMeter: none(),
  heatMeter: none(),
  heatPump: none(),
  commodityPrice: none(),
  outdoorHumiditySensor: none(),
  loggingIntervalSeconds: 0,
})

/** Live home readings. Every one is nullable: null is "no reading", 0 is a reading. */
export interface HomeLive {
  /** 0.01 degC. */
  outdoorTemperature: number | null
  /** 0.01 % relative humidity, 0-10000. */
  outdoorHumidity: number | null
  /** mV, mA, mW (ElectricalPowerMeasurement units). */
  electricalVoltage: number | null
  electricalCurrent: number | null
  electricalPower: number | null
  /** Heat meter: l/h, 0.01 degC, 0.01 degC, mW. */
  heatMeterFlow: number | null
  heatMeterFlowTemperature: number | null
  heatMeterReturnTemperature: number | null
  heatMeterPower: number | null
  averageInternalTemperature: number | null
  dhwRunning: boolean | null
  heatingRunning: boolean | null
  /**
   * The heat pump's defrost flag, from its Boolean State endpoint labelled
   * "Defrost". Null for a heat pump with none, and until it reports. Not a mode:
   * a defrost happens inside a heating or hot water run.
   */
  defrosting: boolean | null
  /** x100. */
  cop: number | null
  // Totals, recomputed by updateHome().
  totalPredictedHeatLossPerDegree: number
  totalMeasuredHeatLossPerDegree: number
  totalPredictedHeatLossAtTargetTemperature: number
  totalPredictedHeatLossAtCurrentTemperature: number
  totalMeasuredHeatLossAtTargetTemperature: number
  totalMeasuredHeatLossAtCurrentTemperature: number
  radiatorCount: number
  totalRadiatorOutput: number
  /** Every radiator that is in a room has an output, so the total is complete. */
  hasTotalRadiatorOutput: boolean
  ufhManifoldCount: number
  /** Null while any manifold's output is unknown, and with no manifolds. */
  totalUfhOutput: number | null
  ufhUnassignedOutput: number | null
}

export const emptyHomeLive = (): HomeLive => ({
  outdoorTemperature: null,
  outdoorHumidity: null,
  electricalVoltage: null,
  electricalCurrent: null,
  electricalPower: null,
  heatMeterFlow: null,
  heatMeterFlowTemperature: null,
  heatMeterReturnTemperature: null,
  heatMeterPower: null,
  averageInternalTemperature: null,
  dhwRunning: null,
  heatingRunning: null,
  defrosting: null,
  cop: null,
  totalPredictedHeatLossPerDegree: 0,
  totalMeasuredHeatLossPerDegree: 0,
  totalPredictedHeatLossAtTargetTemperature: 0,
  totalPredictedHeatLossAtCurrentTemperature: 0,
  totalMeasuredHeatLossAtTargetTemperature: 0,
  totalMeasuredHeatLossAtCurrentTemperature: 0,
  radiatorCount: 0,
  totalRadiatorOutput: 0,
  hasTotalRadiatorOutput: false,
  ufhManifoldCount: 0,
  totalUfhOutput: null,
  ufhUnassignedOutput: null,
})

/**
 * home_is_defrosting: the heat pump's defrost flag, or the heat meter reading
 * negative power -- the same thing seen from the meter, and the only sign of it
 * from a heat pump with no defrost endpoint. While it lasts the heat pump draws
 * heat back out of the water: radiators and UFH give no output.
 */
export const homeIsDefrosting = (h: HomeLive): boolean => h.defrosting === true || (h.heatMeterPower !== null && h.heatMeterPower < 0)

export class HomeState {
  config: HomeConfig = defaultHomeConfig()
  live: HomeLive = emptyHomeLive()

  constructor(private store: ConfigStore) {}

  async load(): Promise<void> {
    const c = await this.store.getHome()
    if (c) this.config = { ...defaultHomeConfig(), ...c }
  }

  async save(): Promise<void> {
    await this.store.putHome(this.config)
  }

  /** Node ids the home picks, for "is this a home sensor" checks. */
  homeNodeIds(): number[] {
    const c = this.config
    return [c.outdoorTemperatureSensor, c.outdoorHumiditySensor, c.heatMeter, c.heatPump, c.electricalMeter, c.commodityPrice]
      .map(s => s.nodeId)
      .filter(n => n !== 0)
  }
}

export const is = (ref: SensorRef, nodeId: number, endpointId: number): boolean =>
  ref.nodeId !== 0 && ref.nodeId === nodeId && ref.endpointId === endpointId

// ---- heat pump ------------------------------------------------------------------

/** Water Heater Mode SupportedModes, as far as it is kept (HEAT_PUMP_MAX_MODES). */
export const HEAT_PUMP_MAX_MODES = 8

export interface HeatPumpEndpoint {
  /** ElectricalPowerMeasurement.ActivePower, mW. */
  activePower: number | null
  /** Thermostat LocalTemperature / OccupiedHeatingSetpoint, 0.01 degC. */
  localTemperature: number | null
  heatingSetpoint: number | null
  systemMode: number | null
  runningState: number | null
  heatDemand: number | null
  boostState: number | null
  waterHeaterMode: number | null
  supportedModes: { mode: number; label: string }[]
  /** BooleanState.StateValue; only the endpoint labelled "Defrost" means anything. */
  stateValue: boolean | null
}

/** The Descriptor TagList label of the heat pump's defrost flag, matched without regard to case. */
export const HEAT_PUMP_DEFROST_LABEL = 'Defrost'

const emptyHeatPump = (): HeatPumpEndpoint => ({
  activePower: null,
  localTemperature: null,
  heatingSetpoint: null,
  systemMode: null,
  runningState: null,
  heatDemand: null,
  boostState: null,
  waterHeaterMode: null,
  supportedModes: [],
  stateValue: null,
})

/** Readings from every heat pump node, picked or not; transient. */
export class HeatPumpReadings {
  #map = new Map<string, HeatPumpEndpoint>()
  find(nodeId: number, endpointId: number): HeatPumpEndpoint | undefined {
    return this.#map.get(`${nodeId}/${endpointId}`)
  }
  get(nodeId: number, endpointId: number): HeatPumpEndpoint {
    const k = `${nodeId}/${endpointId}`
    let e = this.#map.get(k)
    if (!e) this.#map.set(k, (e = emptyHeatPump()))
    return e
  }
  forgetNode(nodeId: number): void {
    for (const k of [...this.#map.keys()]) if (k.startsWith(`${nodeId}/`)) this.#map.delete(k)
  }
  /** The device's label for the current water heater mode, or null. */
  static modeLabel(e: HeatPumpEndpoint | undefined): string | null {
    if (!e || e.waterHeaterMode === null) return null
    return e.supportedModes.find(m => m.mode === e.waterHeaterMode)?.label ?? null
  }
}

// ---- commodity price -------------------------------------------------------------

export interface CommodityPriceEndpoint {
  /** 0 = kWh, 1 = kVAh. */
  tariffUnit: number | null
  currency: { currency: number; decimalPoints: number } | null
  /** Per TariffUnit, in the currency's major unit x 10^decimalPoints. Can be negative. */
  price: number | null
}

export class CommodityPriceReadings {
  #map = new Map<string, CommodityPriceEndpoint>()
  find(nodeId: number, endpointId: number): CommodityPriceEndpoint | undefined {
    return this.#map.get(`${nodeId}/${endpointId}`)
  }
  get(nodeId: number, endpointId: number): CommodityPriceEndpoint {
    const k = `${nodeId}/${endpointId}`
    let e = this.#map.get(k)
    if (!e) this.#map.set(k, (e = { tariffUnit: null, currency: null, price: null }))
    return e
  }
  forgetNode(nodeId: number): void {
    for (const k of [...this.#map.keys()]) if (k.startsWith(`${nodeId}/`)) this.#map.delete(k)
  }
}
