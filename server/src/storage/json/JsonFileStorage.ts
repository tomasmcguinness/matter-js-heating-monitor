// JSON-file implementation of the Storage interfaces.
//
// Layout under <dataDir>:
//   config/nodes.json, rooms.json, radiators.json, home.json   (was NVS blobs)
//   config/settings-<mqtt|emoncms|time|myheatpump|influxdb|influxdb-cursor|weather|floorplan|floorplan-map>.json (was NVS namespaces)
//   history/home/<YYYY-MM-DD>.ndjson                            (was /sdcard/home-<date>)
//   history/room-<id>/<YYYY-MM-DD>.ndjson                       (was /sdcard/room-<id>/<date>)
//   history/rad-<id>/<YYYY-MM-DD>.ndjson                        (was /sdcard/rad-<id>/<date>)
//   history/weather/<YYYY-MM-DD>.ndjson                         (Open-Meteo; no firmware counterpart)
//   cache/cop-totals.json                                       (was /sdcard/cop-totals)
//   subs/<YYYY-MM-DD>.ndjson                                    (was /sdcard/subs/<date>)
//
// A history day file is NDJSON: the first line is the header
// {"kind","interval","baseTs"}, and line i+1 is slot i's row, a JSON array of
// the record's fields with null for "no reading". Like the firmware's binary
// files, rows carry no timestamp -- slot i is baseTs + i*interval -- and the
// file is only ever appended to, padded with null rows over a gap.
//
// Whole-file writes are atomic (temp file + rename).

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isValidDate } from '../../util/time.js'
import {
  KIND_HOME,
  KIND_RADIATOR,
  KIND_WEATHER,
  KIND_ROOM,
  fieldCount,
  type CacheStore,
  type ConfigStore,
  type HistoryStore,
  type HomeConfig,
  type NodesData,
  type RadiatorsData,
  type RoomsData,
  type SeriesDay,
  type SeriesHeader,
  type SeriesKind,
  type SettingsKind,
  type Storage,
  type StoredItem,
  type SubscriptionEvent,
  type SubscriptionLogStore,
  type TotalsCache,
  type BalanceDay,
  type BalanceRecord,
  type BalanceStore,
  type ComfortCache,
} from '../types.js'

function checkDate(date: string): void {
  if (!isValidDate(date)) throw new Error(`Invalid date: ${date}`)
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  const text = await readText(file)
  if (text === null) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fs.writeFile(tmp, text)
  await fs.rename(tmp, file)
}

async function walk(dir: string, base: string, out: StoredItem[]): Promise<void> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full, base, out)
    else if (e.isFile() && !e.name.endsWith('.tmp')) {
      const st = await fs.stat(full)
      out.push({ name: path.relative(base, full).split(path.sep).join('/'), size: st.size })
    }
  }
}

function seriesDir(kind: SeriesKind, id: number): string {
  if (kind === KIND_HOME) return 'home'
  if (kind === KIND_WEATHER) return 'weather'
  if (!Number.isSafeInteger(id) || id < 0) throw new Error(`Bad series id ${id}`)
  if (kind === KIND_ROOM) return `room-${id}`
  if (kind === KIND_RADIATOR) return `rad-${id}`
  throw new Error(`Bad series kind ${kind}`)
}

function parseDay(text: string, expectKind: SeriesKind): SeriesDay | null {
  const lines = text.split('\n')
  let header: SeriesHeader
  try {
    header = JSON.parse(lines[0]) as SeriesHeader
  } catch {
    return null
  }
  if (header.kind !== expectKind || !(header.interval > 0)) return null
  const width = fieldCount(expectKind)
  const rows: (number | null)[][] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    let row: (number | null)[]
    try {
      row = JSON.parse(line) as (number | null)[]
    } catch {
      // A torn final line (power cut mid-append) is skipped, like a short fread.
      continue
    }
    if (!Array.isArray(row)) continue
    if (row.length < width) row = [...row, ...new Array(width - row.length).fill(null)]
    else if (row.length > width) row = row.slice(0, width)
    rows.push(row)
  }
  return { kind: expectKind, interval: header.interval, baseTs: header.baseTs, rows }
}

const rowLine = (row: (number | null)[]) => JSON.stringify(row)

class JsonHistoryStore implements HistoryStore {
  #days = new Map<string, { header: SeriesHeader; slots: number }>()
  /** Appends to one file are serialised. */
  #queue = new Map<string, Promise<void>>()

  constructor(private root: string) {}

  file(kind: SeriesKind, id: number, date: string): string {
    checkDate(date)
    return path.join(this.root, 'history', seriesDir(kind, id), `${date}.ndjson`)
  }

