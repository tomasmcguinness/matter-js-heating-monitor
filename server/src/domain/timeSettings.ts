// Time settings (port of storage/time_settings.c and storage/timezones.c).
//
// The zone is an IANA name from the firmware's list, kept so the Settings page
// offers the same choices. Like the firmware, the saved zone applies on
// restart: the logger, subscription log and totals all work out local
// midnight, and must not see the zone change mid-day. The NTP server is stored
// for parity but unused -- the host's own clock is used.

import type { ConfigStore, TimeSettings } from '../storage/index.js'

export const ZONES = [
  'UTC',
  'Europe/London', 'Europe/Dublin', 'Europe/Lisbon', 'Atlantic/Reykjavik',
  'Europe/Amsterdam', 'Europe/Berlin', 'Europe/Brussels', 'Europe/Copenhagen', 'Europe/Madrid', 'Europe/Oslo',
  'Europe/Paris', 'Europe/Prague', 'Europe/Rome', 'Europe/Stockholm', 'Europe/Vienna', 'Europe/Warsaw', 'Europe/Zurich',
  'Europe/Athens', 'Europe/Bucharest', 'Europe/Helsinki', 'Europe/Kyiv', 'Europe/Istanbul', 'Europe/Moscow',
  'America/St_Johns', 'America/Halifax', 'America/New_York', 'America/Toronto', 'America/Chicago', 'America/Winnipeg',
  'America/Mexico_City', 'America/Denver', 'America/Edmonton', 'America/Phoenix', 'America/Los_Angeles',
  'America/Vancouver', 'America/Anchorage', 'Pacific/Honolulu', 'America/Sao_Paulo',
  'Africa/Johannesburg', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Shanghai',
  'Asia/Seoul', 'Asia/Tokyo',
  'Australia/Perth', 'Australia/Darwin', 'Australia/Adelaide', 'Australia/Brisbane', 'Australia/Sydney',
  'Australia/Melbourne', 'Australia/Hobart', 'Pacific/Auckland',
]

export const DEFAULT_NTP_SERVER = 'pool.ntp.org'

const validHost = (h: string) => h.length > 0 && /^[\x21-\x7e]+$/.test(h)

export class TimeSettingsStore {
  #settings: TimeSettings

  constructor(
    private store: ConfigStore,
    /** The zone this process is running in. */
    readonly activeZone: string,
  ) {
    this.#settings = { zone: activeZone, ntp_server: DEFAULT_NTP_SERVER }
  }

  async load(): Promise<void> {
    const s = await this.store.getSettings<TimeSettings>('time')
    if (s) this.#settings = { ...this.#settings, ...s }
  }

  json(): Record<string, unknown> {
    return { zone: this.#settings.zone, ntp_server: this.#settings.ntp_server, active_zone: this.activeZone, zones: ZONES }
  }

  /** Absent fields are kept. Returns false if the zone or host is invalid. */
  async update(patch: Partial<TimeSettings>): Promise<boolean> {
    const next = { ...this.#settings, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) }
    if (typeof next.zone !== 'string' || !ZONES.includes(next.zone)) return false
    if (typeof next.ntp_server !== 'string' || !validHost(next.ntp_server)) return false
    this.#settings = next
    await this.store.putSettings('time', next)
    return true
  }
}
