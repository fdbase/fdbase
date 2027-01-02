/**
 * Live Browser E2EE WebSocket Transport (`E2eeWssTransport`, ADR-0009 §3).
 * Pure WebCrypto Noise_IK + Relay Wire v1 Binary frames (0x10/0x11/0x12) +
 * PrioritySendQueue + multiplexed JSON RPC / SSE subscriptions (`boot_id` + `rev` catch-up).
 */
import {
  checkVersionFloor, E2EE_MIN_HOST_VERSION, E2EE_PROTOCOL_VERSION,
  NoiseIkHandshake, type NoiseTransportState, UpgradeRequiredError,
} from './noiseIk';
import {
  buildFdbaseSigCanonical, bytesToBase64Url, decodeRelayBinaryFrame, encodeRelayBinaryFrame,
  type ExportedKeyPair, formatFdbaseSigHeader, generateEd25519KeyPair, generateX25519KeyPair,
  PrioritySendQueue, RELAY_FRAME_TYPE, RELAY_MAX_FRAME_PAYLOAD_BYTES,
  type RelayFrameType, type SendPriority, sha256Hex, signFdbaseSig,
} from './remoteCrypto';
import type { FdbTransport, FdbTransportRequestOptions, TransportSseConnectionState, TransportSubscribeEventsOptions } from './transport';
import type { SystemEvent } from './types';

export interface WebSocketLike {
  binaryType: string; readonly readyState: number;
  send(data: string | ArrayBuffer | ArrayBufferView): void; close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null; onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null; onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}
export type WebSocketFactory = (url: string, protocols?: string[]) => WebSocketLike;
export type E2eeRouteKind = 'direct_wss' | 'relay';
export type E2eeTransportState = 'idle' | 'connecting' | 'handshaking' | 'ready' | 'reconnecting' | 'upgrade_required' | 'closed';
export interface RelayPresenceState { hostId: string; online: boolean; sessionEpoch: number; activeLinks: number; }
export interface E2eeWssTransportConfig {
  routeKind: E2eeRouteKind; url: string; hostId: string; hostStaticX25519Pub: Uint8Array;
  localStaticX25519?: ExportedKeyPair; localSignEd25519?: ExportedKeyPair;
  clientVersion?: string; protocolVersion?: number; minHostVersion?: string; linkId?: number;
  wsFactory?: WebSocketFactory; requestTimeoutMs?: number; heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number; reconnectMaxDelayMs?: number; lowPriorityChunkBytes?: number;
  randomFn?: () => number; onStateChange?: (state: E2eeTransportState) => void;
  onPresenceChange?: (presence: RelayPresenceState) => void; onUpgradeRequired?: (error: UpgradeRequiredError) => void;
}

interface PendingRpc { resolve: (res: Response) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }
interface ActiveSub {
  sub: string; token: string; spaceId: string | null; lastRev: number; lastBootId: string | null;
  onEvent: (ev: SystemEvent) => void; onRev?: (rev: number) => void; onBootId?: (bootId: string) => void;
  onConnectionStateChange?: (state: TransportSseConnectionState) => void; onError?: () => void;
}
interface QueuedFrame { frameType: RelayFrameType; plaintext: Uint8Array; }

const WS_OPEN = 1;
const enc = new TextEncoder();
const dec = new TextDecoder();
const isHighPriority = (path: string, len: number, chunkBytes: number): boolean =>
  len <= chunkBytes && !/\/(attachments|upload|blobs)/.test(path) &&
  (/\/(ping|healthz|approvals|stop|cancel|messages)/.test(path) || len <= 16 * 1024);
const asBytes = (d: unknown): Uint8Array | null =>
  d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
const randomNonce = (): string => { const b = new Uint8Array(12); globalThis.crypto.getRandomValues(b); return bytesToBase64Url(b); };

export class E2eeWssTransport implements FdbTransport {
  readonly mode = 'e2ee-wss' as const;
  private readonly cfg: E2eeWssTransportConfig;
  private readonly clientVersion: string;
  private readonly protocolVersion: number;
  private readonly minHostVersion: string;
  private readonly chunkBytes: number;
  private linkId: number;
  private handshakeSent = false;
  private readonly sendQueue = new PrioritySendQueue<QueuedFrame>(128);
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly subs = new Map<string, ActiveSub>();

