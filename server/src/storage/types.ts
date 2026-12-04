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

export interface TimeSettings {
  zone: string
  ntp_server: string
}

export type SettingsKind = 'mqtt' | 'emoncms' | 'time'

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
export type SeriesKind = typeof KIND_HOME | typeof KIND_ROOM | typeof KIND_RADIATOR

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

export interface TotalsCache {
  version: number
  days: Record<string, Totals>
}

export interface CacheStore {
  getTotals(): Promise<TotalsCache | null>
  putTotals(cache: TotalsCache): Promise<void>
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
    'reserved1',
    'reserved2',
  ],
  [KIND_ROOM]: ['currentTempC100', 'reserved0', 'reserved1', 'reserved2'],
  [KIND_RADIATOR]: ['flowTempC100', 'returnTempC100', 'reserved0', 'reserved1'],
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
} as const

export const fieldCount = (kind: SeriesKind): number => FIELDS[kind].length

/** Bit i set => field i is unsigned (history_unsigned_mask). */
export const UNSIGNED_MASK: Record<SeriesKind, number> = {
  [KIND_HOME]: 0x0610,
  [KIND_ROOM]: 0,
  [KIND_RADIATOR]: 0,
}

export const nullRow = (kind: SeriesKind): null[] => new Array(fieldCount(kind)).fill(null)
