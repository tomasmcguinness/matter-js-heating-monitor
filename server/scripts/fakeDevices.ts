// Simulated Matter devices for trying the heating monitor without hardware.
//
//   npm run fake-devices -w server -- [--port 5541] [--passcode 20202021] [--discriminator 3841]
//                                     [--dir <storageDir>] [--speed 10]
//
// One node, one pairing code, with an endpoint for each thing the monitor
// reads:
//   1  outdoor temperature sensor          (770)
//   2  room temperature sensor             (770)
//   3  radiator flow temperature sensor    (770)
//   4  radiator return temperature sensor  (770)
//   5  electricity meter                   (1296, Electrical Power Measurement)
//   6  heat meter                          (0xFFF10001, the custom cluster 0xFFF1FC01)
//   7  heat pump                           (777)
//   8  heat pump space-heating thermostat  (769)
//   9  hot water tank                      (1295)
//  10  electricity tariff                  (1299, Commodity Price)
//  11  outdoor humidity sensor             (775)
//  12  heat pump defrost flag              (21, Boolean State, labelled "Defrost")
//  13  UFH manifold flow temperature       (770)
//  14  UFH manifold return temperature     (770)
//
// The heat pump cycles: heating runs, an off gap, a hot-water run, and so on,
// with power, flow and temperatures following. Each heating run has a
// two-minute defrost, with the heat meter going negative. --speed compresses the cycle
// (10 = a 60-minute cycle in 6). Commission it from the Devices page with the
// printed manual code, then pick the endpoints on the Home page.

import { Environment, MutableEndpoint, ServerNode, SupportedBehaviors, VendorId } from '@matter/main'
import { ElectricalSensorEndpoint } from '@matter/main/endpoints'
import {
  ContactSensorDevice,
  ElectricalEnergyTariffDevice,
  HeatPumpDevice,
  HumiditySensorDevice,
  TemperatureSensorDevice,
  ThermostatDevice,
  WaterHeaterDevice,
} from '@matter/main/devices'
import {
  CommodityPriceServer,
  DescriptorServer,
  ElectricalPowerMeasurementServer,
  PowerTopologyServer,
  ThermostatServer,
  WaterHeaterManagementServer,
  WaterHeaterModeServer,
} from '@matter/main/behaviors'
import os from 'node:os'
import path from 'node:path'
import { HeatMeterServer } from '../src/matter/heatMeterCluster.js'

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const port = Number(arg('port', '5541'))
const passcode = Number(arg('passcode', '20202021'))
const discriminator = Number(arg('discriminator', '3841'))
const speed = Math.max(1, Number(arg('speed', '10')))
const storage = arg('dir', path.join(os.tmpdir(), `heating-fake-devices-${port}`))

const environment = Environment.default
environment.vars.set('storage.path', storage)
environment.vars.set('log.level', process.env.MATTER_LOG_LEVEL ?? 'notice')

const HeatingThermostat = ThermostatServer.with('Heating')
const Tagged = DescriptorServer.with('TagList')

/** A descriptor tag list whose label names the endpoint (the monitor's interview reads it). */
const named = (label: string) => ({ descriptor: { tagList: [{ mfgCode: null, namespaceId: 0x07, tag: 0, label }] } })

// The firmware's heat meter device type: a vendor-specific one carrying the heat-meter cluster.
const HeatMeterDevice = MutableEndpoint({
  name: 'HeatMeter',
  deviceType: 0xfff10001,
  deviceRevision: 1,
  requirements: { server: { mandatory: {}, optional: {} }, client: { mandatory: {}, optional: {} } },
  behaviors: SupportedBehaviors(HeatMeterServer, Tagged),
})

const node = await ServerNode.create({
  environment,
  id: `fake-heating-${port}`,
  network: { port },
  commissioning: { passcode, discriminator },
  productDescription: { name: 'Fake heating plant', deviceType: HeatPumpDevice.deviceType },
  basicInformation: {
    vendorName: 'Heating Monitor',
    vendorId: VendorId(0xfff1),
    productName: 'Fake Heating Plant',
    productId: 0x8001,
    serialNumber: `fake-heating-${port}`,
    nodeLabel: 'Fake Heating Plant',
  },
})

