// Matter controller built on matter.js (replaces the esp-matter controller,
// subscription_manager.cpp, commands/* and the decoding half of
// attribute_data_cb in app_main.cpp).
//
// The monitor is a Matter *controller* only, as on the firmware: it commissions
// sensors, meters and heat pumps into its own fabric, reads their structure
// (the "interview"), and keeps a subscription to each. matter.js keeps the
// subscriptions and a cached copy of every attribute; attribute changes are
// routed here to the Heating model in the firmware's units.
//
// Subscription pacing and retries (subscription_manager.cpp) are matter.js's
// own. Its connection state is mapped onto the firmware's subscription events:
// Connected -> ESTABLISHED, leaving Connected -> TERMINATED, and a node that
// never connected falling back to waiting for discovery -> ATTEMPT_FAILED.

import {
  ChangeNotificationService,
  ClientNode,
  ControllerBehavior,
  Environment,
  Endpoint,
  NodeId,
  ServerNode,
  Seconds,
  StorageManager,
  VendorId,
} from '@matter/main'
import { NodeConnectionState } from '@matter/node'
import { MatterModel } from '@matter/model'
import { FabricAuthority, FabricBuilder, FabricManager } from '@matter/protocol'
import { FabricId, ManualPairingCodeCodec, QrPairingCodeCodec } from '@matter/types'
import { asBuffer, nextCertificateIdFor, operationalGroupKey, type FirmwareFabric } from './fabricImport.js'
import { HEAT_METER_ATTRS, HEAT_METER_BEHAVIOR_ID, HeatingMatterModel } from './heatMeterCluster.js'
import { HEAT_PUMP_MAX_MODES } from '../domain/home.js'
import type { Heating, HeatMeterAttr } from '../domain/heating.js'
import { DEVICE_TYPE_HEAT_PUMP, type NodeRegistry } from '../domain/nodes.js'
import {
  SUBLOG_ATTEMPT_FAILED,
  SUBLOG_ESTABLISHED,
  SUBLOG_REMOVED,
  SUBLOG_TERMINATED,
  type SubscriptionLog,
} from '../domain/subscriptionLog.js'
import { POWER_SOURCE_BATTERY, POWER_SOURCE_UNKNOWN, POWER_SOURCE_WIRED, type StoredEndpoint } from '../storage/index.js'
import { log } from '../util/log.js'

export interface MatterConfig {
  /** Directory for the fabric, credentials and peer cache. */
  storagePath: string
  fabricLabel: string
  fabricId: number
  /** UDP port for Matter operational traffic. */
  port: number
  regulatoryCountryCode: string
}

export class CommissionError extends Error {
  constructor(
    readonly kind: 'invalid_code' | 'timeout' | 'failed' | 'busy',
    message: string,
  ) {
    super(message)
  }
}

export interface CommissioningWindow {
  manualCode: string
  qrCode: string
  timeout: number
}

/** COMMISSIONING_TIMEOUT_MS on the firmware. */
export const COMMISSIONING_TIMEOUT_S = 75
/** kCommissioningWindowTimeoutSeconds. */
export const COMMISSIONING_WINDOW_S = 900

const toNum = (v: unknown): number | null =>
  typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : null

/** A bitmap as matter.js decodes it ({heat: true, ...}) or a number, back to the number. */
function bitmap(v: unknown, bits: string[]): number | null {
  if (typeof v === 'number') return v
  if (v === null || typeof v !== 'object') return null
  let n = 0
  bits.forEach((name, i) => {
    if ((v as Record<string, unknown>)[name]) n |= 1 << i
  })
  return n
}

/** Thermostat RelayStateBitmap, bit order. */
const RELAY_STATE_BITS = ['heat', 'cool', 'fan', 'heatStage2', 'coolStage2', 'fanStage2', 'fanStage3']
/** WaterHeaterManagement WaterHeaterHeatSourceBitmap, bit order. */
const HEAT_SOURCE_BITS = ['immersionElement1', 'immersionElement2', 'heatPump', 'boiler', 'other']

