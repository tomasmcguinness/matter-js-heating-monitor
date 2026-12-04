// The emoncms uploader (port of emoncms/emoncms_uploader.cpp).
//
// Posts nine home readings to an emoncms server as one node:
// POST <base_url>/input/post with `Authorization: Bearer <write key>` and a
// form body of node, fulljson and time. A 200 whose body is `ok` or
// {"success": true} is accepted; anything else is a rejection.
//
// Samples go onto a ring buffer covering an hour and are sent oldest first,
// one post at a time; a failed post stays at the head and is retried after 5 s,
// doubling to 60 s. RAM only, as on the firmware: a restart loses it.

import type { ConfigStore, EmoncmsSettings } from '../storage/index.js'
import type { HomeLive } from '../domain/home.js'
import { clockIsSet, nowUnix } from '../util/time.js'
import { log } from '../util/log.js'

export const DEFAULT_EMONCMS: EmoncmsSettings = {
  enabled: false,
  base_url: 'https://emoncms.org',
  api_key: '',
  node: 'heating_monitor',
  interval_s: 60,
}
export const INTERVAL_MIN_S = 10
export const INTERVAL_MAX_S = 3600
const BUFFER_SPAN_S = 3600
const HTTP_TIMEOUT_MS = 10_000
const BACKOFF_MIN_MS = 5000
const BACKOFF_MAX_MS = 60_000
const BACKFILL_PACE_MS = 250
const RESPONSE_MAX = 160

/** The inputs: key, reader (from the live home), decimals. Each becomes a paid feed on emoncms.org. */
const INPUTS: [string, (h: HomeLive) => number | null, number][] = [
  ['flow_rate', h => (h.heatMeterFlow === null ? null : h.heatMeterFlow / 60), 2],
  ['flow_temp', h => (h.heatMeterFlowTemperature === null ? null : h.heatMeterFlowTemperature / 100), 2],
  ['return_temp', h => (h.heatMeterReturnTemperature === null ? null : h.heatMeterReturnTemperature / 100), 2],
  ['internal_temp', h => (h.averageInternalTemperature === null ? null : h.averageInternalTemperature / 100), 2],
  ['outdoor_temp', h => (h.outdoorTemperature === null ? null : h.outdoorTemperature / 100), 2],
  ['elec_in', h => (h.electricalPower === null ? null : h.electricalPower / 1000), 1],
  ['heat_out', h => (h.heatMeterPower === null ? null : h.heatMeterPower / 1000), 1],
  ['heating_running', h => (h.heatingRunning === null ? null : h.heatingRunning ? 1 : 0), 0],
  ['dhw_running', h => (h.dhwRunning === null ? null : h.dhwRunning ? 1 : 0), 0],
]
export const INPUT_KEYS = INPUTS.map(i => i[0])

/** The JSON emoncms is sent, or null when no reading is present. Absent readings are left out. */
export function buildPayload(h: HomeLive): string | null {
  const parts: string[] = []
  for (const [key, read, dp] of INPUTS) {
    const v = read(h)
    if (v !== null) parts.push(`"${key}":${v.toFixed(dp)}`)
  }
  return parts.length ? `{${parts.join(',')}}` : null
}

export const isAccepted = (body: string): boolean => {
  if (body.trim() === 'ok') return true
  try {
    return (JSON.parse(body) as { success?: unknown }).success === true
  } catch {
    return false
  }
}

export interface EmoncmsResult {
  success: boolean
  http_status: number
  response: string
}

export function validEmoncms(c: EmoncmsSettings): boolean {
  return (
    /^https?:\/\//.test(c.base_url) &&
    c.node.length > 0 &&
    Number.isInteger(c.interval_s) &&
    c.interval_s >= INTERVAL_MIN_S &&
    c.interval_s <= INTERVAL_MAX_S
  )
}