const temp = (id: string, label: string, value: number) =>
  node.add(TemperatureSensorDevice.with(Tagged), { id, ...named(label), temperatureMeasurement: { measuredValue: value, minMeasuredValue: -5000, maxMeasuredValue: 10000 } })

const outdoor = await temp('outdoor', 'Outdoor', 600)
const room = await temp('room', 'Lounge', 1950)
const radFlow = await temp('radiator-flow', 'Lounge radiator flow', 3500)
const radReturn = await temp('radiator-return', 'Lounge radiator return', 3000)

const meter = await node.add(
  ElectricalSensorEndpoint.with(Tagged, PowerTopologyServer.with('NodeTopology'), ElectricalPowerMeasurementServer.with('AlternatingCurrent')),
  {
    id: 'electricity',
    ...named('Heat pump electricity'),
    electricalPowerMeasurement: {
      powerMode: 2, // AC
      numberOfMeasurementTypes: 1,
      accuracy: [
        {
          measurementType: 5, // ActivePower
          measured: true,
          minMeasuredValue: -50_000_000,
          maxMeasuredValue: 50_000_000,
          accuracyRanges: [{ rangeMin: -50_000_000, rangeMax: 50_000_000, fixedMax: 1000 }],
        },
      ],
      voltage: 230_000,
      activeCurrent: 0,
      activePower: 0,
    },
  },
)

const heatMeter = await node.add(HeatMeterDevice, {
  id: 'heat-meter',
  ...named('Heat meter'),
  heatMeter: { flow: 0, flowTemperature: 3000, returnTemperature: 2800, power: 0 },
} as never)

await node.add(HeatPumpDevice.with(Tagged), { id: 'heat-pump', ...named('Heat pump') })

const thermostatState = {
  localTemperature: 1950,
  occupiedHeatingSetpoint: 2050,
  absMinHeatSetpointLimit: 700,
  absMaxHeatSetpointLimit: 3000,
  minHeatSetpointLimit: 700,
  maxHeatSetpointLimit: 3000,
  controlSequenceOfOperation: 2, // HeatingOnly
  systemMode: 4, // Heat
  thermostatRunningState: { heat: false },
}

const spaceHeating = await node.add(ThermostatDevice.with(HeatingThermostat, Tagged), {
  id: 'space-heating',
  ...named('Space heating'),
  thermostat: thermostatState,
} as never)

const hotWater = await node.add(
  WaterHeaterDevice.with(HeatingThermostat, WaterHeaterManagementServer, WaterHeaterModeServer, Tagged),
  {
    id: 'hot-water',
    ...named('Hot water'),
    thermostat: { ...thermostatState, localTemperature: 4500, occupiedHeatingSetpoint: 5000, absMaxHeatSetpointLimit: 6500, maxHeatSetpointLimit: 6500 },
    waterHeaterManagement: { heaterTypes: { heatPump: true }, heatDemand: {}, boostState: 0 },
    waterHeaterMode: {
      supportedModes: [
        { label: 'Off', mode: 0, modeTags: [{ value: 0x4000 }] },
        { label: 'Manual', mode: 1, modeTags: [{ value: 0x4001 }] },
        { label: 'Timed', mode: 2, modeTags: [{ value: 0x4002 }] },
      ],
      currentMode: 2,
    },
  } as never,
)

const tariff = await node.add(ElectricalEnergyTariffDevice.with(CommodityPriceServer, Tagged), {
  id: 'tariff',
  ...named('Tariff'),
  commodityPrice: {
    tariffUnit: 0, // kWh
    currency: { currency: 826, decimalPoints: 5 }, // GBP, price in 1/100000
    currentPrice: { periodStart: Math.floor(Date.now() / 1000), periodEnd: null, price: 24_500 },
  },
} as never)

const humidity = await node.add(HumiditySensorDevice.with(Tagged), {
  id: 'outdoor-humidity',
  ...named('Outdoor humidity'),
  relativeHumidityMeasurement: { measuredValue: 8500, minMeasuredValue: 0, maxMeasuredValue: 10000 },
} as never)

// On the heat pump's node, so the monitor reads it as the defrost flag.
const defrost = await node.add(ContactSensorDevice.with(Tagged), { id: 'defrost', ...named('Defrost'), booleanState: { stateValue: false } } as never)