/** Decode a QR ("MT:...") or manual (11/21-digit) pairing code. */
export function parsePairingCode(code: string): { passcode: number; discriminator?: number; shortDiscriminator?: number } {
  const trimmed = code.trim()
  try {
    if (trimmed.toUpperCase().startsWith('MT:')) {
      const qr = QrPairingCodeCodec.decode(trimmed)[0]
      return { passcode: qr.passcode, discriminator: qr.discriminator }
    }
    const manual = ManualPairingCodeCodec.decode(trimmed.replace(/[\s-]/g, ''))
    return { passcode: manual.passcode, discriminator: manual.discriminator, shortDiscriminator: manual.shortDiscriminator }
  } catch (e) {
    throw new CommissionError('invalid_code', `Invalid onboarding payload: ${(e as Error).message}`)
  }
}

export class MatterController {
  #server: ServerNode | undefined
  #commissioning = false
  #windowBusy = false
  /** Peers whose connection state we follow. */
  #watched = new WeakSet<ClientNode>()
  /** Nodes that have connected at least once since start. */
  #everConnected = new Set<number>()

  constructor(
    private config: MatterConfig,
    private nodes: NodeRegistry,
    private heating: Heating,
    private sublog: SubscriptionLog,
  ) {}

  get started(): boolean {
    return this.#server !== undefined
  }

  /** Create (but do not start) the controller node over the configured storage. */
  async #createNode(controllerExtra: Record<string, unknown> = {}): Promise<ServerNode> {
    const environment = Environment.default
    environment.vars.set('storage.path', this.config.storagePath)
    // Peers restored from storage are rebuilt before ControllerBehavior (which
    // installs its `matter` model) starts, so they would get the standard model
    // and the heat meter's cluster would come up unnamed (cluster$fff1fc01).
    // Putting the model in the environment first gives every peer the cluster.
    environment.set(MatterModel, HeatingMatterModel)
    // matter.js logs at debug by default; MATTER_LOG_LEVEL=debug|info|notice|warn|error overrides.
    environment.vars.set('log.level', process.env.MATTER_LOG_LEVEL ?? 'notice')

