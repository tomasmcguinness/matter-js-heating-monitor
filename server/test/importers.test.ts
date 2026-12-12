// The ESP32 importers: NVS configuration blobs (tools/firmwareConfig.ts) and
// SD card files (tools/importSd.ts), built here byte for byte as the firmware
// wrote them.

import { describe, expect, it } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { KIND_HOME, KIND_RADIATOR, KIND_ROOM } from '../src/storage/index.js'
import { readFirmwareConfig } from '../src/tools/firmwareConfig.js'
import { BALANCE_MAGIC, HISTORY_MAGIC, SUBLOG_MAGIC, importDirs, parseHistoryFile, parseSublogFile } from '../src/tools/importSd.js'
import type { NvsEntry } from '../src/tools/nvs.js'
import { at, tmpDir, tmpStorage } from './helpers.js'

/** Little-endian packer for the firmware's packed structs. */
class Packer {
  private parts: Buffer[] = []
  u8(v: number) { const b = Buffer.alloc(1); b.writeUInt8(v); this.parts.push(b); return this }
  u16(v: number) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this }
  i16(v: number) { const b = Buffer.alloc(2); b.writeInt16LE(v); this.parts.push(b); return this }
  u32(v: number) { const b = Buffer.alloc(4); b.writeUInt32LE(v); this.parts.push(b); return this }
  u64(v: number) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); this.parts.push(b); return this }
  str8(s: string) { this.u8(Buffer.byteLength(s)); this.parts.push(Buffer.from(s)); return this }
  str16(s: string) { this.u16(Buffer.byteLength(s)); this.parts.push(Buffer.from(s)); return this }
  get buf() { return Buffer.concat(this.parts) }
}

const entry = (namespace: string, key: string, value: NvsEntry['value']): NvsEntry => ({ namespace, key, type: 0, value })

describe('NVS configuration', () => {
  it('decodes nodes, rooms, radiators, home and settings', () => {
    const nodes = new Packer()
      .u16(1)
      .u64(10002).u8(0).str16('Acme').str16('Probe').str8('Loft').str8('').u8(2).u64(0x1234)
      .u16(2)
      .u16(1).str8('Flow').u8(0).u16(1).u32(770)
      .u16(2).str8('').u8(0).u16(2).u32(770).u32(0x1296).buf
    const rooms = new Packer().u8(1).u8(3).u64(10002).u16(1).str8('Lounge').str8('lounge').u16(2100).u8(2).u8(1).u8(2).u8(55).buf
    const radiators = new Packer().u8(1).u8(2).str8('Bay').str8('').u8(1).u16(1800).u64(10002).u16(1).u64(10002).u16(2).buf
    // A home blob from before the commodity price was appended.
    const home = new Packer().u64(10002).u16(1).u64(10003).u16(1).u64(10004).u16(1).u16(10).u64(10005).u16(7).buf

    const fw = readFirmwareConfig([
      entry('matter_nodes', 'node_list', nodes),
      entry('matter_nodes', 'current_id', 10004n),
      entry('rooms', 'room_list', rooms),
      entry('rooms', 'current_id', 3n),
      entry('radiators', 'radiator_list', radiators),
      entry('home_manager', 'home', home),
      entry('mqtt', 'url', 'mqtt://broker'),
      entry('mqtt', 'username', 'u'),
      entry('mqtt', 'password', 'p'),
      entry('emoncms', 'enabled', 1),
      entry('emoncms', 'interval_s', 30),
      entry('time', 'zone', 'Europe/Paris'),
      entry('time', 'ntp', 'ntp.example'),
    ])

    expect(fw.nodes).toEqual({
      nextNodeId: 10005,
      nodes: [
        {
          nodeId: 10002,
          isIcd: false,
          vendorName: 'Acme',
          productName: 'Probe',
          name: 'Loft',
          label: null,
          powerSource: 2,
          extAddress: 0x1234,
          endpoints: [
            { endpointId: 1, name: 'Flow', powerSource: 0, deviceTypes: [770] },
            { endpointId: 2, name: null, powerSource: 0, deviceTypes: [770, 0x1296] },
          ],
        },
      ],
    })
    expect(fw.rooms).toEqual({
      nextRoomId: 4,
      rooms: [
        { roomId: 3, name: 'Lounge', mqttName: 'lounge', targetTemperature: 2100, heatLossPerDegree: 55, temperatureSensor: { nodeId: 10002, endpointId: 1 }, radiatorIds: [1, 2] },
      ],
    })
    expect(fw.radiators?.nextRadiatorId).toBe(3)
    expect(fw.radiators?.radiators[0]).toEqual({
      radiatorId: 2,
      name: 'Bay',
      mqttName: '',
      type: 1,
      output: 1800,
      flowSensor: { nodeId: 10002, endpointId: 1 },
      returnSensor: { nodeId: 10002, endpointId: 2 },
    })
    expect(fw.home).toEqual({
      outdoorTemperatureSensor: { nodeId: 10002, endpointId: 1 },
      electricalMeter: { nodeId: 10003, endpointId: 1 },
      heatMeter: { nodeId: 10004, endpointId: 1 },
      heatPump: { nodeId: 10005, endpointId: 7 },
      commodityPrice: { nodeId: 0, endpointId: 0 },
      outdoorHumiditySensor: { nodeId: 0, endpointId: 0 },
      loggingIntervalSeconds: 10,
    })
    expect(fw.mqtt).toEqual({ url: 'mqtt://broker', username: 'u', password: 'p' })
    expect(fw.emoncms).toEqual({ enabled: true, interval_s: 30 })
    expect(fw.time).toEqual({ zone: 'Europe/Paris', ntp_server: 'ntp.example' })
  })

  it('reports a truncated blob rather than inventing values', () => {
    expect(() => readFirmwareConfig([entry('rooms', 'room_list', Buffer.from([1, 3]))])).toThrow(/ends early/)
  })
})

