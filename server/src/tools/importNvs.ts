// Carry the ESP32 heating monitor's configuration over to this server: paired
// nodes (names, endpoints, device types), rooms, radiators, the home's sensor
// picks, UFH manifold calibrations and room shares, and the MQTT, emoncms,
// MyHeatPump and time settings, all read from its NVS
// partition.
//
//   npm run import-nvs -- <nvs.bin> [--data <dataDir>] [--dry-run] [--force]
//
// <nvs.bin> is the firmware's NVS partition:
//   esptool.py --chip esp32p4 -p <port> read_flash 0x10000 0xC000 nvs.bin
//
// Run it with the server stopped. Existing nodes, rooms or radiators are only
// replaced with --force. Import the Matter fabric too ("npm run import-fabric")
// so the devices keep talking to the same controller identity.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { cliPath } from './cliPath.js'

function usage(): never {
  console.log(
    'Usage: npm run import-nvs -- <nvs.bin> [--data <dataDir>] [--dry-run] [--force]\n' +
      '  --dry-run  report what is in the dump; write nothing\n' +
      '  --force    replace nodes, rooms and radiators already in the data dir',
  )
  process.exit(0)
}

async function main(argv: string[]) {
  let file: string | undefined
  let dataDir: string | undefined
  let dryRun = false
  let force = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data') dataDir = argv[++i]
    else if (a === '--dry-run') dryRun = true
    else if (a === '--force') force = true
    else if (a === '-h' || a === '--help') usage()
    else file = a
  }
  if (!file) usage()

  const { loadConfig } = await import('../config.js')
  const config = loadConfig()
  const root = dataDir ? cliPath(dataDir) : path.resolve(config.dataDir)
  const { parseNvs } = await import('./nvs.js')
  const { readFirmwareConfig } = await import('./firmwareConfig.js')
  const fw = readFirmwareConfig(parseNvs(await readFile(cliPath(file))))

  console.log('In the dump:')
  console.log(`  nodes       ${fw.nodes ? `${fw.nodes.nodes.length} (next id ${fw.nodes.nextNodeId})` : 'none'}`)
  for (const n of fw.nodes?.nodes ?? []) {
    console.log(`    ${n.nodeId}  ${n.name ?? n.productName ?? '?'}  endpoints ${n.endpoints.map(e => e.endpointId).join(', ')}`)
  }
  console.log(`  rooms       ${fw.rooms ? fw.rooms.rooms.map(r => `${r.roomId} ${r.name}`).join(', ') || 'none' : 'none'}`)
  console.log(`  radiators   ${fw.radiators ? fw.radiators.radiators.map(r => `${r.radiatorId} ${r.name}`).join(', ') || 'none' : 'none'}`)
  console.log(`  home        ${fw.home ? 'yes' : 'none'}`)
  console.log(`  mqtt        ${fw.mqtt ? fw.mqtt.url || '(no broker)' : 'none'}`)
  console.log(`  emoncms     ${fw.emoncms ? `${fw.emoncms.enabled ? 'enabled' : 'disabled'} ${fw.emoncms.base_url ?? ''}` : 'none'}`)
  console.log(`  time zone   ${fw.time?.zone ?? 'none'}`)
  console.log(`  myheatpump  ${fw.myheatpump ? `${fw.myheatpump.enabled ? 'enabled' : 'disabled'} ${fw.myheatpump.base_url ?? ''}` : 'none'}`)
  const manifolds = fw.radiators?.radiators.filter(r => r.type === 100) ?? []
  for (const m of manifolds) console.log(`  UFH ${m.radiatorId} ${m.name}: ${m.ufhPoints?.length ?? 0} calibration point(s), ${m.ufhLoopCount ?? 0} loops`)
  for (const r of fw.rooms?.rooms ?? []) {
    if (r.ufhShares?.length) console.log(`  room ${r.roomId} ${r.name} shares: ${r.ufhShares.map(s => `${s.pct}% of ${s.emitterId}`).join(', ')}`)
  }
  if (fw.home && fw.home.outdoorHumiditySensor.nodeId !== 0) {
    console.log(`  humidity    node ${fw.home.outdoorHumiditySensor.nodeId} endpoint ${fw.home.outdoorHumiditySensor.endpointId}`)
  }
  if (dryRun) {
    console.log('\nDry run: nothing written.')
    return
  }

  const { createStorage } = await import('../storage/index.js')
  const cs = createStorage({ driver: 'json', dataDir: root }).config
  const clash: string[] = []
  if (fw.nodes?.nodes.length && (await cs.getNodes())?.nodes.length) clash.push('nodes')
  if (fw.rooms?.rooms.length && (await cs.getRooms())?.rooms.length) clash.push('rooms')
  if (fw.radiators?.radiators.length && (await cs.getRadiators())?.radiators.length) clash.push('radiators')
  if (clash.length && !force) throw new Error(`${root} already has ${clash.join(', ')}. Re-run with --force to replace them.`)

  if (fw.nodes) {
    // Never hand out an id this server has already used.
    const existing = await cs.getNodes()
    await cs.putNodes({ ...fw.nodes, nextNodeId: Math.max(fw.nodes.nextNodeId, existing?.nextNodeId ?? 0) })
  }
  if (fw.rooms) await cs.putRooms(fw.rooms)
  if (fw.radiators) await cs.putRadiators(fw.radiators)
  if (fw.home) await cs.putHome(fw.home)
  if (fw.mqtt) await cs.putSettings('mqtt', fw.mqtt)
  if (fw.emoncms) await cs.putSettings('emoncms', { ...((await cs.getSettings<object>('emoncms')) ?? {}), ...fw.emoncms })
  if (fw.myheatpump) await cs.putSettings('myheatpump', { ...((await cs.getSettings<object>('myheatpump')) ?? {}), ...fw.myheatpump })
  if (fw.time) await cs.putSettings('time', { ...((await cs.getSettings<object>('time')) ?? {}), ...fw.time })
  console.log(`\nWritten to ${root}.`)
  if (fw.time?.zone) console.log(`The time zone (${fw.time.zone}) applies from the next start.`)
  console.log('Import the Matter fabric too ("npm run import-fabric") and the history ("npm run import-sd").')
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  e => {
    console.error(`\n${(e as Error).message}`)
    process.exit(1)
  },
)
