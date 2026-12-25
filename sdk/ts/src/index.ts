import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

export const JSONRPC_VERSION = "2.0" as const;
export const WIRE_PROTOCOL_VERSION = "fdbase.wire/v2" as const;
export const HEADER_PLUGIN_TOKEN = "X-FDBase-Plugin-Token" as const;
export const HEADER_WIRE_SESSION = "X-FDBase-Wire-Session" as const;
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export const Methods = {
  PluginRegister: "plugin.register",
  PluginHealth: "plugin.health",
  ToolList: "tool.list",
  ToolInvoke: "tool.invoke",
  ToolCall: "tool.call",
  ResourceResolve: "resource.resolve",
  SearchQuery: "search.query",
  EventDeliver: "event.deliver",
  HTTPInvoke: "http.invoke",
  CommandInvoke: "command.invoke",
  ConnectorSyncBatch: "connector.sync_batch",
  ConnectorWriteback: "connector.writeback",
  ActionExecute: "action.execute",
  RPCCancel: "rpc.cancel",
} as const;

export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  Canceled: -32800,
} as const;

export type TransportKind = "reverse_ws" | "unix_socket" | "streamable_http";

export interface RPCErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export class WireRPCError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`wire rpc error ${code}: ${message}`);
    this.name = "WireRPCError";
    this.code = code;
    this.data = data;
  }

  toJSON(): RPCErrorObject {
    const out: RPCErrorObject = { code: this.code, message: this.message.replace(/^wire rpc error -?\d+: /, "") };
    if (this.data !== undefined) {
      out.data = this.data;
    }
    return out;
  }
}

export interface AttachmentRef {
  uri?: string;
  stream_url?: string;
  uds_path?: string;
  mime_type?: string;
  size_bytes?: number;
  sha256?: string;
  expires_at?: string;
}

export interface Frame {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RPCErrorObject;
  attachments?: AttachmentRef[];
}

export interface CallResult {
  result: unknown;
  attachments?: AttachmentRef[];
}

export interface FrameResponse<T = unknown> {
  readonly __fdbaseFrameResponse: true;
  readonly result: T;
  readonly attachments?: AttachmentRef[];
}

export function withAttachments<T>(result: T, attachments?: AttachmentRef[]): FrameResponse<T> {
  return {
    __fdbaseFrameResponse: true,
    result,
    attachments,
  };
}

function isFrameResponse(val: unknown): val is FrameResponse {
  return typeof val === "object" && val !== null && (val as { __fdbaseFrameResponse?: unknown }).__fdbaseFrameResponse === true;
}

const signalAttachments = new WeakMap<AbortSignal, AttachmentRef[]>();

/** Returns any out-of-band Frame.attachments attached to the incoming RPC request associated with signal. */
export function getFrameAttachments(signal?: AbortSignal): AttachmentRef[] {
  if (!signal) return [];
  return signalAttachments.get(signal) ?? [];
}

export interface Principal {
  user_id?: string;
  org_id?: string;
  role?: string;
  scopes?: string[];
  attrs?: Record<string, unknown>;
}

export interface HealthStatus {
  healthy: boolean;
  state: "ready" | "degraded" | "unhealthy" | "stopped" | string;
  message?: string;
  checked_at?: string;
  details?: Record<string, string>;
}

export interface ToolSpec {
  name: string;
  title?: string;
  description?: string;
  plugin_slug?: string;
  risk_level?: "L0" | "L1" | "L2" | "L3" | string;
  read_only?: boolean;
  input_schema?: Record<string, unknown>;
}

export interface ToolInvocation {
  tool_name: string;
  arguments?: unknown;
  space_slug?: string;
  principal?: Principal;
}

export interface ToolResult {
  content?: string;
  data?: unknown;
  is_error?: boolean;
  needs_hitl?: boolean;
}