const ufhFlow = await temp('ufh-flow', 'UFH flow', 3200)
const ufhReturn = await temp('ufh-return', 'UFH return', 2900)

await node.start()
const codes = node.state.commissioning.pairingCodes
if (!node.state.commissioning.commissioned) {
  console.log(`\nManual pairing code: ${codes.manualPairingCode}\nQR code text:        ${codes.qrPairingCode}\n`)
} else {
  console.log('\nAlready commissioned. Delete the storage directory to start fresh:', storage, '\n')
}

// ---- simulation ----------------------------------------------------------------------
// One cycle is 60 simulated minutes: heating 0-35 (defrosting 20-22), off 35-45,
// hot water 45-55, off 55-60.

const jitter = (n: number) => (Math.random() - 0.5) * n
const startedAt = Date.now()
let flowC = 30
let returnC = 28
let tankC = 45
let roomC = 19.5

setInterval(() => {
  const minute = (((Date.now() - startedAt) / 60_000) * speed) % 60
  const heating = minute < 35
  const defrosting = minute >= 20 && minute < 22
  const dhw = minute >= 45 && minute < 55
  const running = heating || dhw

  const targetFlow = heating ? 38 : dhw ? 52 : 26
  flowC += (targetFlow - flowC) * 0.15 + jitter(0.2)
  returnC += (flowC - (running ? 5 : 1) - returnC) * 0.15 + jitter(0.2)
  if (dhw) tankC = Math.min(52, tankC + 0.15)
  else tankC = Math.max(42, tankC - 0.01)
  roomC += heating ? 0.005 : -0.003

  const elecW = running ? (dhw ? 1900 : 750) + jitter(60) : 15 + jitter(4)
  const flowLph = running ? 1050 + jitter(30) : 0
  // Heat from flow and temperature difference (water: 1.163 W per l/h per K).
  // A defrost draws heat back out of the water.
  const heatW = defrosting ? -2500 + jitter(200) : running ? flowLph * 1.163 * (flowC - returnC) : 0
  const outdoorC = 6 + 2 * Math.sin((Date.now() - startedAt) / 3_600_000) + jitter(0.1)

  const c100 = (c: number) => Math.round(c * 100)
  void outdoor.set({ temperatureMeasurement: { measuredValue: c100(outdoorC) } })
  void room.set({ temperatureMeasurement: { measuredValue: c100(roomC) } })
  void radFlow.set({ temperatureMeasurement: { measuredValue: c100(heating ? flowC - 1.5 : roomC + 4) } })
  void radReturn.set({ temperatureMeasurement: { measuredValue: c100(heating ? returnC - 1 : roomC + 3) } })
  void meter.set({
    electricalPowerMeasurement: { activePower: Math.round(elecW * 1000), activeCurrent: Math.round((elecW / 230) * 1000), voltage: Math.round((230 + jitter(4)) * 1000) },
  })
  void heatMeter.set({
    heatMeter: { flow: Math.round(flowLph), flowTemperature: c100(flowC), returnTemperature: c100(returnC), power: Math.round(heatW * 1000) },
  } as never)
  void humidity.set({ relativeHumidityMeasurement: { measuredValue: Math.round(8500 + jitter(400)) } } as never)
  void defrost.set({ booleanState: { stateValue: defrosting } } as never)
  void ufhFlow.set({ temperatureMeasurement: { measuredValue: c100(heating ? flowC - 4 : roomC + 3) } })
  void ufhReturn.set({ temperatureMeasurement: { measuredValue: c100(heating ? flowC - 8 : roomC + 2.5) } })
  void spaceHeating.set({ thermostat: { localTemperature: c100(roomC), thermostatRunningState: { heat: heating } } } as never)
  void hotWater.set({
    thermostat: { localTemperature: c100(tankC), thermostatRunningState: { heat: dhw } },
    waterHeaterManagement: { heatDemand: { heatPump: dhw } },
  } as never)
}, 5000)

// The price steps every half hour, like an agile tariff.
setInterval(() => {
  void tariff.set({
    commodityPrice: { currentPrice: { periodStart: Math.floor(Date.now() / 1000), periodEnd: null, price: Math.round(15_000 + Math.random() * 20_000) } },
  } as never)
}, 1_800_000 / speed)