  private currentUrl: string;
  private localStatic: ExportedKeyPair | null = null;
  private localSign: ExportedKeyPair | null = null;
  private ws: WebSocketLike | null = null;
  private handshake: NoiseIkHandshake | null = null;
  private noise: NoiseTransportState | null = null;
  private state: E2eeTransportState = 'idle';
  private presence: RelayPresenceState;
  private nextReqId = 1;
  private nextSubId = 1;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private connectPromise: Promise<void> | null = null;
  private resolveConnect: (() => void) | null = null;
  private rejectConnect: ((err: Error) => void) | null = null;
  private flushScheduled = false;
  private flushing = false;
  private disposed = false;
  private terminalError: Error | null = null;

  constructor(config: E2eeWssTransportConfig) {
    this.cfg = config; this.currentUrl = config.url;
    this.clientVersion = config.clientVersion ?? '1.0.0';
    this.protocolVersion = config.protocolVersion ?? E2EE_PROTOCOL_VERSION;
    this.minHostVersion = config.minHostVersion ?? E2EE_MIN_HOST_VERSION;
    this.linkId = config.linkId ?? (config.routeKind === 'relay' ? 1 : 0);
    this.chunkBytes = Math.max(1024, Math.min(config.lowPriorityChunkBytes ?? 240 * 1024, RELAY_MAX_FRAME_PAYLOAD_BYTES - 1024));
    this.presence = { hostId: config.hostId, online: false, sessionEpoch: 0, activeLinks: 0 };
  }

  getState(): E2eeTransportState { return this.state; }
  getPresence(): RelayPresenceState { return { ...this.presence }; }
  getActiveUrl(): string { return this.currentUrl; }
  private setState(next: E2eeTransportState): void { if (this.state !== next) { this.state = next; this.cfg.onStateChange?.(next); } }

  async connect(): Promise<void> {
    if (this.disposed) throw new Error('E2eeWssTransport is closed');
    if (this.terminalError) throw this.terminalError;
    if (this.state === 'ready' && this.noise) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<void>((res, rej) => { this.resolveConnect = res; this.rejectConnect = rej; });
    void this.openSocket();
    return this.connectPromise;
  }

  private async ensureKeys(): Promise<{ staticKp: ExportedKeyPair; signKp: ExportedKeyPair }> {
    this.localStatic ??= this.cfg.localStaticX25519 ?? (await generateX25519KeyPair());
    this.localSign ??= this.cfg.localSignEd25519 ?? (await generateEd25519KeyPair());
    return { staticKp: this.localStatic, signKp: this.localSign };
  }

  private async buildSocketUrl(signKp: ExportedKeyPair): Promise<string> {
    if (this.cfg.routeKind !== 'relay') return this.currentUrl;
    const parsed = new URL(this.currentUrl);
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomNonce();
    const canonical = buildFdbaseSigCanonical({
      method: 'GET', authority: parsed.host, pathAndQuery: `${parsed.pathname}${parsed.search}`,
      timestampSec: ts, nonce, bodySha256Hex: await sha256Hex(''),
    });
    const sig = await signFdbaseSig(signKp.keyPair.privateKey, canonical);
    parsed.searchParams.set('fdbase_sig', formatFdbaseSigHeader({ publicKeyRaw: signKp.publicKeyRaw, timestampSec: ts, nonce, signature: sig }));
    return parsed.toString();
  }

  private async openSocket(): Promise<void> {
    try {
      this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
      const { staticKp, signKp } = await this.ensureKeys();
      const url = await this.buildSocketUrl(signKp);
      const factory = this.cfg.wsFactory ?? ((u: string, p?: string[]) => new WebSocket(u, p) as unknown as WebSocketLike);
      const ws = factory(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.handshakeSent = false;
      ws.onopen = () => {
        if (this.ws !== ws || this.disposed) return;
        if (this.cfg.routeKind !== 'relay') void this.startHandshake(ws, staticKp, signKp);
      };
      ws.onmessage = (ev) => { if (this.ws === ws && !this.disposed) void this.handleMessage(ws, ev.data); };
      ws.onerror = () => {};
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null; this.noise = null; this.stopHeartbeat();
        if (!this.disposed && !this.terminalError) { this.notifySubs('reconnecting'); this.scheduleReconnect(); }
      };
    } catch (err) { this.failConnect(err instanceof Error ? err : new Error(String(err))); }
  }

