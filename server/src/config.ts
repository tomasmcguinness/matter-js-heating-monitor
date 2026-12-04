// Runtime configuration. Sources, later overriding earlier:
//   1. defaults below
//   2. JSON file: $HEATING_CONFIG, else ./heating.config.json if present
//   3. environment variables (HEATING_*)
//
// The time zone here is only the default: the zone saved from the Settings page
// (PUT /api/time/config) wins, and like the firmware's it applies on restart.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { MatterConfig } from './matter/controller.js'

export interface HeatingConfig {
  /** HTTP port for the UI, REST API, WebSocket and MCP endpoint. */
  httpPort: number
  httpHost: string
  /** Default IANA time zone; per-day history is keyed by local date in it. */
  timezone: string
  /** Root directory for all persisted data. */
  dataDir: string
  storage: { driver: 'json' }
  /** Built React UI to serve (ui/dist). */
  uiDir: string
  matter: Omit<MatterConfig, 'storagePath'> & { enabled: boolean }
  /** Display name, reported in the mDNS service. */
  name: string
  /** mDNS host label: the UI is reachable at http://<hostname>.local. Empty disables. */
  mdns: { hostname: string }
  /**
   * Identifier for Home Assistant discovery (the firmware used its Ethernet MAC:
   * heating_monitor_<mac>). Empty derives one from the host name.
   */
  deviceId: string
}

const repoRoot = path.resolve(import.meta.dirname, '..', '..')

const DEFAULTS: HeatingConfig = {
  httpPort: 8080,
  httpHost: '0.0.0.0',
  timezone: 'Europe/London',
  dataDir: path.join(repoRoot, 'data'),
  storage: { driver: 'json' },
  uiDir: path.join(repoRoot, 'ui', 'dist'),
  matter: {
    enabled: true,
    fabricLabel: 'Heating Monitor',
    fabricId: 112233,
    port: 5580,
    regulatoryCountryCode: 'XX',
  },
  name: 'Heating Monitor',
  mdns: { hostname: 'heating-monitor' },
  deviceId: '',
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

function merge<T>(base: T, over: DeepPartial<T> | undefined): T {
  if (!over) return base
  const out = { ...base } as Record<string, unknown>
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue
    const b = (base as Record<string, unknown>)[k]
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && typeof v === 'object' ? merge(b, v as never) : v
  }
  return out as T
}

function envNum(name: string): number | undefined {
  const v = process.env[name]
  if (v === undefined || v === '') return undefined
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`)
  return n
}

export function loadConfig(): HeatingConfig {
  let fileCfg: DeepPartial<HeatingConfig> | undefined
  const file = process.env.HEATING_CONFIG ?? path.resolve('heating.config.json')
  if (existsSync(file)) {
    fileCfg = JSON.parse(readFileSync(file, 'utf8')) as DeepPartial<HeatingConfig>
  } else if (process.env.HEATING_CONFIG) {
    throw new Error(`Config file not found: ${file}`)
  }

  const env: DeepPartial<HeatingConfig> = {
    httpPort: envNum('HEATING_HTTP_PORT'),
    httpHost: process.env.HEATING_HTTP_HOST,
    timezone: process.env.HEATING_TZ ?? process.env.TZ,
    dataDir: process.env.HEATING_DATA_DIR,
    uiDir: process.env.HEATING_UI_DIR,
    mdns: { hostname: process.env.HEATING_MDNS_HOSTNAME },
    deviceId: process.env.HEATING_DEVICE_ID,
    matter: {
      enabled: process.env.HEATING_MATTER === undefined ? undefined : process.env.HEATING_MATTER !== '0',
      port: envNum('HEATING_MATTER_PORT'),
    },
  }
  const cfg = merge(merge(DEFAULTS, fileCfg), env)
  cfg.dataDir = path.resolve(cfg.dataDir)
  cfg.uiDir = path.resolve(cfg.uiDir)
  return cfg
}

/**
 * The zone saved from the Settings page, read synchronously before anything
 * touches a Date (the firmware read it once per boot, in time_sync_start()).
 */
export function savedTimeZone(dataDir: string): string | undefined {
  try {
    const s = JSON.parse(readFileSync(path.join(dataDir, 'config', 'settings-time.json'), 'utf8')) as { zone?: string }
    return typeof s.zone === 'string' && s.zone ? s.zone : undefined
  } catch {
    return undefined
  }
}