export interface HTTPInvokeParams {
  principal?: Principal;
  method: string;
  path: string;
  query?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface HTTPInvokeResult {
  status_code: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface SearchQuery {
  query: string;
  space_slugs?: string[];
  limit?: number;
}

export interface SearchHit {
  uri: string;
  title: string;
  snippet?: string;
  kind?: string;
  provider?: string;
  space_slug?: string;
  score?: number;
  updated_at?: string;
}

export interface SearchResponse {
  hits: SearchHit[];
  total_hint?: number;
}

export interface ResolvedResource {
  uri: string;
  title: string;
  kind?: string;
  provider?: string;
  space_slug?: string;
  mime_type?: string;
  summary?: string;
  updated_at?: string;
  metadata?: Record<string, unknown>;
}

export interface CommandInvokeParams {
  principal?: Principal;
  command: string;
  args?: string[];
  input?: unknown;
  space_slug?: string;
}

export interface CommandInvokeResult {
  ok: boolean;
  output?: string;
  data?: unknown;
  error?: string;
}

export interface DomainEvent {
  specversion?: string;
  id: string;
  type: string;
  source: string;
  org_id?: string;
  space_id?: string;
  subject_uri?: string;
  data?: unknown;
}

export type SyncMode = "full_refresh" | "incremental_cursor" | "webhook_cdc" | string;

export type WritebackStatus =
  | "pending"
  | "executing"
  | "succeeded"
  | "failed"
  | "dead_letter"
  | "compensated"
  | string;

export interface SyncCursor {
  column?: string;
  value?: string;
  opaque_token?: string;
  updated_at?: string;
}

export interface SyncBatchRequest {
  connector_id: string;
  space_slug: string;
  source_table: string;
  sync_mode: SyncMode;
  cursor?: SyncCursor;
  batch_size?: number;
  config?: Record<string, unknown>;
}

export interface RecordLineage {
  source_system: string;
  source_table?: string;
  source_pk: string;
  synced_at: string;
  source_checksum?: string;
  sync_run_id?: string;
}

export interface ProjectedRecord {
  source_pk: string;
  data?: Record<string, unknown>;
  deleted?: boolean;
  lineage: RecordLineage;
}

export interface SyncBatchStats {
  fetched: number;
  deleted?: number;
}

export interface SyncBatchResponse {
  records: ProjectedRecord[];
  next_cursor?: SyncCursor;
  has_more?: boolean;
  stats?: SyncBatchStats;
}

export interface ConnectorSyncBatchParams {
  principal?: Principal;
  request: SyncBatchRequest;
}

export interface WritebackRequest {
  request_id: string;
  connector_id: string;
  space_slug: string;
  operation: string;
  approval_id?: string;
  action_id?: string;
  actor_id?: string;
  payload?: Record<string, unknown>;
}

export interface WritebackResponse {
  request_id: string;
  status: WritebackStatus;
  external_ref?: string;
  message?: string;
  retryable?: boolean;
  result?: Record<string, unknown>;
  completed_at?: string;
}

export interface ConnectorWritebackParams {
  principal?: Principal;
  request: WritebackRequest;
}

export interface ActionMutation {
  kind: string;
  object_type: string;
  object_id?: string;
  patch?: Record<string, unknown>;
}

export interface ActionEmittedEvent {
  type: string;
  subject?: string;
  data?: Record<string, unknown>;
}

export interface ActionExecuteRequest {
  execution_id: string;
  namespace: string;
  action_type: string;
  function_name?: string;
  space_slug: string;
  principal: Principal;
  parameters?: Record<string, unknown>;
  targets?: Record<string, Record<string, unknown>>;
  approval_id?: string;
  dry_run?: boolean;
}

export interface ActionExecuteResponse {
  execution_id: string;
  status: "succeeded" | "rejected" | "pending_approval" | "failed" | string;
  mutations?: ActionMutation[];
  writebacks?: WritebackRequest[];
  events?: ActionEmittedEvent[];
  output?: Record<string, unknown>;
  error?: string;
}

export interface ActionExecuteParams {
  request: ActionExecuteRequest;
}

export interface RegisterParams {
  plugin_slug: string;
  version?: string;
  transport?: string;
  capabilities?: string[];
  tools?: ToolSpec[];
  search_provider?: string;
  resource_providers?: string[];
  manifest?: Record<string, unknown>;
  metadata?: Record<string, string>;
}

export interface RegisterResult {
  accepted: boolean;
  plugin_slug?: string;
  protocol_version?: string;
}

export function jsonResponse(statusCode: number, payload: unknown): HTTPInvokeResult {
  return {
    status_code: statusCode,
    headers: { "Content-Type": "application/json" },
    body: payload,
  };
}

export interface WireTransport {
  readonly kind: TransportKind;
  onFrame(listener: (payload: Buffer) => void): void;
  onClose(listener: (err?: Error) => void): void;
  sendFrame(payload: Buffer): Promise<void>;
  close(): void;
}

export class UnixSocketTransport implements WireTransport {
  readonly kind: TransportKind = "unix_socket";
  private readonly socket: net.Socket;
  private readonly maxBytes: number;
  private buf: Buffer = Buffer.alloc(0);
  private frameListeners: Array<(payload: Buffer) => void> = [];
  private closeListeners: Array<(err?: Error) => void> = [];
  private closed = false;

  private constructor(socket: net.Socket, maxBytes: number) {
    this.socket = socket;
    this.maxBytes = maxBytes;

    socket.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      this.drainFrames();
    });
    socket.on("error", (err) => this.emitClose(err));
    socket.on("close", () => this.emitClose());
  }

  static connect(socketPath: string, maxBytes = DEFAULT_MAX_FRAME_BYTES): Promise<UnixSocketTransport> {
    return new Promise((resolve, reject) => {
      if (!socketPath || !socketPath.trim()) {
        reject(new Error("wireclient/uds: socketPath is required"));
        return;
      }
      const sock = net.createConnection({ path: socketPath });
      const onErr = (err: Error) => {
        sock.removeListener("connect", onConnect);
        reject(err);
      };
      const onConnect = () => {
        sock.removeListener("error", onErr);
        resolve(new UnixSocketTransport(sock, maxBytes));
      };
      sock.once("error", onErr);
      sock.once("connect", onConnect);
    });
  }

  onFrame(listener: (payload: Buffer) => void): void {
    this.frameListeners.push(listener);
  }

  onClose(listener: (err?: Error) => void): void {
    this.closeListeners.push(listener);
  }

  sendFrame(payload: Buffer): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("wireclient/uds: transport closed"));
    }
    if (payload.length > this.maxBytes) {
      return Promise.reject(new Error(`wireclient/uds: frame exceeds max bytes (${payload.length} > ${this.maxBytes})`));
    }
    const hdr = Buffer.allocUnsafe(4);
    hdr.writeUInt32BE(payload.length, 0);
    return new Promise((resolve, reject) => {
      this.socket.write(Buffer.concat([hdr, payload]), (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  close(): void {
    if (!this.closed) {
      this.socket.destroy();
      this.emitClose();
    }
  }

  private drainFrames(): void {
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len === 0 || len > this.maxBytes) {
        this.emitClose(new Error(`wireclient/uds: invalid frame length ${len}`));
        this.socket.destroy();
        return;
      }
      if (this.buf.length < 4 + len) {
        return;
      }
      const frame = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      for (const fn of this.frameListeners) {
        fn(frame);
      }
    }
  }

  private emitClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.closeListeners) {
      fn(err);
    }
  }
}

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Lightweight zero-dependency RFC 6455 WebSocket client transport supporting custom
 * X-FDBase-Plugin-Token headers over ws:// and wss:// without external npm packages.
 */
export class ReverseWebSocketTransport implements WireTransport {
  readonly kind: TransportKind = "reverse_ws";
  private readonly socket: net.Socket;
  private readonly maxBytes: number;
  private buf: Buffer = Buffer.alloc(0);
  private fragChunks: Buffer[] | null = null;
  private fragBytes = 0;
  private frameListeners: Array<(payload: Buffer) => void> = [];
  private closeListeners: Array<(err?: Error) => void> = [];
  private closed = false;

