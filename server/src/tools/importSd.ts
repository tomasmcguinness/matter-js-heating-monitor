// Import the ESP32 heating monitor's SD card into the JSON store: the day
// files (HMS1: home-<date> at the root, room-<id>/<date>, rad-<id>/<date>) and
// the subscription logs (SUBL: subs/<date>).
//
//   npm run import-sd -- <sdRoot> [--data <dataDir>] [--overwrite] [--dry-run]
//
// Run it with the server stopped. Days already in the store are kept unless
// --overwrite; subscription-log days already there are always kept. The COP
// totals cache (cop-totals) is not read: it is rebuilt from the imported days
// on the next start. Import the configuration ("npm run import-nvs") so the
// room and radiator ids the files are named by mean the same rooms.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { KIND_HOME, KIND_RADIATOR, KIND_ROOM, UNSIGNED_MASK, type SeriesDay, type SeriesKind, type Storage, type SubscriptionEvent } from '../storage/types.js'
import { HistoryTotals } from '../domain/history.js'

export const HISTORY_MAGIC = 0x31534d48 // 'HMS1'
export const HISTORY_VERSION = 2
// Firmware with the defrost flag (feature/ufh-emitters) widened the home record
// to 40 bytes as version 3. Its first 28 bytes are the version 2 record, so the
// importer keeps those and drops the appended fields (defrosting and spares).
const HISTORY_HOME_V3_VERSION = 3
const HISTORY_HOME_V3_RECORD_SIZE = 40
const HISTORY_HEADER_SIZE = 16
const RECORD_SIZE: Record<SeriesKind, number> = { [KIND_HOME]: 28, [KIND_ROOM]: 8, [KIND_RADIATOR]: 8 }

export const SUBLOG_MAGIC = 0x4c425553 // 'SUBL'
const SUBLOG_HEADER_SIZE = 8
const SUBLOG_RECORD_SIZE = 24
const SUBLOG_ALIVE = 8

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * One HMS1 day file (history_format.h): a 16-byte header, then packed records
 * of int16/uint16 fields, the sentinel (INT16_MIN, or UINT16_MAX for unsigned
 * fields) meaning no reading. null if it is not a file this format describes.
 */
export function parseHistoryFile(buf: Buffer, expectKind?: SeriesKind): SeriesDay | null {
  if (buf.length < HISTORY_HEADER_SIZE || buf.readUInt32LE(0) !== HISTORY_MAGIC) return null
  const version = buf.readUInt8(4)
  const kind = buf.readUInt8(5) as SeriesKind
  const interval = buf.readUInt16LE(6)
  const baseTs = buf.readUInt32LE(8)
  const recordSize = buf.readUInt16LE(12)
  if (!(kind in RECORD_SIZE) || (expectKind !== undefined && kind !== expectKind) || interval === 0) return null
  const v2 = version === HISTORY_VERSION && recordSize === RECORD_SIZE[kind]
  const homeV3 = kind === KIND_HOME && version === HISTORY_HOME_V3_VERSION && recordSize === HISTORY_HOME_V3_RECORD_SIZE
  if (!v2 && !homeV3) return null
  const mask = UNSIGNED_MASK[kind]
  const fields = RECORD_SIZE[kind] / 2
  const rows: (number | null)[][] = []
  // A record cut short by a power cut mid-write is dropped.
  for (let off = HISTORY_HEADER_SIZE; off + recordSize <= buf.length; off += recordSize) {
    const row: (number | null)[] = []
    for (let i = 0; i < fields; i++) {
      if ((mask >> i) & 1) {
        const v = buf.readUInt16LE(off + i * 2)
        row.push(v === 0xffff ? null : v)
      } else {
        const v = buf.readInt16LE(off + i * 2)
        row.push(v === -32768 ? null : v)
      }
    }
    rows.push(row)
  }
  return { kind, interval, baseTs, rows }
}

/** One SUBL day file (subscription_log.h). ALIVE records are kept: they say when the monitor was up. */
export function parseSublogFile(buf: Buffer): SubscriptionEvent[] | null {
  if (buf.length < SUBLOG_HEADER_SIZE || buf.readUInt32LE(0) !== SUBLOG_MAGIC) return null
  const recordSize = buf.readUInt16LE(6)
  if (recordSize < SUBLOG_RECORD_SIZE) return null
  const out: SubscriptionEvent[] = []
  for (let off = SUBLOG_HEADER_SIZE; off + recordSize <= buf.length; off += recordSize) {
    const event = buf.readUInt8(off + 16)
    if (event < 1 || event > SUBLOG_ALIVE) continue
    out.push({ nodeId: Number(buf.readBigUInt64LE(off)), ts: buf.readUInt32LE(off + 8), error: buf.readUInt32LE(off + 12), event })
  }
  return out
}

