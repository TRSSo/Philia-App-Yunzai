import type { Socket as NetSocket } from "node:net"
import * as Connect from "philia/connect"
import type { Client, type as ConnectType } from "philia/connect/common"
import type { Logger } from "philia/logger"
import type { BaseContext } from "philia/plugin/context.js"
import { normalizeEvent, EventHandle as ProtocolEventHandle } from "philia/protocol/common"
import type * as Philia from "philia/protocol/type"
import { ulid } from "ulid"
import { resolveBridgeEndpoints, type YunzaiConfig } from "./config.js"
import { redactEndpoint } from "./util.js"

const MAX_PENDING_EVENTS = 256
const DEFAULT_FLUSH_DELAY_MS = 150
const DEFAULT_RECONNECT_DELAY_MS = 1000
const DEFAULT_SEND_TIMEOUT_MS = 1200

export interface BridgeTuning {
  /** `receiveEvent` 响应返回后冲刷缓冲事件的延迟毫秒数（确保下游 `await bot.login()` 完成后再投递） */
  flushDelayMs?: number
  /** 首次建连失败后的重连间隔毫秒数 */
  reconnectDelayMs?: number
  /** RPC 握手与单次发送超时毫秒数（断线重连亦以此作为初始退避基准） */
  sendTimeoutMs?: number
}

export interface BotBridgeSessionInfo {
  selfId: string
  selfName: string
  open: boolean
  subscribed: boolean
  queuedEvents: number
}

export interface BridgeMetrics {
  txEvents: number
  rxApiCalls: number
  reconnects: number
  droppedEvents: number
}

export interface BridgeSnapshot {
  bridgeType: YunzaiConfig["bridge_type"]
  endpoint: string
  sessions: BotBridgeSessionInfo[]
  metrics: BridgeMetrics
}

function isClientTransportReady(
  client?: Connect.Socket.Client | Connect.WebSocket.Client,
): boolean {
  if (!client?.open) return false
  const raw = client.event as unknown as
    | (Partial<NetSocket> & { readyState?: string | number })
    | undefined
  if (!raw) return false
  if (typeof raw.readyState === "number") {
    // WebSocket.OPEN === 1
    return raw.readyState === 1
  }
  if (raw.destroyed || raw.writable === false) return false
  if (typeof raw.readyState === "string" && raw.readyState !== "open") return false
  return true
}

export class BotBridgeSession {
  readonly activePeers = new Set<Client>()
  readonly eventHandle: ProtocolEventHandle
  bridgeClient?: Connect.Socket.Client | Connect.WebSocket.Client
  subscribed = false
  pendingEvents: Philia.Event.Event[] = []
  private stopped = false
  private hadInitialConnect = false
  private flushTimer?: NodeJS.Timeout

  constructor(
    public upstream: BaseContext,
    private readonly bridge: YunzaiBridge,
  ) {
    this.eventHandle = new ProtocolEventHandle({
      clients: this.activePeers,
    } as unknown as ConstructorParameters<typeof ProtocolEventHandle>[0])
  }

  start(): void {
    if (this.stopped || this.bridgeClient) return
    const target = this.bridge.clientTarget
    const token = this.bridge.accessToken
    const logger = this.upstream.logger

    const handles: ConnectType.HandleMap = {
      receiveEvent: (
        req: { event: Philia.Event.Handle[]; resume_from_seq?: number },
        peer: Client,
      ) => {
        this.activePeers.add(peer)
        const list = this.eventHandle.receive(req?.event ?? [], peer, req?.resume_from_seq)
        this.subscribed = true
        clearTimeout(this.flushTimer)
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined
          this.flushPending()
        }, this.bridge.flushDelayMs)
        this.flushTimer.unref()
        return list
      },
      unreceiveEvent: (req: { event: Philia.Event.Handle[] }, peer: Client) => {
        return this.eventHandle.unreceive(req?.event ?? [], peer)
      },
      getReceiveEventList: (_req: unknown, peer: Client) => {
        return this.eventHandle.getList(peer)
      },
      default: async (name: string, data: unknown) => {
        this.bridge.metrics.rxApiCalls++
        if (name === "getSelfInfo") {
          return this.upstream.client.request("getSelfInfo", data).catch(() => this.upstream.self)
        }
        return this.upstream.client.request(name, data)
      },
    }

    const opts: ConnectType.Options = {
      ...(token ? { access_token: token } : {}),
      reconnect: this.bridge.reconnectDelayMs,
      timeout: { send: this.bridge.sendTimeoutMs, wait: 60_000, idle: 300_000 },
      meta: {
        id: ulid(),
        name: `Philia-App-Yunzai:${this.upstream.self.id}`,
      },
      connected_fn: client => {
        if (this.hadInitialConnect) {
          this.bridge.metrics.reconnects++
        }
        this.hadInitialConnect = true
        this.activePeers.add(client)
      },
      closed_fn: client => {
        clearTimeout(this.flushTimer)
        this.flushTimer = undefined
        this.activePeers.delete(client)
        this.subscribed = false
      },
    }

    const client =
      this.bridge.config.bridge_type === "WebSocket"
        ? new Connect.WebSocket.Client(logger, handles, opts)
        : new Connect.Socket.Client(logger, handles, opts)
    this.bridgeClient = client
    client.connect(target)
  }

  enqueueEvent(rawEvent: Philia.Event.Event): void {
    if (this.stopped) return
    const cloned = normalizeEvent({ ...rawEvent })
    delete (cloned as { seq?: number }).seq

    if (
      this.subscribed &&
      !this.flushTimer &&
      isClientTransportReady(this.bridgeClient) &&
      this.activePeers.size > 0
    ) {
      this.bridge.metrics.txEvents++
      this.eventHandle.handle(cloned)
      return
    }

    if (this.pendingEvents.length >= MAX_PENDING_EVENTS) {
      this.pendingEvents.shift()
      this.bridge.metrics.droppedEvents++
    }
    this.pendingEvents.push(cloned)
  }

  private flushPending(): void {
    if (
      !this.subscribed ||
      !isClientTransportReady(this.bridgeClient) ||
      this.pendingEvents.length === 0
    ) {
      return
    }
    const batch = this.pendingEvents.splice(0, this.pendingEvents.length)
    for (const ev of batch) {
      this.bridge.metrics.txEvents++
      this.eventHandle.handle(ev)
    }
  }

  reconnect(): void {
    this.closeClientForce()
    if (!this.stopped) {
      this.start()
    }
  }

  private detachClient(): Connect.Socket.Client | Connect.WebSocket.Client | undefined {
    clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    const cli = this.bridgeClient
    this.bridgeClient = undefined
    this.subscribed = false
    this.activePeers.clear()
    return cli
  }

  private closeClientForce(): void {
    const cli = this.detachClient()
    if (cli) {
      cli.prepareClose()
      cli.forceClose()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.pendingEvents.length = 0
    const cli = this.detachClient()
    if (cli) {
      await Promise.race([
        cli.close().catch(() => {}),
        new Promise<void>(resolve => {
          const t = setTimeout(() => {
            cli.forceClose()
            resolve()
          }, 250)
          t.unref()
        }),
      ])
    }
  }

  snapshot(): BotBridgeSessionInfo {
    return {
      selfId: String(this.upstream.self.id),
      selfName: String(this.upstream.self.name ?? this.upstream.self.id),
      open: isClientTransportReady(this.bridgeClient),
      subscribed: this.subscribed,
      queuedEvents: this.pendingEvents.length,
    }
  }
}