const DATE = '2026-01-15'

function dayFile(kind: number, baseTs: number, records: number[][], unsignedMask = 0, version = 2): Buffer {
  const p = new Packer().u32(HISTORY_MAGIC).u8(version).u8(kind).u16(5).u32(baseTs).u16(records[0].length * 2).u16(0)
  for (const r of records) r.forEach((v, i) => ((unsignedMask >> i) & 1 ? p.u16(v) : p.i16(v)))
  return p.buf
}

describe('SD card import', () => {
  it('decodes day files, sentinels and the unsigned fields', () => {
    const rec = [3500, 700, 3500, 3000, 1000, -32768, 2000, 500, 0, 2300, 0xffff, 1, -32768, -32768]
    const day = parseHistoryFile(dayFile(KIND_HOME, at(DATE), [rec], 0x0610))!
    expect(day).toMatchObject({ kind: KIND_HOME, interval: 5, baseTs: at(DATE) })
    expect(day.rows[0]).toEqual([3500, 700, 3500, 3000, 1000, null, 2000, 500, 0, 2300, null, 1, null, null])
    // Wrong kind, magic or record size: not this format.
    expect(parseHistoryFile(dayFile(KIND_HOME, at(DATE), [rec], 0x0610), KIND_ROOM)).toBeNull()
    expect(parseHistoryFile(Buffer.alloc(32))).toBeNull()
    expect(parseHistoryFile(dayFile(KIND_ROOM, at(DATE), [[1, 2, 3]]))).toBeNull()
  })

  it('reads version 3 home files with the defrost flag', () => {
    // Version 3 appends defrosting and five spares to the 14 version 2 fields.
    const rec = [3500, 700, 3500, 3000, 1000, -32768, 2000, 500, 0, 2300, 0xffff, 1, 6500, -32768, 1, 0, 0, 0, 0, 0]
    const day = parseHistoryFile(dayFile(KIND_HOME, at(DATE), [rec, rec], 0x0610, 3), KIND_HOME)!
    expect(day.rows).toHaveLength(2)
    expect(day.rows[1]).toEqual([3500, 700, 3500, 3000, 1000, null, 2000, 500, 0, 2300, null, 1, 6500, null, 1, 0, 0, 0, 0, 0])
    // Version 3 is only the home record's; a version 3 room file is not this format.
    expect(parseHistoryFile(dayFile(KIND_ROOM, at(DATE), [[1, 2, 3, 4]], 0, 3))).toBeNull()
  })

  it('decodes subscription logs', () => {
    const p = new Packer().u32(SUBLOG_MAGIC).u16(1).u16(24)
    p.u64(0).u32(1000).u32(0).u8(1).u32(0).u16(0).u8(0) // boot
    p.u64(10002).u32(1010).u32(0x32).u8(6).u32(0).u16(0).u8(0) // failed
    expect(parseSublogFile(p.buf)).toEqual([
      { nodeId: 0, ts: 1000, error: 0, event: 1 },
      { nodeId: 10002, ts: 1010, error: 0x32, event: 6 },
    ])
  })

  it('imports a card, keeping days already present unless asked', async () => {
    const card = await tmpDir()
    await mkdir(path.join(card, 'room-3'))
    await mkdir(path.join(card, 'rad-2'))
    await mkdir(path.join(card, 'subs'))
    await writeFile(path.join(card, `home-${DATE}`), dayFile(KIND_HOME, at(DATE), [new Array(14).fill(1)], 0x0610))
    await writeFile(path.join(card, 'room-3', DATE), dayFile(KIND_ROOM, at(DATE), [[2050, 0, 0, 0]]))
    await writeFile(path.join(card, 'rad-2', DATE), dayFile(KIND_RADIATOR, at(DATE), [[4000, 3500, 0, 0]]))
    await writeFile(path.join(card, 'subs', DATE), new Packer().u32(SUBLOG_MAGIC).u16(1).u16(24).u64(0).u32(at(DATE)).u32(0).u8(2).u32(0).u16(0).u8(0).buf)
    await writeFile(path.join(card, 'home-2026-01-16'), Buffer.from('not a day file'))
    await mkdir(path.join(card, 'balance'))
    await writeFile(
      path.join(card, 'balance', DATE),
      new Packer().u32(BALANCE_MAGIC).u8(2).u8(32).u16(600).u32(at(DATE)).u16(590).u16(10).u32(1000).u32(700).u32(250).u32(0).u32(0).u32(0).buf,
    )

    const { storage } = await tmpStorage()
    expect(await importDirs(storage, [card])).toEqual({ days: 3, sublog: 1, balance: 1, kept: 0, bad: 1 })
    expect(await storage.balance.readDay(DATE)).toEqual({
      bucketSeconds: 600,
      buckets: [{ start: at(DATE), countedSeconds: 590, unknownSeconds: 10, heatMeterWh: 1000, radiatorsWh: 700, ufhWh: 250 }],
    })
    expect((await storage.history.readDay(KIND_ROOM, 3, DATE))!.rows[0][0]).toBe(2050)
    expect((await storage.history.readDay(KIND_RADIATOR, 2, DATE))!.rows[0]).toEqual([4000, 3500, 0, 0, null])
    expect(await storage.subscriptions.read(DATE)).toHaveLength(1)

    expect(await importDirs(storage, [card])).toEqual({ days: 0, sublog: 0, balance: 0, kept: 5, bad: 1 })
    expect(await importDirs(storage, [card], { overwrite: true })).toEqual({ days: 3, sublog: 0, balance: 1, kept: 1, bad: 1 })
  })
})