  private async startHandshake(ws: WebSocketLike, staticKp: ExportedKeyPair, signKp: ExportedKeyPair): Promise<void> {
    if (this.handshakeSent) return;
    this.handshakeSent = true;
    try {
      this.setState('handshaking');
      const devicePub = bytesToBase64Url(signKp.publicKeyRaw);
      this.handshake = await NoiseIkHandshake.create({
        initiator: true, routeMode: this.cfg.routeKind === 'relay' ? 'relay' : 'direct_wss',
        localStatic: staticKp, remoteStaticPublicKey: this.cfg.hostStaticX25519Pub,
      });
      const hello = enc.encode(JSON.stringify({
        type: 'hello', protocol_version: this.protocolVersion, client_version: this.clientVersion,
        min_host_version: this.minHostVersion, device_pub: devicePub,
      }));
      ws.send(encodeRelayBinaryFrame({ frameType: RELAY_FRAME_TYPE.HANDSHAKE, linkId: this.linkId, payload: await this.handshake.writeMessage(hello) }));
    } catch (err) { this.failConnect(err instanceof Error ? err : new Error(String(err))); }
  }

  private async handleMessage(ws: WebSocketLike, raw: unknown): Promise<void> {
    if (typeof raw === 'string') { this.handleRelayControl(ws, raw); return; }
    const bytes = asBytes(raw);
    if (!bytes) return;
    try {
      const frame = decodeRelayBinaryFrame(bytes);
      if (frame.frameType === RELAY_FRAME_TYPE.HANDSHAKE) await this.completeHandshake(frame.payload);
      else if (this.noise && (frame.frameType === RELAY_FRAME_TYPE.DATA || frame.frameType === RELAY_FRAME_TYPE.CONTROL)) {
        this.handleDecrypted(dec.decode(await this.noise.decrypt(frame.payload)));
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (e instanceof UpgradeRequiredError) this.handleUpgradeRequired(e);
      else this.failConnect(e);
    }
  }

  private handleRelayControl(ws: WebSocketLike, raw: string): void {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    const t = typeof msg.type === 'string' ? msg.type : '';
    if (t === 'open' && typeof msg.link_id === 'number' && Number.isInteger(msg.link_id) && msg.link_id >= 0) {
      this.linkId = msg.link_id >>> 0;
      if (this.cfg.routeKind === 'relay' && !this.handshakeSent && this.localStatic && this.localSign) {
        void this.startHandshake(ws, this.localStatic, this.localSign);
      }
    } else if (t === 'ready') {
      try {
        checkVersionFloor({
          peerRole: 'client', currentProtocolVersion: this.protocolVersion,
          minProtocolVersion: typeof msg.protocol_version === 'number' ? msg.protocol_version : this.protocolVersion,
          currentVersion: this.clientVersion, minVersion: typeof msg.min_client_version === 'string' ? msg.min_client_version : '1.0.0',
        });
      } catch (err) { if (err instanceof UpgradeRequiredError) this.handleUpgradeRequired(err); }
    } else if (t === 'presence') {
      this.presence = {
        hostId: typeof msg.host_id === 'string' ? msg.host_id : this.cfg.hostId, online: Boolean(msg.online),
        sessionEpoch: typeof msg.session_epoch === 'number' ? msg.session_epoch : 0, activeLinks: typeof msg.active_links === 'number' ? msg.active_links : 0,
      };
      this.cfg.onPresenceChange?.(this.getPresence());
    } else if (t === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts_ms: msg.ts_ms ?? Date.now() }));
    } else if (t === 'drain') {
      if (typeof msg.alternate_relay_url === 'string' && msg.alternate_relay_url.trim()) this.currentUrl = msg.alternate_relay_url.trim();
      ws.close(1000, 'drain');
      this.scheduleReconnect(typeof msg.retry_after_ms === 'number' ? msg.retry_after_ms : 300);
    } else if (t === 'close' && msg.reason === 'acl_revoked') {
      this.terminalError = new Error('设备授权已被宿主吊销（FullRevoke），通道已终止。');
      this.setState('closed'); this.rejectAllPending(this.terminalError); ws.close(4003, 'acl_revoked');
    } else if (t === 'error' && (msg.code === 'version_too_old' || typeof msg.min_version === 'string')) {
      this.handleUpgradeRequired(new UpgradeRequiredError({
        peerRole: 'client', currentProtocolVersion: this.protocolVersion, minProtocolVersion: this.protocolVersion,
        currentVersion: this.clientVersion, minVersion: typeof msg.min_version === 'string' ? msg.min_version : '1.0.0',
      }, typeof msg.message === 'string' ? msg.message : undefined));
    }
  }

  private async completeHandshake(msg2Wire: Uint8Array): Promise<void> {
    if (!this.handshake) throw new Error('Unexpected Noise_IK handshake response');
    const ack = JSON.parse(dec.decode(await this.handshake.readMessage(msg2Wire))) as Record<string, unknown>;
    checkVersionFloor({
      peerRole: 'client', currentProtocolVersion: this.protocolVersion,
      minProtocolVersion: typeof ack.min_protocol_version === 'number' ? ack.min_protocol_version : this.protocolVersion,
      currentVersion: this.clientVersion, minVersion: typeof ack.min_client_version === 'string' ? ack.min_client_version : '1.0.0',
    });
    checkVersionFloor({
      peerRole: 'host', currentProtocolVersion: typeof ack.protocol_version === 'number' ? ack.protocol_version : this.protocolVersion,
      minProtocolVersion: this.protocolVersion, currentVersion: typeof ack.host_version === 'string' ? ack.host_version : '1.0.0',
      minVersion: this.minHostVersion,
    });
    this.noise = await this.handshake.intoTransport();
    this.handshake = null; this.reconnectAttempt = 0; this.setState('ready'); this.startHeartbeat();
    const res = this.resolveConnect;
    this.connectPromise = null; this.resolveConnect = null; this.rejectConnect = null; res?.();
    for (const sub of this.subs.values()) { sub.onConnectionStateChange?.('connected'); this.sendSubOpen(sub); }
    this.scheduleFlush();
  }

  private handleUpgradeRequired(err: UpgradeRequiredError): void {
    this.terminalError = err; this.setState('upgrade_required'); this.stopHeartbeat(); this.clearReconnect();
    this.ws?.close(4002, 'upgrade_required'); this.ws = null;
    this.cfg.onUpgradeRequired?.(err); this.failConnect(err); this.rejectAllPending(err);
  }

  private handleDecrypted(jsonText: string): void {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(jsonText) as Record<string, unknown>; } catch { return; }
    if (msg.kind === 'rpc_res' && typeof msg.req_id === 'number') {
      const p = this.pendingRpcs.get(msg.req_id);
      if (!p) return;
      this.pendingRpcs.delete(msg.req_id); clearTimeout(p.timer);
      const status = typeof msg.status === 'number' ? msg.status : 200;
      const bodyStr = typeof msg.body === 'string' ? msg.body : msg.body !== undefined ? JSON.stringify(msg.body) : '';
      p.resolve(new Response(status === 204 ? null : bodyStr, { status, headers: new Headers((msg.headers as Record<string, string>) ?? {}) }));
    } else if (typeof msg.sub === 'string' && msg.ev && typeof msg.ev === 'object') {
      const sub = this.subs.get(msg.sub);
      if (!sub) return;
      const ev = msg.ev as Record<string, unknown>;
      if (typeof ev.boot_id === 'string' && ev.boot_id.trim()) { sub.lastBootId = ev.boot_id.trim(); sub.onBootId?.(sub.lastBootId); }
      const rev = typeof msg.id === 'number' ? msg.id : typeof ev.rev === 'number' ? ev.rev : 0;
      if (rev > sub.lastRev) { sub.lastRev = Math.floor(rev); sub.onRev?.(sub.lastRev); }
      sub.onEvent(ev as SystemEvent);
    }
  }

  private enqueue(frameType: RelayFrameType, payload: unknown, priority: SendPriority): void {
    if (!this.sendQueue.enqueue({ frameType, plaintext: enc.encode(JSON.stringify(payload)) }, priority)) {
      throw new Error(`E2EE ${priority}-priority send queue full`);
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.flushing) return;
    this.flushScheduled = true;
    queueMicrotask(() => { this.flushScheduled = false; void this.drainSendQueue(); });
  }

  private async drainSendQueue(): Promise<void> {
    if (this.flushing || !this.ws || this.ws.readyState !== WS_OPEN || !this.noise) return;
    this.flushing = true;
    try {
      while (this.sendQueue.size > 0 && this.ws?.readyState === WS_OPEN && this.noise) {
        const next = this.sendQueue.dequeue();
        if (!next) break;
        const ct = await this.noise.encrypt(next.item.plaintext);
        this.ws.send(encodeRelayBinaryFrame({ frameType: next.item.frameType, linkId: this.linkId, payload: ct }));
        if (next.priority === 'low' && this.sendQueue.size > 0) await Promise.resolve();
      }
    } finally {
      this.flushing = false;
      if (this.sendQueue.size > 0 && this.ws?.readyState === WS_OPEN && this.noise) this.scheduleFlush();
    }
  }

  async request(path: string, init?: FdbTransportRequestOptions): Promise<Response> {
    await this.connect();
    const reqId = this.nextReqId++;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const rawBody = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? dec.decode(init.body) : '';
    const priority: SendPriority = isHighPriority(path, rawBody.length, this.chunkBytes) ? 'high' : 'low';
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRpcs.delete(reqId); reject(new Error(`E2EE RPC timeout: ${method} ${path}`)); }, this.cfg.requestTimeoutMs ?? 30_000);
      this.pendingRpcs.set(reqId, { resolve, reject, timer });
      try {
        if (priority === 'low' && rawBody.length > this.chunkBytes) {
          const total = Math.ceil(rawBody.length / this.chunkBytes);
          for (let i = 0; i < total; i += 1) {
            this.enqueue(RELAY_FRAME_TYPE.DATA, {
              kind: 'rpc_req_chunk', req_id: reqId, method, path, headers: i === 0 ? headers : undefined,
              chunk_index: i, total_chunks: total, body_chunk: rawBody.slice(i * this.chunkBytes, (i + 1) * this.chunkBytes),
            }, 'low');
          }
        } else {
          this.enqueue(RELAY_FRAME_TYPE.DATA, { kind: 'rpc_req', req_id: reqId, method, path, headers, body: rawBody }, priority);
        }
      } catch (err) { this.pendingRpcs.delete(reqId); clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); }
    });
  }

  subscribeEvents(token: string, onEvent: (ev: SystemEvent) => void, options?: TransportSubscribeEventsOptions | (() => void)): () => void {
    const o: TransportSubscribeEventsOptions = typeof options === 'function' ? { onError: options } : (options ?? {});
    const subId = `sub-${this.nextSubId++}`;
    const entry: ActiveSub = {
      sub: subId, token, spaceId: o.spaceId ?? null, lastRev: o.initialRev ?? 0, lastBootId: o.initialBootId ?? null,
      onEvent, onRev: o.onRev, onBootId: o.onBootId, onConnectionStateChange: o.onConnectionStateChange, onError: o.onError,
    };
    this.subs.set(subId, entry);
    entry.onConnectionStateChange?.(this.state === 'ready' ? 'connected' : 'connecting');
    if (this.state === 'ready') this.sendSubOpen(entry);
    else void this.connect().catch(() => { entry.onConnectionStateChange?.('offline'); entry.onError?.(); });
    return () => {
      this.subs.delete(subId);
      if (this.state === 'ready') { try { this.enqueue(RELAY_FRAME_TYPE.CONTROL, { kind: 'sub_close', sub: subId }, 'high'); } catch { /* closing */ } }
    };
  }

  sendHighPriorityPing(tsMs = Date.now()): void { this.enqueue(RELAY_FRAME_TYPE.CONTROL, { kind: 'ping', ts_ms: tsMs }, 'high'); }
  private sendSubOpen(s: ActiveSub): void { this.enqueue(RELAY_FRAME_TYPE.CONTROL, { kind: 'sub_open', sub: s.sub, token: s.token, space_id: s.spaceId, since: s.lastRev, boot_id: s.lastBootId }, 'high'); }
  private startHeartbeat(): void {
    this.stopHeartbeat();
    const ms = this.cfg.heartbeatIntervalMs ?? 25_000;
    if (ms > 0) this.heartbeatTimer = setInterval(() => { if (this.ws?.readyState === WS_OPEN) this.ws.send(JSON.stringify({ type: 'ping', ts_ms: Date.now() })); }, ms);
  }
  private stopHeartbeat(): void { if (this.heartbeatTimer !== null) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; } }
  private clearReconnect(): void { if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; } }
  private notifySubs(st: TransportSseConnectionState): void { for (const s of this.subs.values()) s.onConnectionStateChange?.(st); }

  private scheduleReconnect(overrideMs?: number): void {
    if (this.disposed || this.terminalError || this.reconnectTimer !== null) return;
    this.setState('reconnecting');
    const exp = Math.min(this.cfg.reconnectMaxDelayMs ?? 15_000, (this.cfg.reconnectBaseDelayMs ?? 500) * 2 ** Math.min(this.reconnectAttempt, 6));
    const delay = overrideMs ?? Math.round(exp * (0.75 + (this.cfg.randomFn ? this.cfg.randomFn() : Math.random()) * 0.5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (!this.disposed && !this.terminalError) void this.openSocket(); }, delay);
  }

  private failConnect(err: Error): void { const r = this.rejectConnect; this.connectPromise = null; this.resolveConnect = null; this.rejectConnect = null; r?.(err); }
  private rejectAllPending(err: Error): void { for (const [, p] of this.pendingRpcs) { clearTimeout(p.timer); p.reject(err); } this.pendingRpcs.clear(); }

  close(): void {
    this.disposed = true; this.stopHeartbeat(); this.clearReconnect(); this.sendQueue.clear();
    this.ws?.close(1000, 'client_closed'); this.ws = null; this.noise = null; this.setState('closed');
    const err = new Error('E2eeWssTransport closed'); this.failConnect(err); this.rejectAllPending(err);
  }
}
