// Storage interfaces: the single seam between the heating monitor's domain
// logic and persistence. Domain code only talks to these interfaces, never to
// the filesystem, so the JSON-file implementation (storage/json) can be swapped
// for a database by writing another `Storage` and returning it from
// `createStorage()` in storage/index.ts.
//
// The firmware kept configuration in NVS blobs and history on an SD card in
// fixed-width binary day files (storage/history_format.h). The shapes here keep
// the firmware's semantics -- per-day series of fixed slots, null for "no
// reading" -- without its byte layout.

// ---- configuration (was NVS) -------------------------------------------------

export const POWER_SOURCE_UNKNOWN = 0
export const POWER_SOURCE_WIRED = 1
export const POWER_SOURCE_BATTERY = 2

export interface StoredEndpoint {
  endpointId: number
  name: string | null
  powerSource: number
  deviceTypes: number[]
}

/** A paired Matter node (firmware matter_node_t, persisted part). */
export interface StoredNode {
  nodeId: number
  isIcd: boolean
  vendorName: string | null
  productName: string | null
  /** User-given name (PUT /api/nodes/:id/update). */
  name: string | null
  /** BasicInformation.NodeLabel. */
  label: string | null
  powerSource: number
  /** ThreadNetworkDiagnostics.ExtAddress, 0 when unknown. */
  extAddress: number
  endpoints: StoredEndpoint[]
}

export interface NodesData {
  /** Next Matter node id to assign (firmware NVS matter_nodes/current_id + 1; starts at 10000). */
  nextNodeId: number
  nodes: StoredNode[]
}

export interface SensorRef {
  nodeId: number
  endpointId: number
}

export interface StoredRoom {
  roomId: number
  name: string
  mqttName: string
  /** 0.01 degC. */
  targetTemperature: number
  /** Survey (predicted) heat loss, W/degC. */
  heatLossPerDegree: number
  temperatureSensor: SensorRef
  radiatorIds: number[]
  /** Percentages of UFH manifolds' output this room takes (firmware NVS rooms/room_ufh). */
  ufhShares?: UfhShare[]
}

export interface UfhShare {
  /** The manifold: a radiator record of type EMITTER_TYPE_UFH_MANIFOLD. */
  emitterId: number
  /** Whole percent, 1 to 100. */
  pct: number
}

export interface RoomsData {
  nextRoomId: number
  rooms: StoredRoom[]
}

export interface StoredRadiator {
  radiatorId: number
  name: string
  mqttName: string
  type: number
  /** Rated output at dT 50, W. */
  output: number
  flowSensor: SensorRef
  returnSensor: SensorRef
  /**
   * UFH manifolds only: the calibration points, sorted by refFlowLph, every one
   * with ufhLoopCount loops (firmware NVS radiators/ufh_loops).
   */
  ufhLoopCount?: number
  ufhPoints?: UfhPoint[]
}

/** One manifold calibration point (firmware ufh_point_t). */
export interface UfhPoint {
  /** The heat meter's flow when the loops were read, l/h. */
  refFlowLph: number
  /** When, unix seconds; 0 if the clock was not set. */
  calibratedAt: number
  /** Each loop's flow, 0.1 l/min. */
  loopFlowDlpm: number[]
}

export interface RadiatorsData {
  nextRadiatorId: number
  radiators: StoredRadiator[]
}

/** The home's picks (firmware home_manager NVS blob). A node id of 0 means "none". */
export interface HomeConfig {
  outdoorTemperatureSensor: SensorRef
  electricalMeter: SensorRef
  heatMeter: SensorRef
  heatPump: SensorRef
  commodityPrice: SensorRef
  /** The Humidity Sensor (775) endpoint read as the outdoor humidity. */
  outdoorHumiditySensor: SensorRef
  /** History sampling interval in seconds; 0 = default. */
  loggingIntervalSeconds: number
}

export interface MqttSettings {
  url: string
  username: string
  password: string
}

export interface EmoncmsSettings {
  enabled: boolean
  base_url: string
  api_key: string
  node: string
  interval_s: number
}

export interface MyHeatPumpSettings {
  enabled: boolean
  /** e.g. http://192.168.1.20:5080; /api/status is appended. Empty means not pushing. */
  base_url: string
  /** Sent as X-Api-Key, only when set. Never logged or returned. */
  api_key: string
  interval_s: number
}

