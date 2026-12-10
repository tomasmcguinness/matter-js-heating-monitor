// Composition root: builds every service once and wires them together (the
// role app_main() played on the firmware). The API layer, MCP server and import
// tools all receive this object.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HeatingConfig } from './config.js'
import { KIND_HOME, KIND_RADIATOR, KIND_ROOM, createStorage, type SeriesKind, type Storage } from './storage/index.js'
import { NodeRegistry } from './domain/nodes.js'
import { RadiatorRegistry, RoomRegistry } from './domain/rooms.js'
import { CommodityPriceReadings, HeatPumpReadings, HomeState } from './domain/home.js'
import { Heating } from './domain/heating.js'
import { HistoryLogger, HistoryTotals } from './domain/history.js'
import { Comfort } from './domain/comfort.js'
import { HeatBalance } from './domain/balance.js'
import { SubscriptionLog, SUBLOG_BOOT } from './domain/subscriptionLog.js'
import { TimeSettingsStore } from './domain/timeSettings.js'
import { MatterController } from './matter/controller.js'
import { MqttService } from './services/mqtt.js'
import { EmoncmsUploader } from './services/emoncms.js'
import { MyHeatPumpPusher } from './services/myheatpump.js'
import { InfluxDbExporter, homeLiveFields, radiatorLiveFields, roomLiveFields, type LiveFields } from './services/influxdb.js'
import { isUfhManifold } from './domain/ufh.js'
import { WeatherService } from './services/weather.js'
import { MdnsResponder } from './net/mdnsResponder.js'
import { log } from './util/log.js'

const repoRoot = path.resolve(import.meta.dirname, '..', '..')

/** The server's package version, reported as the firmware version. */
export const VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(path.join(repoRoot, 'server', 'package.json'), 'utf8')) as { version: string }).version
  } catch {
    return '0.0.0'
  }
})()

/** heating_monitor_<12 hex>: the firmware used its Ethernet MAC; here a hash of the host name. */
export function defaultDeviceId(): string {
  return `heating_monitor_${createHash('sha256').update(os.hostname()).digest('hex').slice(0, 12)}`
}

export class Monitor {
  readonly storage: Storage
  readonly nodes: NodeRegistry
  readonly rooms: RoomRegistry
  readonly radiators: RadiatorRegistry
  readonly home: HomeState
  readonly heatPump = new HeatPumpReadings()
  readonly prices = new CommodityPriceReadings()
  readonly heating: Heating
  readonly history: HistoryLogger
  readonly totals: HistoryTotals
  readonly comfort: Comfort
  readonly balance: HeatBalance
  readonly sublog: SubscriptionLog
  readonly time: TimeSettingsStore
  readonly matter: MatterController
  readonly mqtt: MqttService
  readonly emoncms: EmoncmsUploader
  readonly myheatpump: MyHeatPumpPusher
  readonly influxdb: InfluxDbExporter
  readonly weather: WeatherService
  readonly mdns: MdnsResponder
  readonly startedAt = Date.now()
  /** Broadcast hook set by the WebSocket server. */
  broadcast: (msg: unknown) => void = () => {}

