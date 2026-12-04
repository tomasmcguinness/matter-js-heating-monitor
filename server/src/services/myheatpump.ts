// Pushes the live readings to a MyHeatPump server (port of
// myheatpump/myheatpump_pusher.cpp): POST <base_url>/api/status every
// interval_s while enabled and a URL is set. No buffering and no retry: a
// failure is recorded, and the next attempt is the next tick, with fresh readings.

import type { ConfigStore, MyHeatPumpSettings, StoredRadiator, StoredRoom } from '../storage/index.js'
import type { HomeLive } from '../domain/home.js'
import { isUfhManifold } from '../domain/ufh.js'
import { clockIsSet, nowUnix } from '../util/time.js'
import { log } from '../util/log.js'

export const MYHEATPUMP_INTERVAL_DEFAULT_S = 60
export const MYHEATPUMP_INTERVAL_MIN_S = 10
export const MYHEATPUMP_INTERVAL_MAX_S = 3600
const HTTP_TIMEOUT_MS = 5000
/** The start of a rejection's body kept to explain it (MYHEATPUMP_RESPONSE_MAX - 1). */
const RESPONSE_MAX = 96

export const DEFAULT_MYHEATPUMP: MyHeatPumpSettings = { enabled: false, base_url: '', api_key: '', interval_s: MYHEATPUMP_INTERVAL_DEFAULT_S }

export interface MyHeatPumpSources {
  home(): HomeLive
  rooms(): readonly StoredRoom[]
  radiators(): readonly StoredRadiator[]
  roomTemperature(roomId: number): number | null
  radiatorTemperatures(radiatorId: number): { flow: number | null; ret: number | null }
}

const temp = (v: number | null) => (v === null ? null : Number((v / 100).toFixed(2)))
/** mW (or mV) to the nearest whole W (or V), halves away from zero. */
const milliToUnit = (v: number | null) => (v === null ? null : Math.trunc(v >= 0 ? (v + 500) / 1000 : (v - 500) / 1000))
const nameOrNull = (s: string) => (s ? s : null)

/** write_payload */
export function myHeatPumpPayload(s: MyHeatPumpSources, ts: number): Record<string, unknown> {
  const h = s.home()
  const radiators = s.radiators()
  const byId = new Map(radiators.map(r => [r.radiatorId, r]))
  return {
    timestamp: new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    system: {
      heat_output_w: milliToUnit(h.heatMeterPower),
      electrical_input_w: milliToUnit(h.electricalPower),
      flow_temp_c: temp(h.heatMeterFlowTemperature),
      return_temp_c: temp(h.heatMeterReturnTemperature),
      outdoor_temp_c: temp(h.outdoorTemperature),
      outdoor_humidity_pct: temp(h.outdoorHumidity),
      indoor_temp_c: temp(h.averageInternalTemperature),
      flow_rate_lph: h.heatMeterFlow,
      voltage_v: milliToUnit(h.electricalVoltage),
      heating_running: h.heatingRunning,
      dhw_running: h.dhwRunning,
    },
    rooms: s.rooms().map(room => ({
      id: room.roomId,
      name: nameOrNull(room.name),
      temp_c: temp(s.roomTemperature(room.roomId)),
      target_temp_c: temp(room.targetTemperature),
      predicted_heat_loss_w_per_c: room.heatLossPerDegree,
      // A manifold is reported under ufh_manifolds and reached through ufh_shares.
      radiators: room.radiatorIds
        .filter(id => {
          const r = byId.get(id)
          return !(r && isUfhManifold(r))
        })
        .map(id => {
          const r = byId.get(id)
          const t = r ? s.radiatorTemperatures(id) : { flow: null, ret: null }
          return {
            id,
            name: r ? nameOrNull(r.name) : null,
            rated_output_w_dt50: r ? r.output : null,
            flow_temp_c: temp(t.flow),
            return_temp_c: temp(t.ret),
          }
        }),
      ufh_shares: (room.ufhShares ?? []).map(x => ({ manifold_id: x.emitterId, pct: x.pct })),
    })),
    ufh_manifolds: radiators.filter(isUfhManifold).map(m => {
      const t = s.radiatorTemperatures(m.radiatorId)
      return { id: m.radiatorId, name: nameOrNull(m.name), rated_output_w: m.output, flow_temp_c: temp(t.flow), return_temp_c: temp(t.ret) }
    }),
  }
}