/** The InfluxDB export (no firmware counterpart). Written with the v2 write API. */
export interface InfluxDbSettings {
  enabled: boolean
  /** e.g. http://localhost:8086; /api/v2/write is appended. */
  url: string
  /** Empty for InfluxDB 1.8 and 3, which ignore it. */
  org: string
  /** For InfluxDB 1.8, database/retention-policy. */
  bucket: string
  /** Sent as `Authorization: Token <token>` when set. Never logged or returned. */
  token: string
}

/** How far the InfluxDB export has got: every sample at or before `exportedUntil` has been written. */
export interface InfluxDbCursor {
  exportedUntil: number
  /** The same for the weather series, which arrives late and is backfilled on its own. */
  weatherExportedUntil?: number
}

/** Weather from Open-Meteo (no firmware counterpart). */
export interface WeatherSettings {
  enabled: boolean
  /** Degrees; null until set. */
  latitude: number | null
  longitude: number | null
}

export interface TimeSettings {
  zone: string
  ntp_server: string
}

export type SettingsKind =
  | 'mqtt'
  | 'emoncms'
  | 'time'
  | 'myheatpump'
  | 'influxdb'
  | 'influxdb-cursor'
  | 'weather'
  // The 3D house page (no firmware counterpart): a heatlossdb home export, and how its scanned rooms
  // and mock radiator places link to this monitor's rooms and radiators.
  | 'floorplan'
  | 'floorplan-map'

export interface ConfigStore {
  getNodes(): Promise<NodesData | null>
  putNodes(data: NodesData): Promise<void>
  getRooms(): Promise<RoomsData | null>
  putRooms(data: RoomsData): Promise<void>
  getRadiators(): Promise<RadiatorsData | null>
  putRadiators(data: RadiatorsData): Promise<void>
  getHome(): Promise<HomeConfig | null>
  putHome(data: HomeConfig): Promise<void>
  getSettings<T>(kind: SettingsKind): Promise<T | null>
  putSettings(kind: SettingsKind, value: unknown): Promise<void>
}

// ---- history (was the SD card) -----------------------------------------------

/** Firmware sensor_kind_t values; carried into the API's `kind`. */
export const KIND_HOME = 5
export const KIND_ROOM = 6
export const KIND_RADIATOR = 7
/** Weather and sun position from Open-Meteo (no firmware counterpart); id 0. */
export const KIND_WEATHER = 8
export type SeriesKind = typeof KIND_HOME | typeof KIND_ROOM | typeof KIND_RADIATOR | typeof KIND_WEATHER

/** One series' day: the slot grid and its rows. Slot i is at baseTs + i * interval. */
export interface SeriesDay {
  kind: SeriesKind
  interval: number
  /** Unix second of the local midnight the day starts at. */
  baseTs: number
  /** One row per slot, every row `fieldCount(kind)` long; null = no reading. */
  rows: (number | null)[][]
}

export interface SeriesHeader {
  kind: SeriesKind
  interval: number
  baseTs: number
}

/** Instance id: 0 for the home, the room or radiator id otherwise. */
export interface HistoryStore {
  /**
   * Append samples to a day. A day that does not exist yet is created with
   * `header`; one that exists keeps its own header, and each sample is placed by
   * its timestamp against that header (slot = (ts - baseTs) / interval), so a
   * mid-day interval or time zone change cannot break the slot arithmetic.
   * Slots between the day's end and a sample are padded with null rows, as the
   * firmware padded with sentinels; samples before the day's end are ignored.
   */
  appendSamples(kind: SeriesKind, id: number, date: string, header: SeriesHeader, samples: { ts: number; row: (number | null)[] }[]): Promise<void>
  /** Replace a whole day (importer). */
  putDay(id: number, date: string, day: SeriesDay): Promise<void>
  readDay(kind: SeriesKind, id: number, date: string): Promise<SeriesDay | null>
  /** Local dates with data, ascending. */
  listDates(kind: SeriesKind, id: number): Promise<string[]>
  /** Ids of every room or radiator with any history, ascending. */
  listIds(kind: SeriesKind): Promise<number[]>
}

/** Heat and electrical energy in watt-seconds (firmware energy_pair_t). */
export interface EnergyPair {
  heatWs: number
  elecWs: number
}