  private constructor(socket: net.Socket, initialBytes: Buffer, maxBytes: number) {
    this.socket = socket;
    this.maxBytes = maxBytes;
    this.buf = initialBytes;

    socket.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      this.drainWSFrames();
    });
    socket.on("error", (err) => this.emitClose(err));
    socket.on("close", () => this.emitClose());
    if (this.buf.length > 0) {
      queueMicrotask(() => this.drainWSFrames());
    }
  }

  static connect(endpoint: string, token?: string, maxBytes = DEFAULT_MAX_FRAME_BYTES): Promise<ReverseWebSocketTransport> {
    return new Promise((resolve, reject) => {
      if (!endpoint || !endpoint.trim()) {
        reject(new Error("wireclient/ws: endpoint URL is required"));
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch (err) {
        reject(err);
        return;
      }
      const isTLS = parsed.protocol === "wss:" || parsed.protocol === "https:";
      const port = parsed.port ? Number(parsed.port) : isTLS ? 443 : 80;
      const host = parsed.hostname;
      const pathAndQuery = `${parsed.pathname || "/"}${parsed.search || ""}`;
      const wsKey = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(wsKey + WS_MAGIC_GUID)
        .digest("base64");

      const sock: net.Socket = isTLS
        ? tls.connect({ host, port, servername: host })
        : net.createConnection({ host, port });

      let handshakeBuf = Buffer.alloc(0);
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(err);
      };

      sock.once("error", fail);
      sock.once(isTLS ? "secureConnect" : "connect", () => {
        const headers = [
          `GET ${pathAndQuery} HTTP/1.1`,
          `Host: ${parsed.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
        ];
        if (token && token.trim()) {
          headers.push(`${HEADER_PLUGIN_TOKEN}: ${token.trim()}`);
        }
        sock.write(`${headers.join("\r\n")}\r\n\r\n`);
      });

      const onData = (chunk: Buffer) => {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sepIdx = handshakeBuf.indexOf("\r\n\r\n");
        if (sepIdx < 0) {
          if (handshakeBuf.length > 16384) {
            fail(new Error("wireclient/ws: handshake response headers too large"));
          }
          return;
        }
        sock.removeListener("data", onData);
        sock.removeListener("error", fail);
        const headStr = handshakeBuf.subarray(0, sepIdx).toString("utf8");
        const rest = handshakeBuf.subarray(sepIdx + 4);
        const lines = headStr.split("\r\n");
        const statusLine = lines[0] ?? "";
        if (!statusLine.includes(" 101 ")) {
          fail(new Error(`wireclient/ws: unexpected upgrade response: ${statusLine}`));
          return;
        }
        const acceptLine = lines.find((l) => l.toLowerCase().startsWith("sec-websocket-accept:"));
        const gotAccept = acceptLine ? acceptLine.split(":").slice(1).join(":").trim() : "";
        if (gotAccept !== expectedAccept) {
          fail(new Error("wireclient/ws: invalid Sec-WebSocket-Accept header"));
          return;
        }
        settled = true;
        resolve(new ReverseWebSocketTransport(sock, rest, maxBytes));
      };
      sock.on("data", onData);
    });
  }

  onFrame(listener: (payload: Buffer) => void): void {
    this.frameListeners.push(listener);
  }

  onClose(listener: (err?: Error) => void): void {
    this.closeListeners.push(listener);
  }

  sendFrame(payload: Buffer): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("wireclient/ws: transport closed"));
    }
    if (payload.length > this.maxBytes) {
      return Promise.reject(new Error(`wireclient/ws: frame exceeds max bytes (${payload.length} > ${this.maxBytes})`));
    }
    return this.writeRawWSFrame(0x1, payload);
  }

  close(): void {
    if (!this.closed) {
      if (!this.socket.destroyed && this.socket.writable) {
        void this.writeRawWSFrame(0x8, Buffer.alloc(0)).catch(() => {});
      }
      this.socket.destroy();
      this.emitClose();
    }
  }

  private writeRawWSFrame(opcode: number, payload: Buffer): Promise<void> {
    const mask = randomBytes(4);
    const len = payload.length;
    let hdrLen = 2;
    if (len >= 126 && len < 65536) hdrLen += 2;
    else if (len >= 65536) hdrLen += 8;

    const frame = Buffer.allocUnsafe(hdrLen + 4 + len);
    frame[0] = 0x80 | (opcode & 0x0f);
    let offset = 2;
    if (len < 126) {
      frame[1] = 0x80 | len;
    } else if (len < 65536) {
      frame[1] = 0x80 | 126;
      frame.writeUInt16BE(len, 2);
      offset = 4;
    } else {
      frame[1] = 0x80 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
      offset = 10;
    }
    mask.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i]! ^ mask[i & 3]!;
    }
    return new Promise((resolve, reject) => {
      this.socket.write(frame, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private drainWSFrames(): void {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxBytes)) {
          this.emitClose(new Error("wireclient/ws: incoming frame exceeds maxBytes"));
          this.socket.destroy();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      if (len > this.maxBytes) {
        this.emitClose(new Error(`wireclient/ws: incoming frame too large (${len})`));
        this.socket.destroy();
        return;
      }
      const maskBytes = masked ? 4 : 0;
      if (this.buf.length < offset + maskBytes + len) return;

      let payload: Buffer;
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const raw = this.buf.subarray(offset + 4, offset + 4 + len);
        payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          payload[i] = raw[i]! ^ mask[i & 3]!;
        }
      } else {
        payload = Buffer.from(this.buf.subarray(offset, offset + len));
      }
      this.buf = this.buf.subarray(offset + maskBytes + len);

      // Control frames (Close/Ping/Pong) may be interleaved mid-fragmentation per RFC 6455 §5.4.
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        void this.writeRawWSFrame(0xa, payload).catch(() => {});
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragChunks !== null) {
          this.emitClose(new Error("wireclient/ws: unexpected new data frame before continuation finished"));
          this.socket.destroy();
          return;
        }
        if (fin) {
          for (const fn of this.frameListeners) {
            fn(payload);
          }
        } else {
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (this.fragChunks === null) {
          this.emitClose(new Error("wireclient/ws: unexpected continuation frame without initial data frame"));
          this.socket.destroy();
          return;
        }
        if (this.fragBytes + payload.length > this.maxBytes) {
          this.fragChunks = null;
          this.fragBytes = 0;
          this.emitClose(new Error(`wireclient/ws: fragmented message exceeds maxBytes (${this.maxBytes})`));
          this.socket.destroy();
          return;
        }
        this.fragChunks.push(payload);
        this.fragBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          this.fragChunks = null;
          this.fragBytes = 0;
          for (const fn of this.frameListeners) {
            fn(full);
          }
        }
      }
    }
  }

  private emitClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.closeListeners) {
      fn(err);
    }
  }
}

/**
 * Full-duplex Streamable HTTP wire v2 transport (/api/v1/ext/wire/stream):
 * - GET SSE stream carries host -> plugin frames (event: frame) and keepalive pings (event: ping).
 * - POST requests bearing X-FDBase-Wire-Session deliver plugin -> host frames.
 * - Best-effort DELETE on close releases the host session cleanly.
 */
export class StreamableHTTPTransport implements WireTransport {
  readonly kind: TransportKind = "streamable_http";
  private readonly endpointURL: URL;
  private readonly pluginToken: string;
  private readonly sessionID: string;
  private readonly maxBytes: number;
  private readonly streamReq: http.ClientRequest;
  private readonly streamRes: http.IncomingMessage;
  private sseBuf = "";
  private frameListeners: Array<(payload: Buffer) => void> = [];
  private closeListeners: Array<(err?: Error) => void> = [];
  private closed = false;

  private constructor(
    endpointURL: URL,
    pluginToken: string,
    sessionID: string,
    streamReq: http.ClientRequest,
    streamRes: http.IncomingMessage,
    maxBytes: number,
  ) {
    this.endpointURL = endpointURL;
    this.pluginToken = pluginToken;
    this.sessionID = sessionID;
    this.streamReq = streamReq;
    this.streamRes = streamRes;
    this.maxBytes = maxBytes;

    streamRes.setEncoding("utf8");
    streamRes.on("data", (chunk: string) => {
      this.sseBuf += chunk;
      this.drainSSEBlocks();
    });
    streamRes.on("error", (err) => this.emitClose(err));
    streamRes.on("end", () => {
      if (this.sseBuf.length > 0) {
        this.sseBuf += "\n\n";
        this.drainSSEBlocks();
      }
      this.emitClose();
    });
    streamRes.on("close", () => this.emitClose());
    streamReq.on("error", (err) => this.emitClose(err));
  }

  static connect(endpoint: string, token?: string, maxBytes = DEFAULT_MAX_FRAME_BYTES): Promise<StreamableHTTPTransport> {
    return new Promise((resolve, reject) => {
      if (!endpoint || !endpoint.trim()) {
        reject(new Error("wireclient/http: endpoint URL is required"));
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch (err) {
        reject(err);
        return;
      }
      const isTLS = parsed.protocol === "https:";
      const mod = isTLS ? https : http;
      const trimmedToken = token?.trim() ?? "";
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
      };
      if (trimmedToken) {
        headers[HEADER_PLUGIN_TOKEN] = trimmedToken;
      }

      let settled = false;
      const req = mod.request(
        parsed,
        { method: "GET", headers },
        (res) => {
          if (settled) return;
          if (res.statusCode !== 200) {
            let errBody = "";
            res.setEncoding("utf8");
            res.on("data", (c: string) => {
              if (errBody.length < 4096) errBody += c;
            });
            res.on("end", () => {
              settled = true;
              reject(new Error(`wireclient/http: dial "${endpoint}" returned HTTP ${res.statusCode}: ${errBody.trim()}`));
            });
            return;
          }
          const rawSession = res.headers[HEADER_WIRE_SESSION.toLowerCase()];
          const sessionID = Array.isArray(rawSession) ? (rawSession[0] ?? "").trim() : (rawSession ?? "").trim();
          if (!sessionID) {
            res.destroy();
            settled = true;
            reject(new Error(`wireclient/http: response missing ${HEADER_WIRE_SESSION}`));
            return;
          }
          settled = true;
          resolve(new StreamableHTTPTransport(parsed, trimmedToken, sessionID, req, res, maxBytes));
        },
      );
      req.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      req.end();
    });
  }

  onFrame(listener: (payload: Buffer) => void): void {
    this.frameListeners.push(listener);
  }

  onClose(listener: (err?: Error) => void): void {
    this.closeListeners.push(listener);
  }

  sendFrame(payload: Buffer): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("wireclient/http: transport closed"));
    }
    if (payload.length > this.maxBytes) {
      return Promise.reject(new Error(`wireclient/http: frame exceeds max bytes (${payload.length} > ${this.maxBytes})`));
    }
    const isTLS = this.endpointURL.protocol === "https:";
    const mod = isTLS ? https : http;
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      "Content-Length": payload.length,
      [HEADER_WIRE_SESSION]: this.sessionID,
    };
    if (this.pluginToken) {
      headers[HEADER_PLUGIN_TOKEN] = this.pluginToken;
    }

    return new Promise((resolve, reject) => {
      const req = mod.request(
        this.endpointURL,
        { method: "POST", headers },
        (res) => {
          res.resume();
          res.on("end", () => {
            const code = res.statusCode ?? 0;
            if (code >= 200 && code < 300) {
              resolve();
            } else {
              reject(new Error(`wireclient/http: POST returned HTTP ${code}`));
            }
          });
          res.on("error", reject);
        },
      );
      req.once("error", reject);
      req.end(payload);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.streamRes.destroy();
    this.streamReq.destroy();

    // Best-effort HTTP DELETE to release host session promptly.
    const isTLS = this.endpointURL.protocol === "https:";
    const mod = isTLS ? https : http;
    const headers: Record<string, string> = {
      [HEADER_WIRE_SESSION]: this.sessionID,
    };
    if (this.pluginToken) {
      headers[HEADER_PLUGIN_TOKEN] = this.pluginToken;
    }
    try {
      const delReq = mod.request(this.endpointURL, { method: "DELETE", headers, timeout: 200 }, (res) => {
        res.resume();
      });
      delReq.on("error", () => {});
      delReq.on("timeout", () => delReq.destroy());
      delReq.end();
    } catch {
      // Ignore best-effort shutdown errors.
    }

    for (const fn of this.closeListeners) {
      fn();
    }
  }

  private drainSSEBlocks(): void {
    // Normalize CRLF to LF for block boundary scanning.
    if (this.sseBuf.includes("\r\n")) {
      this.sseBuf = this.sseBuf.replace(/\r\n/g, "\n");
    }
    while (true) {
      const sep = this.sseBuf.indexOf("\n\n");
      if (sep < 0) {
        if (Buffer.byteLength(this.sseBuf, "utf8") > this.maxBytes + 4096) {
          this.emitClose(new Error(`wireclient/http: sse frame exceeds max bytes (${this.maxBytes})`));
          this.streamRes.destroy();
        }
        return;
      }
      const block = this.sseBuf.slice(0, sep);
      this.sseBuf = this.sseBuf.slice(sep + 2);
      if (!block.trim()) continue;

      let eventName = "";
      const dataLines: string[] = [];
      for (const rawLine of block.split("\n")) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice("event:".length).trim();
        } else if (line.startsWith("data:")) {
          let chunk = line.slice("data:".length);
          if (chunk.startsWith(" ")) chunk = chunk.slice(1);
          dataLines.push(chunk);
        }
      }
      if (eventName === "ping" || dataLines.length === 0) {
        continue;
      }
      const payload = Buffer.from(dataLines.join("\n"), "utf8");
      if (payload.length > this.maxBytes) {
        this.emitClose(new Error(`wireclient/http: sse frame exceeds max bytes (${payload.length} > ${this.maxBytes})`));
        this.streamRes.destroy();
        return;
      }
      for (const fn of this.frameListeners) {
        fn(payload);
      }
    }
  }

  private emitClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.closeListeners) {
      fn(err);
    }
  }
}

export type HTTPHandler = (req: HTTPInvokeParams, signal: AbortSignal) => Promise<HTTPInvokeResult | FrameResponse<HTTPInvokeResult>> | HTTPInvokeResult | FrameResponse<HTTPInvokeResult>;
export type ToolHandler = (inv: ToolInvocation, signal: AbortSignal) => Promise<ToolResult | FrameResponse<ToolResult>> | ToolResult | FrameResponse<ToolResult>;
export type SearchHandler = (principal: Principal, query: SearchQuery, signal: AbortSignal) => Promise<SearchResponse | FrameResponse<SearchResponse>> | SearchResponse | FrameResponse<SearchResponse>;
export type ResourceHandler = (principal: Principal, uri: string, signal: AbortSignal) => Promise<ResolvedResource | FrameResponse<ResolvedResource>> | ResolvedResource | FrameResponse<ResolvedResource>;
export type CommandHandler = (req: CommandInvokeParams, signal: AbortSignal) => Promise<CommandInvokeResult | FrameResponse<CommandInvokeResult>> | CommandInvokeResult | FrameResponse<CommandInvokeResult>;
export type EventHandler = (evt: DomainEvent | null, signal: AbortSignal) => Promise<void> | void;
export type HealthHandler = (signal: AbortSignal) => Promise<HealthStatus> | HealthStatus;
export type ConnectorSyncBatchHandler = (
  principal: Principal,
  req: SyncBatchRequest,
  signal: AbortSignal,
) => Promise<SyncBatchResponse | FrameResponse<SyncBatchResponse>> | SyncBatchResponse | FrameResponse<SyncBatchResponse>;
export type ConnectorWritebackHandler = (
  principal: Principal,
  req: WritebackRequest,
  signal: AbortSignal,
) => Promise<WritebackResponse | FrameResponse<WritebackResponse>> | WritebackResponse | FrameResponse<WritebackResponse>;
export type ActionExecuteHandler = (
  req: ActionExecuteRequest,
  signal: AbortSignal,
) => Promise<ActionExecuteResponse | FrameResponse<ActionExecuteResponse>> | ActionExecuteResponse | FrameResponse<ActionExecuteResponse>;
export type RawMethodHandler = (params: unknown, signal: AbortSignal, attachments?: AttachmentRef[]) => Promise<unknown> | unknown;

export interface WireClientConfig {
  slug: string;
  version?: string;
  transport?: TransportKind;
  endpoint?: string;
  socketPath?: string;
  token?: string;
  manifest?: Record<string, unknown>;
  capabilities?: string[];
  searchProvider?: string;
  resourceProviders?: string[];
  metadata?: Record<string, string>;
  heartbeatIntervalMs?: number;
  handshakeTimeoutMs?: number;
  maxFrameBytes?: number;
  reconnect?: boolean;
  reconnectInitialDelayMs?: number;
  reconnectMaxDelayMs?: number;
  transportFactory?: () => Promise<WireTransport>;
  onReady?: (res: RegisterResult) => void;
  onDisconnect?: (err?: Error) => void;
}

interface PendingCall {
  resolve: (res: CallResult) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class WireClient {
  private readonly cfg: WireClientConfig;
  private httpHandler?: HTTPHandler;
  private toolSpecs: ToolSpec[] = [];
  private toolHandlers = new Map<string, ToolHandler>();
  private searchHandler?: SearchHandler;
  private searchProvider?: string;
  private resourceHandler?: ResourceHandler;
  private resourceProviders: string[];
  private commandHandlers = new Map<string, CommandHandler>();
  private defaultCommandHandler?: CommandHandler;
  private eventHandler?: EventHandler;
  private healthHandler?: HealthHandler;
  private connectorSyncBatchHandler?: ConnectorSyncBatchHandler;
  private connectorWritebackHandler?: ConnectorWritebackHandler;
  private actionExecuteHandler?: ActionExecuteHandler;
  private rawHandlers = new Map<string, RawMethodHandler>();

  private transport: WireTransport | null = null;
  private nextId = 0;
  private pending = new Map<number, PendingCall>();
  private inFlight = new Map<number, AbortController>();
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(cfg: WireClientConfig) {
    this.cfg = {
      ...cfg,
      version: cfg.version ?? "0.1.0",
      transport: cfg.transport ?? (cfg.socketPath ? "unix_socket" : "reverse_ws"),
      heartbeatIntervalMs: cfg.heartbeatIntervalMs ?? 15_000,
      handshakeTimeoutMs: cfg.handshakeTimeoutMs ?? 5_000,
      maxFrameBytes: cfg.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      reconnectInitialDelayMs: cfg.reconnectInitialDelayMs ?? 200,
      reconnectMaxDelayMs: cfg.reconnectMaxDelayMs ?? 10_000,
    };
    this.searchProvider = cfg.searchProvider;
    this.resourceProviders = cfg.resourceProviders ? [...cfg.resourceProviders] : [];
  }

  handleHTTP(fn: HTTPHandler): this {
    this.httpHandler = fn;
    return this;
  }

  handleTool(spec: ToolSpec, fn: ToolHandler): this {
    const name = spec.name.trim();
    if (!name) return this;
    const normalized: ToolSpec = {
      ...spec,
      name,
      plugin_slug: spec.plugin_slug || this.cfg.slug,
    };
    if (!this.toolHandlers.has(name)) {
      this.toolSpecs.push(normalized);
    } else {
      const idx = this.toolSpecs.findIndex((t) => t.name === name);
      if (idx >= 0) this.toolSpecs[idx] = normalized;
    }
    this.toolHandlers.set(name, fn);
    return this;
  }

  handleSearch(provider: string, fn: SearchHandler): this {
    if (provider.trim()) this.searchProvider = provider.trim();
    this.searchHandler = fn;
    return this;
  }

  handleResource(providers: string[], fn: ResourceHandler): this {
    if (providers.length > 0) this.resourceProviders = [...providers];
    this.resourceHandler = fn;
    return this;
  }

  handleCommand(name: string, fn: CommandHandler): this {
    const trimmed = name.trim();
    if (!trimmed) this.defaultCommandHandler = fn;
    else this.commandHandlers.set(trimmed, fn);
    return this;
  }

  handleEvent(fn: EventHandler): this {
    this.eventHandler = fn;
    return this;
  }

  handleHealth(fn: HealthHandler): this {
    this.healthHandler = fn;
    return this;
  }

  handleConnectorSyncBatch(fn: ConnectorSyncBatchHandler): this {
    this.connectorSyncBatchHandler = fn;
    return this;
  }

  handleConnectorWriteback(fn: ConnectorWritebackHandler): this {
    this.connectorWritebackHandler = fn;
    return this;
  }

  handleActionExecute(fn: ActionExecuteHandler): this {
    this.actionExecuteHandler = fn;
    return this;
  }

  handleMethod(method: string, fn: RawMethodHandler): this {
    const trimmed = method.trim();
    if (trimmed) this.rawHandlers.set(trimmed, fn);
    return this;
  }

  tools(): ToolSpec[] {
    return [...this.toolSpecs];
  }

  async call(method: string, params?: unknown, timeoutMs = 5_000, attachments?: AttachmentRef[]): Promise<unknown> {
    const res = await this.callWithAttachments(method, params, attachments, timeoutMs);
    return res.result;
  }

  async callWithAttachments(
    method: string,
    params?: unknown,
    attachments?: AttachmentRef[],
    timeoutMs = 5_000,
  ): Promise<CallResult> {
    if (!this.transport) {
      throw new Error("wireclient: not connected");
    }
    const id = ++this.nextId;
    const frame: Frame = { jsonrpc: JSONRPC_VERSION, id, method };
    if (params !== undefined) frame.params = params;
    if (attachments && attachments.length > 0) frame.attachments = attachments;

    return new Promise((resolve, reject) => {
      const entry: PendingCall = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`wireclient: rpc ${method} timed out`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.sendJSON(frame).catch((err) => {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  async notify(method: string, params?: unknown, attachments?: AttachmentRef[]): Promise<void> {
    if (!this.transport) {
      throw new Error("wireclient: not connected");
    }
    const frame: Frame = { jsonrpc: JSONRPC_VERSION, method };
    if (params !== undefined) frame.params = params;
    if (attachments && attachments.length > 0) frame.attachments = attachments;
    await this.sendJSON(frame);
  }

  async dispatch(method: string, params: unknown, signal?: AbortSignal, attachments?: AttachmentRef[]): Promise<unknown> {
    const sig = signal ?? new AbortController().signal;
    if (attachments && attachments.length > 0) {
      signalAttachments.set(sig, attachments);
    }
    switch (method) {
      case Methods.PluginHealth:
        return this.currentHealth(sig);

      case Methods.ToolList:
        return this.tools();

      case Methods.ToolInvoke:
      case Methods.ToolCall: {
        const inv = params as ToolInvocation | undefined;
        if (!inv || typeof inv.tool_name !== "string") {
          throw new WireRPCError(ErrorCodes.InvalidParams, "tool_name is required");
        }
        const fn = this.toolHandlers.get(inv.tool_name);
        if (!fn) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `unknown tool "${inv.tool_name}"`);
        }
        return await fn(inv, sig);
      }

      case Methods.HTTPInvoke: {
        if (!this.httpHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const req = params as HTTPInvokeParams | undefined;
        if (!req || typeof req.method !== "string" || typeof req.path !== "string") {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid http.invoke params");
        }
        return await this.httpHandler(req, sig);
      }

      case Methods.SearchQuery: {
        if (!this.searchHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const p = params as { principal?: Principal; query?: SearchQuery } | undefined;
        if (!p || !p.query) {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid search.query params");
        }
        return await this.searchHandler(p.principal ?? {}, p.query, sig);
      }

      case Methods.ResourceResolve: {
        if (!this.resourceHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const p = params as { principal?: Principal; uri?: string } | undefined;
        if (!p || typeof p.uri !== "string") {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid resource.resolve params");
        }
        return await this.resourceHandler(p.principal ?? {}, p.uri, sig);
      }

      case Methods.CommandInvoke: {
        const req = params as CommandInvokeParams | undefined;
        if (!req || typeof req.command !== "string") {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid command.invoke params");
        }
        const fn = this.commandHandlers.get(req.command.trim()) ?? this.defaultCommandHandler;
        if (!fn) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `unknown command "${req.command}"`);
        }
        return await fn(req, sig);
      }

      case Methods.EventDeliver: {
        if (!this.eventHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const p = params as { event?: DomainEvent | null } | undefined;
        await this.eventHandler(p?.event ?? null, sig);
        return { ok: true };
      }

      case Methods.ConnectorSyncBatch: {
        if (!this.connectorSyncBatchHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const p = params as ConnectorSyncBatchParams | undefined;
        const r = p?.request;
        if (
          !r ||
          typeof r.connector_id !== "string" || !r.connector_id.trim() ||
          typeof r.space_slug !== "string" || !r.space_slug.trim() ||
          typeof r.source_table !== "string" || !r.source_table.trim() ||
          typeof r.sync_mode !== "string" || !r.sync_mode.trim()
        ) {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid connector.sync_batch params");
        }
        return await this.connectorSyncBatchHandler(p?.principal ?? {}, r, sig);
      }

      case Methods.ConnectorWriteback: {
        if (!this.connectorWritebackHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const p = params as ConnectorWritebackParams | undefined;
        const r = p?.request;
        if (
          !r ||
          typeof r.request_id !== "string" || !r.request_id.trim() ||
          typeof r.connector_id !== "string" || !r.connector_id.trim() ||
          typeof r.space_slug !== "string" || !r.space_slug.trim() ||
          typeof r.operation !== "string" || !r.operation.trim()
        ) {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid connector.writeback params");
        }
        return await this.connectorWritebackHandler(p?.principal ?? {}, r, sig);
      }

      case Methods.ActionExecute: {
        if (!this.actionExecuteHandler) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `no handler registered for "${method}"`);
        }
        const p = params as ActionExecuteParams | undefined;
        const r = p?.request;
        if (
          !r ||
          typeof r.execution_id !== "string" || !r.execution_id.trim() ||
          typeof r.namespace !== "string" || !r.namespace.trim() ||
          typeof r.action_type !== "string" || !r.action_type.trim() ||
          typeof r.space_slug !== "string" || !r.space_slug.trim() ||
          !r.principal || typeof r.principal.user_id !== "string" || !r.principal.user_id.trim()
        ) {
          throw new WireRPCError(ErrorCodes.InvalidParams, "invalid action.execute params");
        }
        return await this.actionExecuteHandler(r, sig);
      }

      default: {
        const fn = this.rawHandlers.get(method);
        if (!fn) {
          throw new WireRPCError(ErrorCodes.MethodNotFound, `unsupported method "${method}"`);
        }
        return await fn(params, sig, attachments);
      }
    }
  }

  async run(signal?: AbortSignal): Promise<void> {
    this.stopped = false;
    if (signal) {
      if (signal.aborted) return;
      signal.addEventListener("abort", () => this.close(), { once: true });
    }

    if (!this.cfg.reconnect) {
      await this.runOnce(signal);
      return;
    }

    let delay = this.cfg.reconnectInitialDelayMs ?? 200;
    const maxDelay = this.cfg.reconnectMaxDelayMs ?? 10_000;
    while (!this.stopped && !signal?.aborted) {
      const started = Date.now();
      try {
        await this.runOnce(signal);
      } catch (err) {
        if (this.stopped || signal?.aborted) return;
        this.cfg.onDisconnect?.(err instanceof Error ? err : new Error(String(err)));
      }
      if (this.stopped || signal?.aborted) return;
      if (Date.now() - started >= maxDelay) {
        delay = this.cfg.reconnectInitialDelayMs ?? 200;
      }
      await sleep(delay, signal);
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  close(): void {
    this.stopped = true;
    this.teardownSession();
  }

  private async runOnce(signal?: AbortSignal): Promise<void> {
    const tr = await this.dial();
    this.transport = tr;

    let closeResolve!: (err?: Error) => void;
    const closedPromise = new Promise<Error | undefined>((resolve) => {
      closeResolve = resolve;
    });

    tr.onFrame((payload) => this.handleRawFrame(payload));
    tr.onClose((err) => {
      this.teardownSession();
      closeResolve(err);
    });

    try {
      if (signal?.aborted || this.stopped) {
        return;
      }

      const regRes = (await this.call(
        Methods.PluginRegister,
        this.buildRegisterParams(tr.kind),
        this.cfg.handshakeTimeoutMs ?? 5_000,
      )) as RegisterResult;

      this.cfg.onReady?.(regRes);

      const hbMs = this.cfg.heartbeatIntervalMs ?? 15_000;
      if (hbMs > 0) {
        this.hbTimer = setInterval(() => {
          void this.sendHeartbeat().catch(() => {
            this.teardownSession();
          });
        }, hbMs);
        this.hbTimer.unref?.();
      }

      const closeErr = await closedPromise;
      if (closeErr && !this.stopped && !signal?.aborted) {
        throw closeErr;
      }
    } finally {
      this.teardownSession();
    }
  }

  private async dial(): Promise<WireTransport> {
    if (this.cfg.transportFactory) {
      return await this.cfg.transportFactory();
    }
    const maxBytes = this.cfg.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    if (this.cfg.transport === "unix_socket") {
      return await UnixSocketTransport.connect(this.cfg.socketPath ?? "", maxBytes);
    }
    if (this.cfg.transport === "streamable_http") {
      return await StreamableHTTPTransport.connect(this.cfg.endpoint ?? "", this.cfg.token, maxBytes);
    }
    return await ReverseWebSocketTransport.connect(this.cfg.endpoint ?? "", this.cfg.token, maxBytes);
  }

  private buildRegisterParams(kind: TransportKind): RegisterParams {
    let caps = this.cfg.capabilities ? [...this.cfg.capabilities] : [];
    if (caps.length === 0) {
      const set = new Set<string>([Methods.PluginHealth, Methods.RPCCancel]);
      if (this.toolSpecs.length > 0) {
        set.add(Methods.ToolList);
        set.add(Methods.ToolInvoke);
      }
      if (this.httpHandler) set.add(Methods.HTTPInvoke);
      if (this.searchHandler) set.add(Methods.SearchQuery);
      if (this.resourceHandler) set.add(Methods.ResourceResolve);
      if (this.eventHandler) set.add(Methods.EventDeliver);
      if (this.commandHandlers.size > 0 || this.defaultCommandHandler) set.add(Methods.CommandInvoke);
      if (this.connectorSyncBatchHandler) set.add(Methods.ConnectorSyncBatch);
      if (this.connectorWritebackHandler) set.add(Methods.ConnectorWriteback);
      if (this.actionExecuteHandler) set.add(Methods.ActionExecute);
      caps = [...set].sort();
    }
    return {
      plugin_slug: this.cfg.slug,
      version: this.cfg.version,
      transport: this.cfg.transport ?? kind,
      capabilities: caps,
      tools: this.toolSpecs.length > 0 ? this.tools() : undefined,
      search_provider: this.searchProvider,
      resource_providers: this.resourceProviders.length > 0 ? [...this.resourceProviders] : undefined,
      manifest: this.cfg.manifest,
      metadata: this.cfg.metadata,
    };
  }

  private async currentHealth(signal: AbortSignal): Promise<HealthStatus> {
    if (this.healthHandler) {
      const st = await this.healthHandler(signal);
      return { ...st, checked_at: st.checked_at ?? new Date().toISOString() };
    }
    return {
      healthy: true,
      state: "ready",
      message: `${this.cfg.slug} ready`,
      checked_at: new Date().toISOString(),
    };
  }

  private async sendHeartbeat(): Promise<void> {
    const status = await this.currentHealth(new AbortController().signal);
    await this.call(
      Methods.PluginHealth,
      {
        plugin_slug: this.cfg.slug,
        healthy: status.healthy,
        state: status.state,
        message: status.message,
        details: status.details,
      },
      this.cfg.handshakeTimeoutMs ?? 5_000,
    );
  }

  private handleRawFrame(payload: Buffer): void {
    let frame: Frame;
    try {
      frame = JSON.parse(payload.toString("utf8")) as Frame;
    } catch {
      void this.sendJSON({
        jsonrpc: JSONRPC_VERSION,
        error: { code: ErrorCodes.ParseError, message: "invalid json" },
      }).catch(() => {});
      return;
    }
    if (frame.jsonrpc !== JSONRPC_VERSION) {
      if (frame.id && frame.method) {
        void this.sendJSON({
          jsonrpc: JSONRPC_VERSION,
          id: frame.id,
          error: { code: ErrorCodes.InvalidRequest, message: `invalid jsonrpc version "${frame.jsonrpc}"` },
        }).catch(() => {});
      }
      return;
    }

    if (!frame.method && frame.id) {
      const p = this.pending.get(frame.id);
      if (p) {
        this.pending.delete(frame.id);
        if (p.timer) clearTimeout(p.timer);
        if (frame.error) {
          p.reject(new WireRPCError(frame.error.code, frame.error.message, frame.error.data));
        } else {
          p.resolve({ result: frame.result, attachments: frame.attachments });
        }
      }
      return;
    }

    if (!frame.method) return;

    if (frame.method === Methods.RPCCancel) {
      const cp = frame.params as { id?: number } | undefined;
      if (cp?.id) {
        const ctrl = this.inFlight.get(cp.id);
        ctrl?.abort();
      }
      return;
    }

    const ctrl = new AbortController();
    const reqId = frame.id;
    if (reqId) {
      if (this.inFlight.has(reqId)) {
        void this.sendJSON({
          jsonrpc: JSONRPC_VERSION,
          id: reqId,
          error: { code: ErrorCodes.InvalidRequest, message: `duplicate in-flight request id ${reqId}` },
        }).catch(() => {});
        return;
      }
      this.inFlight.set(reqId, ctrl);
    }

    void (async () => {
      let responseFrame: Frame | null = null;
      try {
        const rawResult = await this.dispatch(frame.method!, frame.params, ctrl.signal, frame.attachments);
        if (reqId) {
          if (isFrameResponse(rawResult)) {
            responseFrame = { jsonrpc: JSONRPC_VERSION, id: reqId, result: rawResult.result };
            if (rawResult.attachments && rawResult.attachments.length > 0) {
              responseFrame.attachments = rawResult.attachments;
            }
          } else {
            responseFrame = { jsonrpc: JSONRPC_VERSION, id: reqId, result: rawResult };
          }
        }
      } catch (err: unknown) {
        if (reqId) {
          let rpcErr: RPCErrorObject;
          if (err instanceof WireRPCError) {
            rpcErr = err.toJSON();
          } else if (ctrl.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
            rpcErr = { code: ErrorCodes.Canceled, message: err instanceof Error ? err.message : "canceled" };
          } else {
            rpcErr = { code: ErrorCodes.InternalError, message: err instanceof Error ? err.message : String(err) };
          }
          responseFrame = { jsonrpc: JSONRPC_VERSION, id: reqId, error: rpcErr };
        }
      } finally {
        if (reqId) this.inFlight.delete(reqId);
      }
      if (responseFrame) {
        try {
          await this.sendJSON(responseFrame);
        } catch {
          // Ignore write failures when the transport closed while the handler was running.
        }
      }
    })();
  }

  private async sendJSON(frame: Frame): Promise<void> {
    if (!this.transport) return;
    await this.transport.sendFrame(Buffer.from(JSON.stringify(frame), "utf8"));
  }

  private teardownSession(): void {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
    for (const ctrl of this.inFlight.values()) {
      ctrl.abort();
    }
    this.inFlight.clear();
    for (const [id, p] of this.pending.entries()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("wireclient: session closed"));
      this.pending.delete(id);
    }
    const tr = this.transport;
    this.transport = null;
    if (tr) {
      tr.close();
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