  /** The day's header and row count, cached so an append needs no re-read. */
  async #state(file: string, kind: SeriesKind): Promise<{ header: SeriesHeader; slots: number } | null> {
    const known = this.#days.get(file)
    if (known) return known
    const text = await readText(file)
    if (text === null) return null
    const day = parseDay(text, kind)
    if (!day) return null
    const st = { header: { kind, interval: day.interval, baseTs: day.baseTs }, slots: day.rows.length }
    this.#days.set(file, st)
    return st
  }

  appendSamples(kind: SeriesKind, id: number, date: string, header: SeriesHeader, samples: { ts: number; row: (number | null)[] }[]): Promise<void> {
    const file = this.file(kind, id, date)
    const prev = this.#queue.get(file) ?? Promise.resolve()
    const next = prev.then(async () => {
      const width = fieldCount(kind)
      let st = await this.#state(file, kind)
      let text = ''
      if (!st) {
        await fs.mkdir(path.dirname(file), { recursive: true })
        // An unreadable header is replaced, not appended to.
        await fs.rm(file, { force: true })
        st = { header: { kind, interval: header.interval, baseTs: header.baseTs }, slots: 0 }
        text += JSON.stringify(st.header) + '\n'
      }
      const pad = rowLine(new Array(width).fill(null))
      for (const s of [...samples].sort((x, y) => x.ts - y.ts)) {
        if (s.ts < st.header.baseTs) continue
        const slot = Math.floor((s.ts - st.header.baseTs) / st.header.interval)
        if (slot < st.slots) continue // already written; only a clock step backwards gets here
        for (; st.slots < slot; st.slots++) text += pad + '\n'
        text += rowLine(s.row) + '\n'
        st.slots++
      }
      if (text) await fs.appendFile(file, text)
      this.#days.set(file, st)
    })
    const settled = next.catch(() => undefined)
    this.#queue.set(file, settled)
    void settled.then(() => {
      if (this.#queue.get(file) === settled) this.#queue.delete(file)
    })
    return next
  }

  async putDay(id: number, date: string, day: SeriesDay): Promise<void> {
    const file = this.file(day.kind, id, date)
    const head = JSON.stringify({ kind: day.kind, interval: day.interval, baseTs: day.baseTs })
    await writeAtomic(file, [head, ...day.rows.map(rowLine)].join('\n') + '\n')
    this.#days.set(file, { header: { kind: day.kind, interval: day.interval, baseTs: day.baseTs }, slots: day.rows.length })
  }

  async readDay(kind: SeriesKind, id: number, date: string): Promise<SeriesDay | null> {
    if (!isValidDate(date)) return null
    const file = this.file(kind, id, date)
    await this.#queue.get(file)
    const text = await readText(file)
    return text === null ? null : parseDay(text, kind)
  }

  async listDates(kind: SeriesKind, id: number): Promise<string[]> {
    let names: string[]
    try {
      names = await fs.readdir(path.join(this.root, 'history', seriesDir(kind, id)))
    } catch {
      return []
    }
    return names
      .filter(n => n.endsWith('.ndjson'))
      .map(n => n.slice(0, -'.ndjson'.length))
      .filter(isValidDate)
      .sort()
  }

  async listIds(kind: SeriesKind): Promise<number[]> {
    const prefix = kind === KIND_ROOM ? 'room-' : kind === KIND_RADIATOR ? 'rad-' : null
    if (!prefix) return []
    let names: string[]
    try {
      names = await fs.readdir(path.join(this.root, 'history'))
    } catch {
      return []
    }
    return names
      .filter(n => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
      .map(n => Number(n.slice(prefix.length)))
      .sort((a, b) => a - b)
  }
}

class JsonConfigStore implements ConfigStore {
  constructor(private root: string) {}
  private f(name: string) {
    return path.join(this.root, 'config', name)
  }
  private put(name: string, v: unknown) {
    return writeAtomic(this.f(name), JSON.stringify(v, null, 2))
  }
  getNodes() {
    return readJson<NodesData>(this.f('nodes.json'))
  }
  putNodes(d: NodesData) {
    return this.put('nodes.json', d)
  }
  getRooms() {
    return readJson<RoomsData>(this.f('rooms.json'))
  }
  putRooms(d: RoomsData) {
    return this.put('rooms.json', d)
  }
  getRadiators() {
    return readJson<RadiatorsData>(this.f('radiators.json'))
  }
  putRadiators(d: RadiatorsData) {
    return this.put('radiators.json', d)
  }
  getHome() {
    return readJson<HomeConfig>(this.f('home.json'))
  }
  putHome(d: HomeConfig) {
    return this.put('home.json', d)
  }
  getSettings<T>(kind: SettingsKind) {
    return readJson<T>(this.f(`settings-${kind}.json`))
  }
  putSettings(kind: SettingsKind, value: unknown) {
    return this.put(`settings-${kind}.json`, value)
  }
}

class JsonCacheStore implements CacheStore {
  constructor(private root: string) {}
  getTotals() {
    return readJson<TotalsCache>(path.join(this.root, 'cache', 'cop-totals.json'))
  }
  putTotals(cache: TotalsCache) {
    return writeAtomic(path.join(this.root, 'cache', 'cop-totals.json'), JSON.stringify(cache))
  }
  getComfort() {
    return readJson<ComfortCache>(path.join(this.root, 'cache', 'comfort-days.json'))
  }
  putComfort(cache: ComfortCache) {
    return writeAtomic(path.join(this.root, 'cache', 'comfort-days.json'), JSON.stringify(cache))
  }
}

/**
 * balance/<date>.ndjson: a header line ({"bucketSeconds":600}), then one
 * bucket per line, appended as each completes -- the firmware's
 * /sdcard/balance/<date> with its fixed records as JSON.
 */
class JsonBalanceStore implements BalanceStore {
  /** Appends to one file are serialised. */
  #queue = new Map<string, Promise<void>>()

  constructor(private root: string) {}

  private file(date: string) {
    checkDate(date)
    return path.join(this.root, 'balance', `${date}.ndjson`)
  }

  append(date: string, bucketSeconds: number, record: BalanceRecord): Promise<void> {
    const file = this.file(date)
    const next = (this.#queue.get(file) ?? Promise.resolve()).then(async () => {
      const day = await this.readDay(date)
      if (day) {
        // A day kept in other buckets is not mixed with these, and a bucket already there is not written twice.
        if (day.bucketSeconds !== bucketSeconds) return
        const last = day.buckets[day.buckets.length - 1]
        if (last && last.start >= record.start) return
        await fs.appendFile(file, JSON.stringify(record) + '\n')
        return
      }
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, JSON.stringify({ bucketSeconds }) + '\n' + JSON.stringify(record) + '\n')
    })
    const settled = next.catch(() => undefined)
    this.#queue.set(file, settled)
    void settled.then(() => {
      if (this.#queue.get(file) === settled) this.#queue.delete(file)
    })
    return next
  }

  async putDay(date: string, day: BalanceDay): Promise<void> {
    const lines = [JSON.stringify({ bucketSeconds: day.bucketSeconds }), ...day.buckets.map(b => JSON.stringify(b))]
    await writeAtomic(this.file(date), lines.join('\n') + '\n')
  }

  async readDay(date: string): Promise<BalanceDay | null> {
    if (!isValidDate(date)) return null
    const text = await readText(this.file(date))
    if (text === null) return null
    const lines = text.split('\n')
    let bucketSeconds: number
    try {
      bucketSeconds = (JSON.parse(lines[0]) as { bucketSeconds: number }).bucketSeconds
    } catch {
      return null
    }
    if (!(bucketSeconds > 0)) return null
    const buckets: BalanceRecord[] = []
    for (const line of lines.slice(1)) {
      if (!line) continue
      try {
        buckets.push(JSON.parse(line) as BalanceRecord)
      } catch {
        // torn line
      }
    }
    return { bucketSeconds, buckets }
  }
}