export interface SdFile {
  kind: SeriesKind | 'sublog'
  id: number
  date: string
  file: string
}

/** The importable files under an SD card root, recognised by name. */
export async function findSdFiles(root: string): Promise<SdFile[]> {
  const out: SdFile[] = []
  const list = async (dir: string) => {
    try {
      return await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }
  for (const ent of await list(root)) {
    const name = ent.name
    if (ent.isFile()) {
      const m = /^home-(\d{4}-\d{2}-\d{2})$/.exec(name)
      if (m) out.push({ kind: KIND_HOME, id: 0, date: m[1], file: path.join(root, name) })
      continue
    }
    if (!ent.isDirectory()) continue
    const inst = /^(room|rad)-(\d+)$/.exec(name)
    const kind: SdFile['kind'] | undefined = inst ? (inst[1] === 'room' ? KIND_ROOM : KIND_RADIATOR) : name === 'subs' ? 'sublog' : undefined
    if (kind === undefined) continue
    for (const f of await list(path.join(root, name))) {
      if (f.isFile() && DATE_RE.test(f.name)) out.push({ kind, id: inst ? Number(inst[2]) : 0, date: f.name, file: path.join(root, name, f.name) })
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

export interface ImportReport {
  days: number
  sublog: number
  kept: number
  bad: number
}

/** Import every recognised file under `roots`. */
export async function importDirs(storage: Storage, roots: string[], opts: { overwrite?: boolean; dryRun?: boolean } = {}): Promise<ImportReport> {
  const { overwrite = false, dryRun = false } = opts
  const counts: ImportReport = { days: 0, kept: 0, bad: 0, sublog: 0 }
  for (const root of roots) {
    for (const f of await findSdFiles(root)) {
      const buf = await readFile(f.file)
      if (f.kind === 'sublog') {
        const events = parseSublogFile(buf)
        if (!events) {
          counts.bad++
          console.warn(`  not a subscription log: ${f.file}`)
        } else if (await storage.subscriptions.read(f.date)) {
          counts.kept++
        } else {
          if (!dryRun) await storage.subscriptions.append(f.date, events)
          counts.sublog++
        }
        continue
      }
      const day = parseHistoryFile(buf, f.kind)
      if (!day) {
        counts.bad++
        console.warn(`  not a readable day file: ${f.file}`)
        continue
      }
      if (!overwrite && (await storage.history.readDay(f.kind, f.id, f.date))) {
        counts.kept++
        continue
      }
      if (!dryRun) await storage.history.putDay(f.id, f.date, day)
      counts.days++
    }
  }
  if (!dryRun && counts.days) await new HistoryTotals(storage.history, storage.caches).invalidate()
  return counts
}

function usage(): never {
  console.log(
    'Usage: npm run import-sd -- <sdRoot> [--data <dataDir>] [--overwrite] [--dry-run]\n' +
      '  --overwrite  replace history days already in the data dir\n' +
      '  --dry-run    report what would be imported; write nothing',
  )
  process.exit(0)
}

async function main(argv: string[]) {
  const roots: string[] = []
  let dataDir: string | undefined
  let overwrite = false
  let dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data') dataDir = argv[++i]
    else if (a === '--overwrite') overwrite = true
    else if (a === '--dry-run') dryRun = true
    else if (a === '-h' || a === '--help') usage()
    else roots.push(a)
  }
  if (!roots.length) usage()

  const { loadConfig } = await import('../config.js')
  const config = loadConfig()
  const { createStorage } = await import('../storage/index.js')
  const storage = createStorage({ driver: 'json', dataDir: path.resolve(dataDir ?? config.dataDir) })

  const counts = await importDirs(storage, roots, { overwrite, dryRun })
  console.log(
    `${dryRun ? 'Would import' : 'Imported'} ${counts.days} history day(s) and ${counts.sublog} subscription-log day(s); ` +
      `kept ${counts.kept} already present${counts.bad ? `; skipped ${counts.bad} unreadable` : ''}.`,
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    e => {
      console.error(`\n${(e as Error).message}`)
      process.exit(1)
    },
  )
}
