// Entry point. Startup order mirrors app_main(): persisted state first, then
// the Matter controller, history logging, MQTT and emoncms, and finally the
// HTTP server.

import { loadConfig, savedTimeZone } from './config.js'

const config = loadConfig()
// The zone saved from the Settings page wins over the configured default, and
// must be set before any Date work: every per-day file is keyed by local date.
config.timezone = savedTimeZone(config.dataDir) ?? config.timezone
process.env.TZ = config.timezone

const { Monitor } = await import('./monitor.js')
const { buildServer } = await import('./api/http.js')
const { log } = await import('./util/log.js')

const monitor = new Monitor(config)
await monitor.load()
await monitor.start()

const app = await buildServer(monitor)
await app.listen({ port: config.httpPort, host: config.httpHost })
log.info('monitor', `Listening on http://${config.httpHost}:${config.httpPort} (data: ${config.dataDir}, tz: ${config.timezone})`)

let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  log.info('monitor', `${signal} received; shutting down`)
  const force = setTimeout(() => process.exit(1), 10_000)
  force.unref()
  try {
    await app.close()
    await monitor.stop()
  } catch (e) {
    log.error('monitor', `Shutdown error: ${(e as Error).message}`)
  }
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