    return (await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
      environment,
      id: 'heating-monitor-controller',
      network: { port: this.config.port },
      commissioning: { enabled: false },
      basicInformation: {
        vendorName: 'Heating Monitor',
        productName: 'Heating Monitor Controller',
        nodeLabel: this.config.fabricLabel.slice(0, 32),
      },
      controller: {
        adminFabricLabel: this.config.fabricLabel,
        nodeIdAssignment: 'sequential',
        // Teaches peers the heat meter's custom cluster, so its attributes arrive by name.
        matter: HeatingMatterModel,
        ...controllerExtra,
      },
    } as never)) as ServerNode
  }

  async start(): Promise<void> {
    // matter.js does not persist this option; the registry carries the sequence
    // (continuing the firmware's, after an import) so ids are never reused.
    const server = await this.#createNode({ nextNodeId: NodeId(this.nodes.nextNodeId) })

    // Finds our fabric by its root certificate (an imported one included) and
    // issues the controller a fresh NOC; creates a new fabric on first run.
    const fabricAuthority = await server.env.load(FabricAuthority)
    await fabricAuthority.defaultFabric({
      adminFabricLabel: this.config.fabricLabel,
      adminFabricId: FabricId(BigInt(this.config.fabricId)),
    })

    const changes = server.env.get(ChangeNotificationService)
    changes.change.on(change => {
      try {
        if (change.kind === 'update') this.onUpdate(change.endpoint, change.behavior.id, change.properties)
        else if (change.kind === 'readable') this.seedEndpoint(change.endpoint)
      } catch (e) {
        log.warn('matter', `Change handler failed: ${(e as Error).message}`)
      }
    })

    await server.start()
    this.#server = server
    log.info('matter', `Controller online; ${server.peers.commissioned.length} commissioned peer(s)`)

    for (const peer of server.peers.commissioned) {
      this.watch(peer)
      this.seedPeer(peer)
      this.adoptIfUnknown(peer)
    }
  }

  /**
   * A peer the registry does not know (one adopted from the firmware's fabric)
   * is interviewed once its structure has been read.
   */
  private adoptIfUnknown(peer: ClientNode): void {
    const nodeId = MatterController.peerNodeId(peer)
    if (nodeId === undefined || this.nodes.find(nodeId)?.endpoints.length) return
    const run = () =>
      this.interview(nodeId)
        .then(() => log.info('matter', `Adopted node ${nodeId}`))
        .catch(e => log.warn('matter', `Reading node ${nodeId} failed: ${(e as Error).message}`))
    if (peer.lifecycle.isSeeded) void run()
    else peer.lifecycle.seeded.once(() => void run())
  }

  /** Follow a peer's connection, as the firmware's subscription callbacks did. */
  private watch(peer: ClientNode): void {
    if (this.#watched.has(peer)) return
    this.#watched.add(peer)
    const nodeId = MatterController.peerNodeId(peer)
    if (nodeId === undefined) return
    const apply = (state: NodeConnectionState) => {
      const live = this.nodes.live(nodeId)
      const was = live.hasSubscription
      if (state === NodeConnectionState.Connected) {
        if (!was) {
          this.#everConnected.add(nodeId)
          this.sublog.record(nodeId, SUBLOG_ESTABLISHED)
          this.heating.onSubscription(nodeId, true)
          this.seedPeer(peer)
        }
        return
      }
      const pending = state === NodeConnectionState.Reconnecting
      if (was) this.sublog.record(nodeId, SUBLOG_TERMINATED)
      else if (state === NodeConnectionState.WaitingForDeviceDiscovery && live.pending) {
        this.sublog.record(nodeId, SUBLOG_ATTEMPT_FAILED, 0, 'The device could not be reached')
      }
      if (was || live.pending !== pending) this.heating.onSubscription(nodeId, false, pending)
    }
    peer.lifecycle.connectionStateChanged.on(apply)
    apply(peer.lifecycle.connectionState)
  }

  /**
   * Take over the ESP32 firmware's fabric: install its certificate authority
   * and fabric (same root, fabric id, controller node id and IPK) into empty
   * matter.js storage and register its devices as commissioned peers. Runs
   * offline -- nothing is advertised or contacted; the next start() connects.
   */
  async importFirmwareFabric(f: FirmwareFabric): Promise<{ peers: number; compressedFabricId: string }> {
    if (this.#server) throw new Error('Stop the controller before importing a fabric')
    if (!f.icacKeyPair && !f.rootKeyPair) throw new Error('No CA key to issue certificates with')
    // Continue the firmware's node-id sequence so a re-used id never meets old history.
    const next = Math.max(f.nextNodeId ?? 1, this.nodes.nextNodeId, ...f.nodeIds.map(n => n + 1))
    const server = await this.#createNode({ nextNodeId: NodeId(next) })
    try {
      const certs = server.env.get(StorageManager).createContext('certificates')
      if (Object.keys(await certs.values()).length > 0) {
        throw new Error('This data directory already has a Matter certificate authority; import into an empty one')
      }
      const u8 = (b: Buffer) => new Uint8Array(b)
      const kp = (k: { publicKey: Buffer; privateKey: Buffer }) => ({ publicKey: u8(k.publicKey), privateKey: u8(k.privateKey) })
      await certs.set({
        rootCertId: f.rootCertId,
        rootKeyIdentifier: u8(f.rootKeyIdentifier),
        rootCertBytes: u8(f.rcac),
        nextCertificateId: nextCertificateIdFor(f),
        rootKeyPair: kp(f.rootKeyPair),
        ...(f.icac && f.icacKeyPair && f.icacKeyIdentifier && f.icacCertId !== undefined
          ? { icacCertId: f.icacCertId, icacKeyPair: kp(f.icacKeyPair), icacKeyIdentifier: u8(f.icacKeyIdentifier), icacCertBytes: u8(f.icac) }
          : {}),
      } as never)

      const authority = await server.env.load(FabricAuthority)
      if (!asBuffer(authority.ca.rootCert).equals(f.rcac)) throw new Error('Imported CA did not load')
      if (authority.fabrics.length > 0) throw new Error('This data directory already has a controller fabric')

      const fabrics = server.env.get(FabricManager)
      const builder = await FabricBuilder.create(fabrics.crypto)
      await builder.setRootCert(u8(f.rcac))
      builder
        .setRootNodeId(NodeId(f.controllerNodeId))
        .setIdentityProtectionKey(u8(f.ipk))
        .setRootVendorId(VendorId(f.vendorId))
        .setLabel(this.config.fabricLabel)
      await builder.setOperationalCert(
        await authority.ca.generateNoc(builder.publicKey, FabricId(f.fabricId), NodeId(f.controllerNodeId)),
        authority.ca.icacCert,
      )
      const fabric = await builder.build(fabrics.allocateFabricIndex())

      // matter.js must derive the same identity the devices know.
      const cfid = Buffer.alloc(8)
      cfid.writeBigUInt64BE(BigInt(fabric.globalId))
      if (!cfid.equals(f.compressedFabricId)) throw new Error('Compressed fabric id mismatch after import')
      if (!asBuffer(fabric.operationalIdentityProtectionKey).equals(operationalGroupKey(f.ipk, f.compressedFabricId))) {
        throw new Error('Operational IPK mismatch after import')
      }
      fabrics.addFabric(fabric)
      await fabric.persist(false)

      for (const id of f.nodeIds) {
        const peer = await server.peers.forAddress(fabric.addressOf(NodeId(id)))
        await peer.set({ network: { autoSubscribe: true } } as never)
      }
      await this.nodes.reserveNodeIdsBelow(next)
      log.info('matter', `Imported fabric ${cfid.toString('hex').toUpperCase()} with ${f.nodeIds.length} peer(s)`)
      return { peers: f.nodeIds.length, compressedFabricId: cfid.toString('hex').toUpperCase() }
    } finally {
      await server.close()
    }
  }

  async stop(): Promise<void> {
    await this.#server?.close()
    this.#server = undefined
  }

  private get server(): ServerNode {
    if (!this.#server) throw new Error('Matter controller not started')
    return this.#server
  }

  // ---- peer helpers ---------------------------------------------------------------

  static peerNodeId(peer: ClientNode): number | undefined {
    const id = peer.peerAddress?.nodeId
    return id === undefined ? undefined : Number(id)
  }

  peer(nodeId: number): ClientNode | undefined {
    return this.#server?.peers.commissioned.find(p => MatterController.peerNodeId(p) === nodeId)
  }

  private peerOf(endpoint: Endpoint): ClientNode | undefined {
    let e: Endpoint | undefined = endpoint
    while (e && !(e instanceof ClientNode)) e = e.owner
    return e
  }

  /** All endpoints of a peer (the root node itself is endpoint 0). */
  private endpointsOf(peer: ClientNode): Endpoint[] {
    const out = new Map<number, Endpoint>()
    const visit = (e: Endpoint) => {
      const n = e.maybeNumber
      if (n === undefined || out.has(n)) return
      out.set(n, e)
      for (const child of e.parts) visit(child as Endpoint)
    }
    visit(peer as unknown as Endpoint)
    for (const e of peer.endpoints) visit(e as Endpoint)
    return [...out.values()].sort((a, b) => a.maybeNumber! - b.maybeNumber!)
  }

  // ---- value routing (attribute_data_cb) -------------------------------------------

  /**
   * Re-route a node's cached attribute values, as if just reported: for a pick
   * that changed to a node already subscribed (the firmware resubscribed it).
   */
  reseed(nodeId: number): void {
    const peer = this.peer(nodeId)
    if (peer) this.seedPeer(peer)
  }

  private seedPeer(peer: ClientNode): void {
    for (const e of this.endpointsOf(peer)) this.seedEndpoint(e)
  }

  private static ROUTED = [
    'temperatureMeasurement',
    'electricalPowerMeasurement',
    HEAT_METER_BEHAVIOR_ID,
    'thermostat',
    'waterHeaterManagement',
    'waterHeaterMode',
    'commodityPrice',
    'powerSource',
    'booleanState',
    'relativeHumidityMeasurement',
  ]

  private seedEndpoint(endpoint: Endpoint): void {
    for (const behaviorId of MatterController.ROUTED) this.onUpdate(endpoint, behaviorId, undefined)
  }

  private onUpdate(endpoint: Endpoint, behaviorId: string, properties: string[] | undefined): void {
    if (!MatterController.ROUTED.includes(behaviorId)) return
    const peer = this.peerOf(endpoint)
    const nodeId = peer ? MatterController.peerNodeId(peer) : undefined
    const endpointId = endpoint.maybeNumber
    if (nodeId === undefined || endpointId === undefined || !this.nodes.find(nodeId)) return
    const state = endpoint.maybeStateOf(behaviorId) as Record<string, unknown> | undefined
    if (!state) return
    // Present in this change (or, when seeding, in the state at all).
    const has = (attr: string) => (properties ? properties.includes(attr) : state[attr] !== undefined)
    const h = this.heating
    h.seen(nodeId)

    switch (behaviorId) {
      case 'temperatureMeasurement':
        if (has('measuredValue')) h.onTemperature(nodeId, endpointId, toNum(state.measuredValue))
        break

      case 'electricalPowerMeasurement':
        for (const attr of ['voltage', 'activeCurrent', 'activePower'] as const) {
          if (has(attr)) h.onElectrical(nodeId, endpointId, attr, toNum(state[attr]))
        }
        break

      case HEAT_METER_BEHAVIOR_ID:
        for (const attr of HEAT_METER_ATTRS) {
          if (has(attr)) h.onHeatMeter(nodeId, endpointId, attr as HeatMeterAttr, toNum(state[attr]))
        }
        break

      case 'thermostat':
      case 'waterHeaterManagement':
      case 'waterHeaterMode': {
        // Kept for heat pump nodes only, picked or not.
        if (!this.nodes.hasDeviceType(nodeId, DEVICE_TYPE_HEAT_PUMP)) break
        const patch: Parameters<Heating['onHeatPump']>[2] = {}
        if (behaviorId === 'thermostat') {
          if (has('localTemperature')) patch.localTemperature = toNum(state.localTemperature)
          if (has('occupiedHeatingSetpoint')) patch.heatingSetpoint = toNum(state.occupiedHeatingSetpoint)
          if (has('systemMode')) patch.systemMode = toNum(state.systemMode)
          if (has('thermostatRunningState')) patch.runningState = bitmap(state.thermostatRunningState, RELAY_STATE_BITS)
        } else if (behaviorId === 'waterHeaterManagement') {
          if (has('heatDemand')) patch.heatDemand = bitmap(state.heatDemand, HEAT_SOURCE_BITS)
          if (has('boostState')) patch.boostState = toNum(state.boostState)
        } else {
          if (has('supportedModes') && Array.isArray(state.supportedModes)) {
            patch.supportedModes = state.supportedModes.slice(0, HEAT_PUMP_MAX_MODES).map(m => {
              const mo = m as Record<string, unknown>
              return { mode: toNum(mo.mode) ?? 0, label: String(mo.label ?? '').slice(0, 64) }
            })
          }
          if (has('currentMode')) patch.waterHeaterMode = toNum(state.currentMode)
        }
        if (Object.keys(patch).length) h.onHeatPump(nodeId, endpointId, patch)
        break
      }

      case 'booleanState':
        // Kept for heat pump nodes only: their "Defrost" endpoint is the defrost flag.
        if (!this.nodes.hasDeviceType(nodeId, DEVICE_TYPE_HEAT_PUMP)) break
        if (has('stateValue')) h.onHeatPump(nodeId, endpointId, { stateValue: typeof state.stateValue === 'boolean' ? state.stateValue : null })
        break

      case 'relativeHumidityMeasurement':
        if (has('measuredValue')) h.onHumidity(nodeId, endpointId, toNum(state.measuredValue))
        break

      case 'commodityPrice': {
        const patch: Parameters<Heating['onCommodityPrice']>[2] = {}
        if (has('tariffUnit')) patch.tariffUnit = toNum(state.tariffUnit)
        if (has('currency')) {
          const c = state.currency as Record<string, unknown> | null
          patch.currency = c ? { currency: toNum(c.currency) ?? 0, decimalPoints: toNum(c.decimalPoints) ?? 0 } : null
        }
        if (has('currentPrice')) {
          // A null price, or one with no Price, clears the reading rather than keeping the last.
          const p = state.currentPrice as Record<string, unknown> | null
          patch.price = p ? toNum(p.price) : null
        }
        if (Object.keys(patch).length) h.onCommodityPrice(nodeId, endpointId, patch)
        break
      }

      case 'powerSource': {
        const patch: { percent?: number | null; voltage?: number | null } = {}
        if (has('batPercentRemaining')) {
          const v = toNum(state.batPercentRemaining)
          patch.percent = v === null ? null : v / 2
        }
        if (has('batVoltage')) patch.voltage = toNum(state.batVoltage)
        if (Object.keys(patch).length) h.onBattery(nodeId, endpointId, patch)
        break
      }
    }
  }

  // ---- operations -------------------------------------------------------------

  get commissioning(): boolean {
    return this.#commissioning
  }

  /** Commission a device already on the IP network from a QR or manual code. Returns its node id. */
  async commission(pairingCode: string): Promise<number> {
    if (this.#commissioning) throw new CommissionError('busy', 'Commissioning is already in progress')
    const code = parsePairingCode(pairingCode)
    this.#commissioning = true
    log.info('matter', 'Commissioning on-network device')
    try {
      let peer: ClientNode
      try {
        peer = await this.server.peers.commission({
          passcode: code.passcode,
          ...(code.discriminator !== undefined ? { discriminator: code.discriminator } : { shortDiscriminator: code.shortDiscriminator }),
          discoveryCapabilities: { onIpNetwork: true },
          timeout: Seconds(COMMISSIONING_TIMEOUT_S),
          autoSubscribe: true,
          regulatoryCountryCode: this.config.regulatoryCountryCode,
          // Like the firmware, accept test/uncertified devices.
          onAttestationFailure: () => true,
        } as never)
      } catch (e) {
        const msg = (e as Error).message ?? String(e)
        if (/timeout|timed out|not found|no device/i.test(msg)) throw new CommissionError('timeout', `Commissioning timed out: ${msg}`)
        throw new CommissionError('failed', `Commissioning failed: ${msg}`)
      }
      const nodeId = MatterController.peerNodeId(peer)
      if (nodeId === undefined) throw new CommissionError('failed', 'Commissioned node has no operational address')
      const isIcd = peer.maybeStateOf('icdManagement') !== undefined
      await this.nodes.add(nodeId, isIcd)
      await this.interview(nodeId)
      this.watch(peer)
      this.seedPeer(peer)
      log.info('matter', `Commissioned node ${nodeId}`)
      return nodeId
    } finally {
      this.#commissioning = false
    }
  }

  /**
   * The interview: BasicInformation on the root, then per endpoint its device
   * types, a name (FixedLabel, else bridged NodeLabel, else the first labelled
   * semantic tag) and power source.
   */
  async interview(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (!peer) throw new CommissionError('failed', `Node ${nodeId} not found`)
    if (!peer.lifecycle.isSeeded) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timed out waiting for node structure')), 60_000)
        peer.lifecycle.seeded.once(() => {
          clearTimeout(t)
          resolve()
        })
      })
    }
    const str = (v: unknown) => (typeof v === 'string' && v.length ? v : null)
    const basic = (peer.maybeStateOf('basicInformation') ?? {}) as Record<string, unknown>
    const thread = (peer.maybeStateOf('threadNetworkDiagnostics') ?? {}) as Record<string, unknown>
    const powerSourceOf = (e: Endpoint): number => {
      const ps = e.maybeStateOf('powerSource') as Record<string, unknown> | undefined
      if (!ps) return POWER_SOURCE_UNKNOWN
      const fm = ps.featureMap
      const wired = typeof fm === 'number' ? (fm & 1) !== 0 : !!(fm as Record<string, unknown> | undefined)?.wired
      return wired ? POWER_SOURCE_WIRED : POWER_SOURCE_BATTERY
    }

    let nodePower = POWER_SOURCE_UNKNOWN
    const endpoints: StoredEndpoint[] = []
    for (const e of this.endpointsOf(peer)) {
      const id = e.maybeNumber!
      const power = powerSourceOf(e)
      if (id === 0) {
        nodePower = power
        continue
      }
      const d = (e.maybeStateOf('descriptor') ?? {}) as Record<string, unknown>
      const fixed = (e.maybeStateOf('fixedLabel') ?? {}) as Record<string, unknown>
      const bridged = (e.maybeStateOf('bridgedDeviceBasicInformation') ?? {}) as Record<string, unknown>
      const deviceTypes = Array.isArray(d.deviceTypeList)
        ? d.deviceTypeList.map(dt => toNum((dt as Record<string, unknown>).deviceType)).filter((x): x is number => x !== null)
        : []
      const labels = Array.isArray(fixed.labelList) ? (fixed.labelList as Record<string, unknown>[]) : []
      const tags = Array.isArray(d.tagList) ? (d.tagList as Record<string, unknown>[]) : []
      const name =
        str(labels[0]?.value) ?? str(bridged.nodeLabel) ?? tags.map(t => str(t.label)).find(l => l !== null) ?? null
      endpoints.push({ endpointId: id, name, powerSource: power, deviceTypes })
    }
    await this.nodes.applyInterview(nodeId, {
      vendorName: str(basic.vendorName),
      productName: str(basic.productName),
      label: str(basic.nodeLabel),
      powerSource: nodePower,
      extAddress: toNum(thread.extAddress) ?? 0,
      endpoints,
    })
  }

  /** Identify for 5 s on endpoint 0, as identify_command.cpp does. */
  async identify(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (!peer) throw new Error(`Node ${nodeId} not found`)
    const commands = peer.commandsOf('identify') as Record<string, (arg: unknown) => Promise<unknown>>
    if (!commands?.identify) throw new Error('The device has no Identify cluster on endpoint 0')
    await commands.identify({ identifyTime: 5 })
  }

  /** Remove a node: decommission (RemoveFabric) if reachable, else forget it locally. */
  async remove(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (peer) {
      try {
        await peer.decommission()
      } catch (e) {
        log.warn('matter', `Unpair of node ${nodeId} failed (${(e as Error).message}); forgetting locally`)
        await peer.delete().catch(() => undefined)
      }
    }
    this.sublog.record(nodeId, SUBLOG_REMOVED)
    this.#everConnected.delete(nodeId)
  }

  /** Open an Enhanced Commissioning Window so a second controller can join (multi-admin). */
  async openCommissioningWindow(nodeId: number): Promise<CommissioningWindow> {
    if (this.#windowBusy) throw new CommissionError('busy', 'A commissioning window request is already in progress')
    const peer = this.peer(nodeId)
    if (!peer) throw new CommissionError('failed', `Node ${nodeId} not found`)
    this.#windowBusy = true
    try {
      const w = await peer.openEnhancedCommissioningWindow(Seconds(COMMISSIONING_WINDOW_S))
      return { manualCode: w.manualPairingCode, qrCode: w.qrPairingCode, timeout: COMMISSIONING_WINDOW_S }
    } catch (e) {
      const msg = (e as Error).message ?? String(e)
      if (/timeout|timed out/i.test(msg)) throw new CommissionError('timeout', "The device didn't respond in time")
      throw new CommissionError('failed', `Failed to open commissioning window: ${msg}`)
    } finally {
      this.#windowBusy = false
    }
  }

  /** PUT /api/nodes/:id/subscribe: make sure the node's subscription is up. */
  async subscribe(nodeId: number): Promise<void> {
    const peer = this.peer(nodeId)
    if (!peer) throw new Error(`Node ${nodeId} not found`)
    this.watch(peer)
    if (!peer.lifecycle.isConnected) await peer.enable()
    this.seedPeer(peer)
  }

  /** Delete every peer and the fabric data (factory reset). */
  async eraseAll(): Promise<void> {
    if (this.#server) {
      for (const peer of [...this.#server.peers.commissioned]) await peer.delete().catch(() => undefined)
      await this.#server.erase()
      this.#server = undefined
    }
  }
}