export class MyHeatPumpPusher {
  #config: MyHeatPumpSettings = { ...DEFAULT_MYHEATPUMP }
  #timer: NodeJS.Timeout | undefined
  #started = false
  #posting = false
  #status = {
    lastSuccess: 0,
    lastError: null as { time: number; http_status: number; response: string } | null,
    postsOk: 0,
    postsFailed: 0,
    lastPayloadBytes: 0,
  }

  constructor(
    private store: ConfigStore,
    private sources: MyHeatPumpSources,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async load(): Promise<void> {
    const s = await this.store.getSettings<Partial<MyHeatPumpSettings>>('myheatpump')
    if (!s) return
    this.#config = { ...DEFAULT_MYHEATPUMP, ...s }
    const i = this.#config.interval_s
    if (!(i >= MYHEATPUMP_INTERVAL_MIN_S && i <= MYHEATPUMP_INTERVAL_MAX_S)) this.#config.interval_s = MYHEATPUMP_INTERVAL_DEFAULT_S
  }

  start(): void {
    this.#started = true
    this.#apply()
  }

  stop(): void {
    this.#started = false
    clearInterval(this.#timer)
    this.#timer = undefined
  }

  #canPost(): boolean {
    return this.#config.enabled && this.#config.base_url !== ''
  }

  #apply(): void {
    clearInterval(this.#timer)
    this.#timer = undefined
    if (!this.#started) return
    if (this.#canPost()) this.#timer = setInterval(() => void this.pushOnce(), this.#config.interval_s * 1000)
    log.info('myheatpump', `${this.#canPost() ? 'Pushing' : 'Not pushing'}, every ${this.#config.interval_s} s`)
  }

  configJson(): Record<string, unknown> {
    const c = this.#config
    return { enabled: c.enabled, base_url: c.base_url, key_set: c.api_key !== '', interval_s: c.interval_s }
  }

  statusJson(): Record<string, unknown> {
    const s = this.#status
    return {
      last_success: s.lastSuccess || null,
      last_error: s.lastError,
      posts_ok: s.postsOk,
      posts_failed: s.postsFailed,
      last_payload_bytes: s.lastPayloadBytes,
    }
  }

  /**
   * myheatpump_pusher_set_config: absent fields keep their values; an empty
   * api_key keeps the stored key, and clearKey removes it. False if invalid.
   */
  async update(patch: Partial<MyHeatPumpSettings>, clearKey: boolean): Promise<boolean> {
    const next: MyHeatPumpSettings = { ...this.#config }
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.base_url !== undefined) next.base_url = patch.base_url
    if (patch.interval_s !== undefined) next.interval_s = patch.interval_s
    if (clearKey) next.api_key = ''
    else if (patch.api_key) next.api_key = patch.api_key
    const url = next.base_url
    const urlOk = url === '' || url.startsWith('http://') || url.startsWith('https://')
    if (!urlOk || !(next.interval_s >= MYHEATPUMP_INTERVAL_MIN_S && next.interval_s <= MYHEATPUMP_INTERVAL_MAX_S)) return false
    await this.store.putSettings('myheatpump', next)
    this.#config = next
    this.#apply()
    return true
  }

  #record(ok: boolean, httpStatus: number, error: string, bytes: number): void {
    const now = nowUnix()
    this.#status.lastPayloadBytes = bytes
    if (ok) {
      this.#status.postsOk++
      this.#status.lastSuccess = now
    } else {
      this.#status.postsFailed++
      this.#status.lastError = { time: now, http_status: httpStatus, response: error }
      log.warn('myheatpump', `Post failed (HTTP ${httpStatus}): ${error}`)
    }
  }

  /** push_once; a tick that comes while a post is still out is skipped. */
  async pushOnce(): Promise<void> {
    // Before the clock is set the timestamp would be in 1970.
    if (!clockIsSet() || this.#posting || !this.#canPost()) return
    this.#posting = true
    const c = this.#config
    const body = JSON.stringify(myHeatPumpPayload(this.sources, nowUnix()))
    const bytes = Buffer.byteLength(body)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (c.api_key) headers['X-Api-Key'] = c.api_key
      const res = await this.fetchImpl(`${c.base_url.replace(/\/+$/, '')}/api/status`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      const text = (await res.text().catch(() => '')).slice(0, RESPONSE_MAX)
      if (res.status >= 200 && res.status < 300) this.#record(true, res.status, '', bytes)
      else this.#record(false, res.status, res.status === 401 ? 'The server rejected the API key' : text, bytes)
    } catch (e) {
      const err = e as Error
      this.#record(false, 0, err.name === 'TimeoutError' || err.name === 'AbortError' ? 'No response' : err.message.slice(0, RESPONSE_MAX), bytes)
    } finally {
      this.#posting = false
    }
  }
}