class JsonSubscriptionLogStore implements SubscriptionLogStore {
  constructor(private root: string) {}
  private file(date: string) {
    checkDate(date)
    return path.join(this.root, 'subs', `${date}.ndjson`)
  }
  async append(date: string, events: SubscriptionEvent[]): Promise<void> {
    if (!events.length) return
    const file = this.file(date)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.appendFile(file, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  }
  async read(date: string): Promise<SubscriptionEvent[] | null> {
    if (!isValidDate(date)) return null
    const text = await readText(this.file(date))
    if (text === null) return null
    const out: SubscriptionEvent[] = []
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        out.push(JSON.parse(line) as SubscriptionEvent)
      } catch {
        // torn line
      }
    }
    return out
  }
}

/** Top-level folders this store owns (the Matter fabric store lives beside them). */
const OWNED_DIRS = ['config', 'history', 'cache', 'subs', 'balance']

export class JsonFileStorage implements Storage {
  readonly config: ConfigStore
  readonly history: JsonHistoryStore
  readonly caches: CacheStore
  readonly subscriptions: SubscriptionLogStore
  readonly balance: BalanceStore

  constructor(readonly root: string) {
    this.config = new JsonConfigStore(root)
    this.history = new JsonHistoryStore(root)
    this.caches = new JsonCacheStore(root)
    this.subscriptions = new JsonSubscriptionLogStore(root)
    this.balance = new JsonBalanceStore(root)
  }

  describe(): string {
    return `JSON files in ${this.root}`
  }

  async stats(): Promise<{ totalBytes: number | null; freeBytes: number | null }> {
    try {
      await fs.mkdir(this.root, { recursive: true })
      const s = await fs.statfs(this.root)
      return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }
    } catch {
      return { totalBytes: null, freeBytes: null }
    }
  }

  async list(filter: { prefix?: string; limit?: number } = {}): Promise<StoredItem[]> {
    const out: StoredItem[] = []
    for (const d of OWNED_DIRS) await walk(path.join(this.root, d), this.root, out)
    return out
      .filter(i => !filter.prefix || i.name.startsWith(filter.prefix))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, filter.limit ?? Infinity)
  }

  async wipe(): Promise<void> {
    for (const d of OWNED_DIRS) await fs.rm(path.join(this.root, d), { recursive: true, force: true })
  }
}