/** firmware history_totals_t. */
export interface Totals {
  overall: EnergyPair
  heating: EnergyPair
  hotWater: EnergyPair
}

/**
 * What defrosting used over a stretch of the home series (firmware
 * history_defrost_t). Part of the Totals, never in addition to them. While
 * knownSlots is 0 the figures are unknown (no slot recorded the flag), not zero.
 */
export interface DefrostTotals {
  knownSlots: number
  defrostSlots: number
  seconds: number
  /** Defrosts: a flagged slot after an unflagged one. */
  events: number
  /** The last known slot's flag, so one defrost over several slots is one event. Not carried across days. */
  inDefrost: boolean
  heatWs: number
  elecWs: number
}

export interface TotalsCache {
  version: number
  days: Record<string, Totals & { defrost?: DefrostTotals }>
}

/** One room's time at target for a day (firmware comfort_record_t). */
export interface ComfortSplit {
  underS: number
  onS: number
  overS: number
  /** Sum of (temperature - target) in 0.01 degC x seconds over the counted slots. */
  offsetCs: number
}

export interface ComfortRecord {
  roomId: number
  date: string
  /** Some slots were judged against the room's current target. */
  targetEstimated: boolean
  /** The home day could be read, so `heating` means something. */
  heatingKnown: boolean
  all: ComfortSplit
  heating: ComfortSplit
}

export interface ComfortCache {
  version: number
  /** Completed days summarised; each holds a record per room with a file that day. */
  days: Record<string, ComfortRecord[]>
}

export interface CacheStore {
  getTotals(): Promise<TotalsCache | null>
  putTotals(cache: TotalsCache): Promise<void>
  getComfort(): Promise<ComfortCache | null>
  putComfort(cache: ComfortCache): Promise<void>
}

/** One completed heat balance bucket (firmware hb_record_t). Energies in Wh. */
export interface BalanceRecord {
  start: number
  countedSeconds: number
  unknownSeconds: number
  heatMeterWh: number
  radiatorsWh: number
  ufhWh: number
}

export interface BalanceDay {
  /** 600 today; 3600 for the firmware's few hourly version 1 days. */
  bucketSeconds: number
  buckets: BalanceRecord[]
}

/** The heat balance, one file per local day (firmware /sdcard/balance/<date>). */
export interface BalanceStore {
  /** Append a bucket to its day; a day with another bucket length is not appended to. */
  append(date: string, bucketSeconds: number, record: BalanceRecord): Promise<void>
  /** Replace a whole day (importer). */
  putDay(date: string, day: BalanceDay): Promise<void>
  readDay(date: string): Promise<BalanceDay | null>
}

/** Subscription log event (firmware sublog_record_t). */
export interface SubscriptionEvent {
  ts: number
  event: number
  nodeId: number
  error: number
  /** Decoded error text (the firmware decoded CHIP error codes at read time). */
  errorText?: string
}

export interface SubscriptionLogStore {
  append(date: string, events: SubscriptionEvent[]): Promise<void>
  read(date: string): Promise<SubscriptionEvent[] | null>
}

export interface StoredItem {
  name: string
  size: number
}

export interface Storage {
  config: ConfigStore
  history: HistoryStore
  caches: CacheStore
  subscriptions: SubscriptionLogStore
  balance: BalanceStore
  /** Where data lives, for logs and the status page. */
  describe(): string
  /** Filesystem stats for the status page, when the backend has any. */
  stats(): Promise<{ totalBytes: number | null; freeBytes: number | null }>
  list(filter?: { prefix?: string; limit?: number }): Promise<StoredItem[]>
  /** Delete everything (factory reset). */
  wipe(): Promise<void>
}

// ---- record layout (firmware history_format.h) --------------------------------