  constructor(
    readonly config: HeatingConfig,
    overrides: { storage?: Storage; fetch?: typeof fetch } = {},
  ) {
    this.storage = overrides.storage ?? createStorage({ driver: config.storage.driver, dataDir: config.dataDir })
    const cs = this.storage.config
    this.nodes = new NodeRegistry(cs)
    this.rooms = new RoomRegistry(cs)
    this.radiators = new RadiatorRegistry(cs)
    this.home = new HomeState(cs)
    this.heating = new Heating(this.nodes, this.rooms, this.radiators, this.home, this.heatPump, this.prices)
    this.mqtt = new MqttService(cs, config.deviceId || defaultDeviceId(), VERSION)
    this.mqtt.children = () => ({ rooms: this.rooms.all, radiators: this.radiators.all })
    this.heating.sinks = {
      broadcast: msg => this.broadcast(msg),
      publishHome: p => this.mqtt.publishHome(p),
      publishRoom: (r, p) => this.mqtt.publishRoom(r, p),
      publishRadiator: (r, p) => this.mqtt.publishRadiator(r, p),
      publishConfigPending: () => this.mqtt.publishConfigPending(),
    }
    this.history = new HistoryLogger(this.storage.history, {
      home: () => this.home.live,
      rooms: () =>
        this.rooms.all.map(r => [
          r.roomId,
          r.temperatureSensor.nodeId !== 0 ? this.rooms.live(r.roomId).currentTemperature : null,
          r.targetTemperature,
        ]),
      radiators: () =>
        this.radiators.all.map(r => {
          const l = this.radiators.live(r.radiatorId)
          return [r.radiatorId, r.flowSensor.nodeId !== 0 ? l.flowTemp : null, r.returnSensor.nodeId !== 0 ? l.returnTemp : null]
        }),
    })
    this.heating.intervals = () => ({ configured: this.history.interval, active: this.history.activeInterval })
    this.totals = new HistoryTotals(this.storage.history, this.storage.caches)
    this.comfort = new Comfort(this.storage.history, this.storage.caches, id => this.rooms.find(id)?.targetTemperature ?? null)
    this.balance = new HeatBalance(this.storage.balance)
    this.history.onSample.push((now, seconds) => this.balance.sample(this.home.live, seconds, now))
    this.sublog = new SubscriptionLog(this.storage.subscriptions)
    this.history.afterFlush.push(
      () => this.sublog.flush(),
      () => this.totals.backfill(),
      () => this.balance.flush(),
      () => this.comfort.backfill(),
    )
    this.time = new TimeSettingsStore(cs, config.timezone)
    this.emoncms = new EmoncmsUploader(cs, () => this.home.live, overrides.fetch)
    this.myheatpump = new MyHeatPumpPusher(
      cs,
      {
        home: () => this.home.live,
        rooms: () => this.rooms.all,
        radiators: () => this.radiators.all,
        roomTemperature: id => {
          const r = this.rooms.find(id)
          return r && r.temperatureSensor.nodeId !== 0 ? this.rooms.live(id).currentTemperature : null
        },
        radiatorTemperatures: id => {
          const l = this.radiators.live(id)
          return { flow: l.flowTemp, ret: l.returnTemp }
        },
      },
      overrides.fetch,
    )
    this.influxdb = new InfluxDbExporter(
      cs,
      {
        history: this.storage.history,
        flushedUntil: () => this.history.flushedUntil,
        interval: () => this.history.activeInterval,
        name: (kind, id) => (kind === KIND_ROOM ? this.rooms.find(id)?.name : this.radiators.find(id)?.name) ?? null,
        home: () => this.home.live,
        live: (kind, id) => this.liveFields(kind, id),
        weatherLocation: () => this.weather.location,
      },
      overrides.fetch,
    )
    this.weather = new WeatherService(
      cs,
      this.storage.history,
      {
        appended: () => void this.influxdb.kickWeather(),
        backfilled: date => void this.influxdb.rewindWeather(date),
      },
      overrides.fetch,
    )
    this.history.onRecord.push((now, records) => this.influxdb.record(now, records))
    this.history.afterFlush.push(async () => void this.influxdb.kick())
    this.matter = new MatterController(
      { ...config.matter, storagePath: path.join(config.dataDir, 'matter') },
      this.nodes,
      this.heating,
      this.sublog,
    )
    this.mdns = new MdnsResponder({ hostname: config.mdns.hostname, instanceName: config.name, httpPort: config.httpPort })
  }

  /** Load persisted state (no network, no timers). */
  async load(): Promise<void> {
    await this.nodes.load()
    await this.rooms.load()
    await this.radiators.load()
    await this.home.load()
    await this.mqtt.load()
    await this.emoncms.load()
    await this.myheatpump.load()
    await this.influxdb.load()
    await this.weather.load()
    await this.time.load()
    if (this.home.config.loggingIntervalSeconds) this.history.setInterval(this.home.config.loggingIntervalSeconds)
    this.heating.updateAllRoomsHeatLoss()
  }

  /** Start background work: Matter, history, MQTT, emoncms, InfluxDB, weather, mDNS. */
  async start(): Promise<void> {
    this.sublog.record(0, SUBLOG_BOOT)
    if (this.config.matter.enabled) {
      try {
        await this.matter.start()
      } catch (e) {
        log.error('monitor', `Matter controller failed to start: ${(e as Error).message}`)
      }
    } else {
      log.warn('monitor', 'Matter disabled by configuration (HEATING_MATTER=0)')
    }
    this.history.start()
    void this.totals.backfill().catch(e => log.warn('monitor', `Totals backfill failed: ${(e as Error).message}`))
    void this.comfort.backfill().catch(e => log.warn('monitor', `Comfort backfill failed: ${(e as Error).message}`))
    this.mqtt.start()
    this.emoncms.start()
    this.myheatpump.start()
    this.influxdb.start()
    this.weather.start()
    try {
      this.mdns.start()
    } catch (e) {
      log.warn('monitor', `mDNS responder failed to start: ${(e as Error).message}`)
    }
  }

  async stop(): Promise<void> {
    await this.mdns.stop()
    this.emoncms.stop()
    this.myheatpump.stop()
    this.heating.stop()
    this.weather.stop()
    await this.weather.idle()
    await this.history.stop()
    // After the last flush, so the cursor saved covers what was queued.
    await this.influxdb.stop()
    await this.mqtt.stop()
    await this.matter.stop()
  }

  /** The figures the InfluxDB export adds to a live point: what /api/home, /api/rooms and /api/radiators show. */
  private liveFields(kind: SeriesKind, id: number): LiveFields | null {
    const output = (radiatorId: number) => (this.radiators.find(radiatorId) ? this.radiators.live(radiatorId).heatOutput : null)
    if (kind === KIND_HOME) {
      const outputs = this.radiators.all.filter(r => !isUfhManifold(r)).map(r => this.radiators.live(r.radiatorId).heatOutput)
      const measured = this.rooms.all.some(r => this.rooms.live(r.roomId).heatLoss.hasMeasured)
      return homeLiveFields(this.home.live, outputs, measured)
    }
    if (kind === KIND_ROOM) {
      const room = this.rooms.find(id)
      return room ? roomLiveFields(this.rooms.live(id), room.radiatorIds.map(output)) : null
    }
    if (kind === KIND_RADIATOR) return this.radiators.find(id) ? radiatorLiveFields(this.radiators.live(id)) : null
    return null
  }
}