export class EmoncmsUploader {
  #config: EmoncmsSettings = { ...DEFAULT_EMONCMS }
  #buffer: { ts: number; payload: string }[] = []
  #capacity = 1
  #timer: NodeJS.Timeout | undefined
  #sendTimer: NodeJS.Timeout | undefined
  #backoff = 0
  #sending = false
  #testing = false
  #status = {
    lastSuccess: 0,
    lastError: null as (EmoncmsResult & { time: number }) | null,
    postsOk: 0,
    postsFailed: 0,
    dropped: 0,
    lastPayloadTs: 0,
    lastPayload: '',
  }

  constructor(
    private store: ConfigStore,
    private home: () => HomeLive,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async load(): Promise<void> {
    const s = await this.store.getSettings<EmoncmsSettings>('emoncms')
    if (s) this.#config = { ...DEFAULT_EMONCMS, ...s }
  }

  /** The configuration without the key. */
  configJson(): Record<string, unknown> {
    const c = this.#config
    return { enabled: c.enabled, base_url: c.base_url, key_set: c.api_key !== '', node: c.node, interval_s: c.interval_s }
  }

  /** Absent fields are kept; an empty api_key keeps the stored key. Returns false if invalid. */
  async update(patch: Partial<EmoncmsSettings>): Promise<boolean> {
    const next = { ...this.#config }
    if (patch.base_url !== undefined) next.base_url = patch.base_url
    if (patch.api_key) next.api_key = patch.api_key
    if (patch.node !== undefined) next.node = patch.node
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.interval_s !== undefined) next.interval_s = patch.interval_s
    if (!validEmoncms(next)) return false
    this.#config = next
    await this.store.putSettings('emoncms', next)
    this.#apply()
    return true
  }

  statusJson(): Record<string, unknown> {
    const s = this.#status
    let lastPayload: unknown = null
    try {
      lastPayload = s.lastPayload ? JSON.parse(s.lastPayload) : null
    } catch {
      lastPayload = null
    }
    return {
      last_success: s.lastSuccess || null,
      last_error: s.lastError,
      posts_ok: s.postsOk,
      posts_failed: s.postsFailed,
      dropped: s.dropped,
      buffered: this.#buffer.length,
      buffer_capacity: this.#capacity,
      inputs: INPUT_KEYS,
      last_payload_time: s.lastPayloadTs || null,
      last_payload: lastPayload,
    }
  }

  start(): void {
    this.#apply()
  }

  stop(): void {
    clearInterval(this.#timer)
    clearTimeout(this.#sendTimer)
    this.#timer = this.#sendTimer = undefined
  }

  #active(): boolean {
    const c = this.#config
    return c.enabled && c.api_key !== '' && c.base_url !== ''
  }

  #apply(): void {
    this.stop()
    this.#capacity = Math.max(1, Math.floor(BUFFER_SPAN_S / this.#config.interval_s))
    this.#buffer = []
    this.#backoff = 0
    if (!this.#active()) return
    this.#timer = setInterval(() => this.sample(), this.#config.interval_s * 1000)
    log.info('emoncms', `Uploading every ${this.#config.interval_s} s as node ${this.#config.node}`)
  }

  sample(): void {
    if (!clockIsSet()) return
    const payload = buildPayload(this.home())
    if (!payload) return
    this.#buffer.push({ ts: nowUnix(), payload })
    while (this.#buffer.length > this.#capacity) {
      this.#buffer.shift()
      this.#status.dropped++
    }
    this.#kick(0)
  }

  #kick(delay: number): void {
    if (this.#sendTimer || this.#sending) return
    this.#sendTimer = setTimeout(() => {
      this.#sendTimer = undefined
      void this.#drain()
    }, delay)
  }

  async #drain(): Promise<void> {
    const head = this.#buffer[0]
    if (!head || !this.#active()) return
    this.#sending = true
    let ok = false
    try {
      ok = (await this.#post(head.ts, head.payload)).success
    } finally {
      this.#sending = false
    }
    if (ok) {
      if (this.#buffer[0] === head) this.#buffer.shift()
      this.#backoff = 0
      if (this.#buffer.length) this.#kick(BACKFILL_PACE_MS)
    } else {
      this.#backoff = this.#backoff ? Math.min(this.#backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS
      this.#kick(this.#backoff)
    }
  }

  async #post(ts: number, payload: string): Promise<EmoncmsResult> {
    const c = this.#config
    const url = `${c.base_url.replace(/\/+$/, '')}/input/post`
    const body = new URLSearchParams({ node: c.node, fulljson: payload, time: String(ts) }).toString()
    let result: EmoncmsResult
    const send = () =>
      this.fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.api_key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
    try {
      let res: Response
      try {
        res = await send()
      } catch (e) {
        // A kept-alive connection the server has since closed fails at once; the
        // firmware retries that once on a fresh one. A timeout is left to the
        // backoff: retrying it would only hold the uploader for another 5 s.
        const name = (e as Error).name
        if (name === 'TimeoutError' || name === 'AbortError') throw e
        res = await send()
      }
      const text = (await res.text()).slice(0, RESPONSE_MAX)
      result = { success: res.status === 200 && isAccepted(text), http_status: res.status, response: text }
    } catch (e) {
      result = { success: false, http_status: 0, response: (e as Error).message.slice(0, RESPONSE_MAX) }
    }
    const now = nowUnix()
    this.#status.lastPayloadTs = ts
    this.#status.lastPayload = payload
    if (result.success) {
      this.#status.postsOk++
      this.#status.lastSuccess = now
    } else {
      this.#status.postsFailed++
      this.#status.lastError = { time: now, ...result }
      // The key is never logged; nor is the body.
      log.warn('emoncms', `Post failed (HTTP ${result.http_status})`)
    }
    return result
  }

  /**
   * POST /api/emoncms/test: send the current readings once, even while
   * disabled, so a key can be checked first. `sent` false means nothing was sent.
   */
  async test(): Promise<{ sent: boolean; busy?: boolean; result: EmoncmsResult }> {
    const fail = (response: string, busy = false) => ({ sent: false, busy, result: { success: false, http_status: 0, response } })
    if (this.#testing) return fail('A test is already in progress', true)
    if (!this.#config.api_key) return fail('No API key has been saved')
    if (!clockIsSet()) return fail('The clock has not been set yet')
    const payload = buildPayload(this.home())
    if (!payload) return fail('There are no readings to send')
    this.#testing = true
    try {
      return { sent: true, result: await this.#post(nowUnix(), payload) }
    } finally {
      this.#testing = false
    }
  }
}