/** Column names per kind, in record order (history_api.c field_names_for). Append; never reorder. */
export const FIELDS: Record<SeriesKind, readonly string[]> = {
  [KIND_HOME]: [
    'heatPowerW',
    'elecPowerW',
    'flowTempC100',
    'returnTempC100',
    'flowLph',
    'outdoorTempC100',
    'averageInternalTempC100',
    'copX100',
    'dhwRunning',
    'elecVoltageDv',
    'elecCurrentCa',
    'heatingRunning',
    'outdoorHumidityC100',
    'reserved2',
    // Firmware history version 3 appended these. Days recorded before have only
    // the 14 above, and read back with them null: defrost unknown, not "not defrosting".
    'defrosting',
    'reserved3',
    'reserved4',
    'reserved5',
    'reserved6',
    'reserved7',
    // This port only, after the firmware's columns so its reserved ones stay
    // free (README, "Differences from the firmware"). Days recorded before read
    // back with them null.
    'heatingSetpointC100',
    'dhwSetpointC100',
    'dhwTempC100',
    'dhwHeatDemand',
    'heatPumpPowerW',
    'priceE4',
  ],
  // This port only: the fifth column.
  [KIND_ROOM]: ['currentTempC100', 'reserved0', 'targetTempC100', 'reserved2', 'ufhInputW'],
  [KIND_RADIATOR]: ['flowTempC100', 'returnTempC100', 'reserved0', 'reserved1', 'ufhFlowLph'],
  [KIND_WEATHER]: [
    'tempC100',
    'humidityC100',
    'windSpeedDms',
    'windGustDms',
    'windDirDeg',
    'cloudCoverPct',
    'shortwaveWm2',
    'directWm2',
    'diffuseWm2',
    'precipDmm',
    'pressureDhPa',
    'sunElevationC100',
    'sunAzimuthC100',
    'isDay',
    'reserved0',
    'reserved1',
  ],
}

/** rec_home_t field positions. */
export const H = {
  heatPowerW: 0,
  elecPowerW: 1,
  flowTempC100: 2,
  returnTempC100: 3,
  flowLph: 4,
  outdoorTempC100: 5,
  averageInternalTempC100: 6,
  copX100: 7,
  dhwRunning: 8,
  elecVoltageDv: 9,
  elecCurrentCa: 10,
  heatingRunning: 11,
  outdoorHumidityC100: 12,
  defrosting: 14,
  /** The heat pump's space heating Thermostat OccupiedHeatingSetpoint, 0.01 degC. */
  heatingSetpointC100: 20,
  /** Its Water Heater's OccupiedHeatingSetpoint and LocalTemperature (the tank), 0.01 degC. */
  dhwSetpointC100: 21,
  dhwTempC100: 22,
  /** WaterHeaterManagement HeatDemand: a WaterHeaterHeatSourceBitmap (1, 2 immersion; 4 heat pump; 8 boiler; 16 other). */
  dhwHeatDemand: 23,
  /** The heat pump's own ActivePower, W. */
  heatPumpPowerW: 24,
  /** The picked commodity price per tariff unit (kWh), in 0.0001 of the currency. Can be negative. */
  priceE4: 25,
} as const

/** Weather record field positions. Radiation is the mean, and precipitation the sum, over the slot before the time. */
export const W = {
  tempC100: 0,
  humidityC100: 1,
  /** 0.1 m/s at 10 m. */
  windSpeedDms: 2,
  windGustDms: 3,
  /** Degrees, where the wind comes from. */
  windDirDeg: 4,
  cloudCoverPct: 5,
  /** Global horizontal irradiance, W/m2. */
  shortwaveWm2: 6,
  directWm2: 7,
  diffuseWm2: 8,
  /** 0.1 mm over the slot. */
  precipDmm: 9,
  /** Mean sea level pressure, 0.1 hPa. */
  pressureDhPa: 10,
  /** Worked out locally (domain/sun.ts). */
  sunElevationC100: 11,
  sunAzimuthC100: 12,
  isDay: 13,
} as const

/** rec_room_t field positions. */
export const R = {
  currentTempC100: 0,
  targetTempC100: 2,
  /** The room's share of the UFH manifolds' output, W; null with no shares or one unknown. */
  ufhInputW: 4,
} as const

/** Radiator record field positions. */
export const RAD = {
  flowTempC100: 0,
  returnTempC100: 1,
  /** A UFH manifold's calibrated flow, l/h; null for a radiator. */
  ufhFlowLph: 4,
} as const

export const fieldCount = (kind: SeriesKind): number => FIELDS[kind].length

/** Bit i set => field i is unsigned (history_unsigned_mask). */
export const UNSIGNED_MASK: Record<SeriesKind, number> = {
  [KIND_HOME]: 0x0610,
  [KIND_ROOM]: 0,
  [KIND_RADIATOR]: 0,
  [KIND_WEATHER]: 0x0234,
}

export const nullRow = (kind: SeriesKind): null[] => new Array(fieldCount(kind)).fill(null)