/**
 * 原生 Philia 协议多账号桥接器：
 * 将连接到当前应用端的每个上游实现端（Impl）一对一桥接至 TRSS-Yunzai 的 `Yunzai-Philia-Plugin` 服务端，
 * 支持全量 API 透传、断线自动重连与启动期事件缓冲队列。
 */
export class YunzaiBridge {
  readonly sessions = new Map<Client, BotBridgeSession>()
  readonly metrics: BridgeMetrics = {
    txEvents: 0,
    rxApiCalls: 0,
    reconnects: 0,
    droppedEvents: 0,
  }
  readonly flushDelayMs: number
  readonly reconnectDelayMs: number
  readonly sendTimeoutMs: number
  clientTarget: string
  accessToken?: string
  private started = false

  constructor(
    public config: YunzaiConfig,
    public logger: Logger,
    tuning: BridgeTuning = {},
  ) {
    const endpoints = resolveBridgeEndpoints(config)
    this.clientTarget = endpoints.clientTarget
    this.accessToken = config.bridge_token?.trim() || undefined
    this.flushDelayMs = Math.max(20, tuning.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS)
    this.reconnectDelayMs = Math.max(50, tuning.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS)
    this.sendTimeoutMs = Math.max(100, tuning.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS)
  }

  /** 更新桥接目标与鉴权令牌（由托管模式 preseed 完成后注入） */
  updateCredentials(clientTarget: string, accessToken?: string): void {
    const changed = this.clientTarget !== clientTarget || this.accessToken !== accessToken
    this.clientTarget = clientTarget
    this.accessToken = accessToken
    if (changed && this.started) {
      this.reconnectAll()
    }
  }

  start(): void {
    this.started = true
    for (const session of this.sessions.values()) {
      session.start()
    }
  }

  async stop(): Promise<void> {
    this.started = false
    const list = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(list.map(session => session.stop()))
  }

  attachUpstream(ctx: BaseContext): void {
    const existing = this.sessions.get(ctx.client)
    if (existing) {
      existing.upstream = ctx
      if (this.started) existing.start()
      return
    }
    const session = new BotBridgeSession(ctx, this)
    this.sessions.set(ctx.client, session)
    if (this.started) {
      session.start()
    }
  }

  detachUpstream(client: Client): void {
    const session = this.sessions.get(client)
    if (!session) return
    this.sessions.delete(client)
    void session.stop()
  }

  forwardEvent(client: Client, event: Philia.Event.Event, fallbackCtx?: BaseContext): void {
    let session = this.sessions.get(client)
    if (!session && fallbackCtx) {
      this.attachUpstream(fallbackCtx)
      session = this.sessions.get(client)
    }
    if (!session) {
      this.metrics.droppedEvents++
      return
    }
    session.enqueueEvent(event)
  }

  reconnectAll(): void {
    for (const session of this.sessions.values()) {
      session.reconnect()
    }
  }

  snapshot(): BridgeSnapshot {
    return {
      bridgeType: this.config.bridge_type,
      endpoint: redactEndpoint(this.clientTarget, this.accessToken),
      sessions: Array.from(this.sessions.values(), s => s.snapshot()),
      metrics: { ...this.metrics },
    }
  }
}
