import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ErrorCodes,
  HEADER_PLUGIN_TOKEN,
  HEADER_WIRE_SESSION,
  JSONRPC_VERSION,
  Methods,
  WIRE_PROTOCOL_VERSION,
  WireClient,
  WireRPCError,
  getFrameAttachments,
  jsonResponse,
  withAttachments,
  type AttachmentRef,
  type Frame,
} from "../src/index.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeUDSFrame(frame: Frame): Buffer {
  const body = Buffer.from(JSON.stringify(frame), "utf8");
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(body.length, 0);
  return Buffer.concat([hdr, body]);
}

function encodeServerWSFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.allocUnsafe(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function decodeClientWSFrames(buf: Buffer): { frames: string[]; rest: Buffer } {
  const frames: string[] = [];
  let offset = 0;
  while (buf.length - offset >= 2) {
    const opcode = buf[offset]! & 0x0f;
    const masked = (buf[offset + 1]! & 0x80) !== 0;
    let len = buf[offset + 1]! & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buf.length - offset < 4) break;
      len = buf.readUInt16BE(offset + 2);
      pos = offset + 4;
    } else if (len === 127) {
      if (buf.length - offset < 10) break;
      len = Number(buf.readBigUInt64BE(offset + 2));
      pos = offset + 10;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length < pos + maskLen + len) break;
    const payload = Buffer.allocUnsafe(len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const raw = buf.subarray(pos + 4, pos + 4 + len);
      for (let i = 0; i < len; i++) payload[i] = raw[i]! ^ mask[i & 3]!;
    } else {
      buf.subarray(pos, pos + len).copy(payload);
    }
    offset = pos + maskLen + len;
    if (opcode === 0x1) frames.push(payload.toString("utf8"));
  }
  return { frames, rest: buf.subarray(offset) };
}

test("WireClient UDS end-to-end: register, heartbeat, HTTP, tool, search, resource, command, event, rpc.cancel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdb-ts-uds-"));
  const sockPath = path.join(tmpDir, "wire.sock");

  let registered: Record<string, unknown> | null = null;
  let heartbeats = 0;
  const responses = new Map<number, Frame>();
  const waiters = new Map<number, (f: Frame) => void>();
  let hostSocket: net.Socket | null = null;

  const waitResp = (id: number): Promise<Frame> =>
    new Promise((resolve, reject) => {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`timeout waiting for id=${id}`)), 3000);
      waiters.set(id, (f) => {
        clearTimeout(timer);
        resolve(f);
      });
    });

  const server = net.createServer((sock) => {
    hostSocket = sock;
    sock.on("error", () => {
      // Ignore expected ECONNRESET / EPIPE when client aborts during teardown.
    });
    let buf: Buffer = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) break;
        const raw = buf.subarray(4, 4 + len).toString("utf8");
        buf = buf.subarray(4 + len);
        const f = JSON.parse(raw) as Frame;
        if (!f.method && f.id) {
          const w = waiters.get(f.id);
          if (w) {
            waiters.delete(f.id);
            w(f);
          } else {
            responses.set(f.id, f);
          }
          continue;
        }
        if (f.method === Methods.PluginRegister) {
          registered = f.params as Record<string, unknown>;
          sock.write(
            encodeUDSFrame({
              jsonrpc: JSONRPC_VERSION,
              id: f.id,
              result: { accepted: true, plugin_slug: "ts-demo", protocol_version: "fdbase.wire/v2" },
            }),
          );
        } else if (f.method === Methods.PluginHealth) {
          heartbeats++;
          sock.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: f.id, result: { ok: true } }));
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(sockPath, resolve));

  let deliveredEventType = "";
  let readyFired = false;
  const ac = new AbortController();

  const client = new WireClient({
    slug: "ts-demo",
    version: "1.0.0",
    transport: "unix_socket",
    socketPath: sockPath,
    heartbeatIntervalMs: 40,
    onReady: () => {
      readyFired = true;
    },
  });

  client
    .handleHTTP((req) => jsonResponse(200, { path: req.path, method: req.method }))
    .handleTool({ name: "ts_echo", risk_level: "L0" }, async (inv, signal) => {
      const args = (inv.arguments ?? {}) as { msg?: string; delay_ms?: number };
      if (args.delay_ms) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, args.delay_ms);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new WireRPCError(ErrorCodes.Canceled, "aborted"));
            },
            { once: true },
          );
        });
      }
      return { content: `ts:${args.msg ?? ""}` };
    })
    .handleSearch("ext:ts-demo", (_principal, q) => ({
      hits: [{ uri: "fdb://eng/ext:ts-demo/doc/1", title: q.query }],
      total_hint: 1,
    }))
    .handleResource(["ext:ts-demo"], (_principal, uri) => ({
      uri,
      title: "TS Resource",
    }))
    .handleCommand("ping", (req) => ({ ok: true, output: `pong:${(req.args ?? []).join(",")}` }))
    .handleEvent((evt) => {
      if (evt) deliveredEventType = evt.type;
    });

  const runPromise = client.run(ac.signal);

  // Wait until handshake finishes.
  for (let i = 0; i < 100 && !readyFired; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(readyFired, true);
  assert.equal((registered as Record<string, unknown> | null)?.plugin_slug, "ts-demo");
  assert.ok(hostSocket);
  const hs: net.Socket = hostSocket;

  // http.invoke
  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 10, method: Methods.HTTPInvoke, params: { method: "GET", path: "/ping" } }));
  const httpResp = await waitResp(10);
  assert.equal((httpResp.result as { status_code: number }).status_code, 200);

  // tool.invoke
  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 11, method: Methods.ToolInvoke, params: { tool_name: "ts_echo", arguments: { msg: "hi" } } }));
  const toolResp = await waitResp(11);
  assert.equal((toolResp.result as { content: string }).content, "ts:hi");

  // search.query, resource.resolve, command.invoke, event.deliver
  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 12, method: Methods.SearchQuery, params: { query: { query: "wire" } } }));
  const searchResp = await waitResp(12);
  assert.equal((searchResp.result as { hits: Array<{ title: string }> }).hits[0]?.title, "wire");

  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 13, method: Methods.ResourceResolve, params: { uri: "fdb://eng/ext:ts-demo/doc/1" } }));
  const resResp = await waitResp(13);
  assert.equal((resResp.result as { title: string }).title, "TS Resource");

  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 14, method: Methods.CommandInvoke, params: { command: "ping", args: ["a", "b"] } }));
  const cmdResp = await waitResp(14);
  assert.equal((cmdResp.result as { output: string }).output, "pong:a,b");

  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 15, method: Methods.EventDeliver, params: { event: { id: "e1", type: "resource.upserted", source: "test" } } }));
  const evtResp = await waitResp(15);
  assert.equal((evtResp.result as { ok: boolean }).ok, true);
  assert.equal(deliveredEventType, "resource.upserted");

  // rpc.cancel aborts slow tool
  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 16, method: Methods.ToolInvoke, params: { tool_name: "ts_echo", arguments: { msg: "slow", delay_ms: 4000 } } }));
  await new Promise((r) => setTimeout(r, 25));
  hs.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, method: Methods.RPCCancel, params: { id: 16, reason: "cancel" } }));
  const cancelResp = await waitResp(16);
  assert.equal(cancelResp.error?.code, ErrorCodes.Canceled);

  // Wait for >= 1 heartbeat
  for (let i = 0; i < 40 && heartbeats === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(heartbeats >= 1, `expected >=1 heartbeat, got ${heartbeats}`);

  ac.abort();
  await runPromise;
  hs.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("WireClient Reverse WS with X-FDBase-Plugin-Token and automatic reconnect", async () => {
  let connCount = 0;
  let sawToken = "";

  const srv = http.createServer();
  const activeSockets = new Set<net.Socket>();
  srv.on("upgrade", (req, socket) => {
    activeSockets.add(socket as net.Socket);
    socket.on("close", () => activeSockets.delete(socket as net.Socket));
    socket.on("error", () => {
      // Ignore expected ECONNRESET during reconnect drop or teardown.
    });
    sawToken = String(req.headers[HEADER_PLUGIN_TOKEN.toLowerCase()] ?? "");
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const seq = ++connCount;
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodeClientWSFrames(buf);
      buf = decoded.rest;
      for (const txt of decoded.frames) {
        const f = JSON.parse(txt) as Frame;
        if (f.method === Methods.PluginRegister) {
          socket.write(
            encodeServerWSFrame(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: f.id,
                result: { accepted: true, plugin_slug: "ts-ws", protocol_version: "fdbase.wire/v2" },
              }),
            ),
          );
          if (seq === 1) {
            // Drop first connection to verify reconnect backoff!
            setTimeout(() => socket.destroy(), 20);
          }
        }
      }
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as net.AddressInfo;

  const ac = new AbortController();
  const client = new WireClient({
    slug: "ts-ws",
    transport: "reverse_ws",
    endpoint: `ws://127.0.0.1:${addr.port}/api/v1/ext/wire/ws`,
    token: "ts-secret-token",
    heartbeatIntervalMs: 0,
    reconnect: true,
    reconnectInitialDelayMs: 25,
    reconnectMaxDelayMs: 50,
  });

  const runPromise = client.run(ac.signal);

  for (let i = 0; i < 100 && connCount < 2; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(sawToken, "ts-secret-token");
  assert.ok(connCount >= 2, `expected reconnect (>=2 connections), got ${connCount}`);

  ac.abort();
  await runPromise;
  for (const s of activeSockets) s.destroy();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
});

function encodeServerRawWSFrame(fin: boolean, opcode: number, payload: Buffer): Buffer {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([b0, payload.length]), payload]);
  }
  const hdr = Buffer.allocUnsafe(4);
  hdr[0] = b0;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

test("WireClient Reverse WS reassembles fragmented RFC 6455 frames with interleaved ping and cleans up on handshake failure", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  let rejectMode = true;
  let serverClosedSocket = false;
  let fragReply: Frame | null = null;
  let pongSeen = false;

  const srv = http.createServer();
  const activeSockets = new Set<net.Socket>();
  srv.on("upgrade", (req, socket) => {
    activeSockets.add(socket as net.Socket);
    socket.on("error", () => {
      // Ignore expected ECONNRESET during handshake rejection or teardown.
    });
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    socket.on("end", () => {
      serverClosedSocket = true;
      socket.destroy();
    });
    socket.on("close", () => {
      activeSockets.delete(socket as net.Socket);
      serverClosedSocket = true;
    });

    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Also check for opcode 0xA Pong frame from client.
      while (buf.length >= 2) {
        const op = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let pos = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          pos = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          pos = 10;
        }
        const mLen = masked ? 4 : 0;
        if (buf.length < pos + mLen + len) break;
        const payload = Buffer.allocUnsafe(len);
        if (masked) {
          const mask = buf.subarray(pos, pos + 4);
          const raw = buf.subarray(pos + 4, pos + 4 + len);
          for (let i = 0; i < len; i++) payload[i] = raw[i]! ^ mask[i & 3]!;
        } else {
          buf.subarray(pos, pos + len).copy(payload);
        }
        buf = buf.subarray(pos + mLen + len);
        if (op === 0xa) {
          pongSeen = true;
          continue;
        }
        if (op !== 0x1) continue;
        const f = JSON.parse(payload.toString("utf8")) as Frame;
        if (f.method === Methods.PluginRegister) {
          if (rejectMode) {
            socket.write(
              encodeServerWSFrame(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: f.id,
                  error: { code: ErrorCodes.InvalidParams, message: "register denied" },
                }),
              ),
            );
          } else {
            socket.write(
              encodeServerWSFrame(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: f.id,
                  result: { accepted: true, plugin_slug: "ts-frag", protocol_version: "fdbase.wire/v2" },
                }),
              ),
            );
            // Send a large JSON-RPC tool.invoke split across 3 RFC 6455 fragments with an interleaved Ping!
            const bigMsg = "F".repeat(500);
            const fullJson = Buffer.from(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: 77,
                method: Methods.ToolInvoke,
                params: { tool_name: "frag_echo", arguments: { msg: bigMsg } },
              }),
              "utf8",
            );
            const p1 = fullJson.subarray(0, 120);
            const p2 = fullJson.subarray(120, 320);
            const p3 = fullJson.subarray(320);
            socket.write(encodeServerRawWSFrame(false, 0x1, p1));
            socket.write(encodeServerRawWSFrame(true, 0x9, Buffer.from("hb")));
            socket.write(encodeServerRawWSFrame(false, 0x0, p2));
            socket.write(encodeServerRawWSFrame(true, 0x0, p3));
          }
        } else if (!f.method && f.id === 77) {
          fragReply = f;
        }
      }
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as net.AddressInfo;

  try {
    // 1. Handshake rejection must tear down & close socket cleanly (no leak, no unhandledRejection).
    const rejClient = new WireClient({
      slug: "ts-frag",
      transport: "reverse_ws",
      endpoint: `ws://127.0.0.1:${addr.port}/ws`,
      heartbeatIntervalMs: 0,
    });
    await assert.rejects(() => rejClient.run(), /register denied/);
    for (let i = 0; i < 50 && !serverClosedSocket; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(serverClosedSocket, true, "expected client to close socket after handshake rejection");

    // 2. Fragmented WS message + interleaved ping reassembles cleanly; close during in-flight handler causes no unhandledRejection.
    rejectMode = false;
    const ac = new AbortController();
    const client = new WireClient({
      slug: "ts-frag",
      transport: "reverse_ws",
      endpoint: `ws://127.0.0.1:${addr.port}/ws`,
      heartbeatIntervalMs: 0,
    });
    client.handleTool({ name: "frag_echo", risk_level: "L0" }, (inv) => {
      const msg = String((inv.arguments as { msg?: string })?.msg ?? "");
      return { content: `len:${msg.length}` };
    });

    const runP = client.run(ac.signal);
    for (let i = 0; i < 100 && !fragReply; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(fragReply, "expected response to fragmented WS tool.invoke");
    const fragFrame = fragReply as unknown as Frame;
    assert.equal(fragFrame.error, undefined);
    assert.equal((fragFrame.result as { content: string }).content, "len:500");
    assert.equal(pongSeen, true, "expected client Pong reply to interleaved Ping");

    ac.abort();
    await runP;
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${String(unhandled)}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    for (const s of activeSockets) s.destroy();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("WireClient Streamable HTTP + ontology/connector RPCs + Principal.attrs + Frame.attachments", async () => {
  const sessionID = "sess-ts-e2e-01";
  const wantToken = "stream-secret-token";
  let sseRes: http.ServerResponse | null = null;
  let sawDelete = false;
  let registeredParams: Record<string, unknown> | null = null;
  let sawOutboundAttachments: AttachmentRef[] | undefined;

  const responses = new Map<number, Frame>();
  const waiters = new Map<number, (f: Frame) => void>();
  const waitResp = (id: number): Promise<Frame> =>
    new Promise((resolve, reject) => {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`timeout waiting for id=${id}`)), 3000);
      waiters.set(id, (f) => {
        clearTimeout(timer);
        resolve(f);
      });
    });

  const sendSSE = (eventName: string, data: string) => {
    sseRes?.write(`event: ${eventName}\ndata: ${data}\n\n`);
  };

  const srv = http.createServer((req, res) => {
    if (req.url !== "/api/v1/ext/wire/stream") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers[HEADER_PLUGIN_TOKEN.toLowerCase()] !== wantToken) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        [HEADER_WIRE_SESSION]: sessionID,
      });
      sseRes = res;
      // Send keepalive ping and comment lines to verify parser ignores them.
      res.write(": welcome comment\n\n");
      sendSSE("ping", "{}");
      return;
    }
    if (req.method === "DELETE") {
      if (req.headers[HEADER_WIRE_SESSION.toLowerCase()] === sessionID) {
        sawDelete = true;
      }
      res.writeHead(204).end();
      return;
    }
    if (req.method === "POST") {
      if (req.headers[HEADER_WIRE_SESSION.toLowerCase()] !== sessionID) {
        res.writeHead(400).end("bad session");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const f = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Frame;
        res.writeHead(202, { "Content-Type": "application/json" }).end(`{"ok":true}`);
        if (!f.method && f.id) {
          const w = waiters.get(f.id);
          if (w) {
            waiters.delete(f.id);
            w(f);
          } else {
            responses.set(f.id, f);
          }
          return;
        }
        if (f.method === Methods.PluginRegister && f.id) {
          registeredParams = f.params as Record<string, unknown>;
          sendSSE(
            "frame",
            JSON.stringify({
              jsonrpc: JSONRPC_VERSION,
              id: f.id,
              result: { accepted: true, plugin_slug: "ts-erp", protocol_version: WIRE_PROTOCOL_VERSION },
            }),
          );
        } else if (f.method === "host.blob_echo" && f.id) {
          sawOutboundAttachments = f.attachments;
          sendSSE(
            "frame",
            JSON.stringify({
              jsonrpc: JSONRPC_VERSION,
              id: f.id,
              result: { received: true },
              attachments: [{ uri: "fdb://erp/vfs/file/reply.bin", mime_type: "application/octet-stream", size_bytes: 9 }],
            }),
          );
        }
      });
      return;
    }
    res.writeHead(405).end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as net.AddressInfo;

  let readyFired = false;
  const ac = new AbortController();
  const client = new WireClient({
    slug: "ts-erp",
    version: "1.2.0",
    transport: "streamable_http",
    endpoint: `http://127.0.0.1:${addr.port}/api/v1/ext/wire/stream`,
    token: wantToken,
    heartbeatIntervalMs: 0,
    onReady: () => {
      readyFired = true;
    },
  });

  client
    .handleConnectorSyncBatch((principal, req, signal) => {
      const inAtts = getFrameAttachments(signal);
      return withAttachments(
        {
          records: [
            {
              source_pk: "ORD-1",
              data: { region: principal.attrs?.region, table: req.source_table, att_count: inAtts.length },
              lineage: { source_system: "ts-erp", source_pk: "ORD-1", synced_at: "2026-01-01T00:00:00Z" },
            },
          ],
          has_more: false,
        },
        [{ uri: "fdb://erp/vfs/file/batch.parquet", mime_type: "application/octet-stream", size_bytes: 128 }],
      );
    })
    .handleConnectorWriteback((principal, req) => ({
      request_id: req.request_id,
      status: "succeeded",
      external_ref: `EXT-${req.operation}-${String(principal.attrs?.dept ?? "")}`,
    }))
    .handleActionExecute((req) => ({
      execution_id: req.execution_id,
      status: "succeeded",
      output: {
        actor: req.principal.user_id,
        clearance: req.principal.attrs?.clearance,
        action: req.action_type,
      },
    }));

  const runP = client.run(ac.signal);
  try {
    for (let i = 0; i < 100 && !readyFired; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(readyFired, true);
    const caps = ((registeredParams as Record<string, unknown> | null)?.capabilities ?? []) as string[];
    assert.ok(caps.includes(Methods.ConnectorSyncBatch), `missing connector.sync_batch in ${caps}`);
    assert.ok(caps.includes(Methods.ConnectorWriteback), `missing connector.writeback in ${caps}`);
    assert.ok(caps.includes(Methods.ActionExecute), `missing action.execute in ${caps}`);

    // 1. connector.sync_batch with Principal.attrs + inbound & outbound Frame.attachments (multi-line SSE data!)
    const syncFrame = JSON.stringify({
      jsonrpc: JSONRPC_VERSION,
      id: 101,
      method: Methods.ConnectorSyncBatch,
      params: {
        principal: { user_id: "u1", role: "member", attrs: { region: "APAC" } },
        request: { connector_id: "c1", space_slug: "erp", source_table: "orders", sync_mode: "full_refresh" },
      },
      attachments: [{ uri: "fdb://erp/vfs/file/in.csv", mime_type: "text/csv", size_bytes: 64 }],
    });
    const splitAt = syncFrame.indexOf(",") + 1;
    sseRes!.write(`event: frame\ndata: ${syncFrame.slice(0, splitAt)}\ndata: ${syncFrame.slice(splitAt)}\n\n`);
    const syncResp = await waitResp(101);
    assert.equal(syncResp.error, undefined);
    const syncResult = syncResp.result as { records: Array<{ data: { region: string; att_count: number } }> };
    assert.equal(syncResult.records[0]?.data.region, "APAC");
    assert.equal(syncResult.records[0]?.data.att_count, 1);
    assert.equal(syncResp.attachments?.[0]?.uri, "fdb://erp/vfs/file/batch.parquet");

    // 2. connector.writeback with Principal.attrs passthrough
    sendSSE(
      "frame",
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id: 102,
        method: Methods.ConnectorWriteback,
        params: {
          principal: { user_id: "u1", attrs: { dept: "finance" } },
          request: { request_id: "wb-1", connector_id: "c1", space_slug: "erp", operation: "approve" },
        },
      }),
    );
    const wbResp = await waitResp(102);
    assert.equal(wbResp.error, undefined);
    assert.equal((wbResp.result as { external_ref: string }).external_ref, "EXT-approve-finance");

    // 3. action.execute with Principal.attrs passthrough
    sendSSE(
      "frame",
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id: 103,
        method: Methods.ActionExecute,
        params: {
          request: {
            execution_id: "exec-1",
            namespace: "erp",
            action_type: "approve_po",
            space_slug: "erp",
            principal: { user_id: "u9", role: "owner", attrs: { clearance: "L3" } },
          },
        },
      }),
    );
    const actResp = await waitResp(103);
    assert.equal(actResp.error, undefined);
    assert.deepEqual((actResp.result as { output: unknown }).output, {
      actor: "u9",
      clearance: "L3",
      action: "approve_po",
    });

    // 4. Invalid params rejection on action.execute (missing principal.user_id)
    sendSSE(
      "frame",
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id: 104,
        method: Methods.ActionExecute,
        params: { request: { execution_id: "exec-2", namespace: "erp", action_type: "approve_po", space_slug: "erp", principal: {} } },
      }),
    );
    const badResp = await waitResp(104);
    assert.equal(badResp.error?.code, ErrorCodes.InvalidParams);

    // 5. Outbound client.callWithAttachments roundtrip
    const outRes = await client.callWithAttachments(
      "host.blob_echo",
      { name: "upload" },
      [{ uri: "fdb://erp/vfs/file/out.bin", mime_type: "application/octet-stream", size_bytes: 12 }],
    );
    const outAtts = sawOutboundAttachments as AttachmentRef[] | undefined;
    assert.equal(outAtts?.[0]?.uri, "fdb://erp/vfs/file/out.bin");
    assert.equal(outRes.attachments?.[0]?.uri, "fdb://erp/vfs/file/reply.bin");

    // 6. Close sends HTTP DELETE to tear down server session
    ac.abort();
    await runP;
    for (let i = 0; i < 40 && !sawDelete; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(sawDelete, true, "expected DELETE session cleanup on StreamableHTTPTransport close");
  } finally {
    ac.abort();
    (sseRes as http.ServerResponse | null)?.end();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("Protocol parity contract matches Go wireclient/protocol.go", () => {
  assert.equal(JSONRPC_VERSION, "2.0");
  assert.equal(WIRE_PROTOCOL_VERSION, "fdbase.wire/v2");
  assert.equal(HEADER_PLUGIN_TOKEN, "X-FDBase-Plugin-Token");
  assert.equal(HEADER_WIRE_SESSION, "X-FDBase-Wire-Session");
  assert.equal(Methods.ConnectorSyncBatch, "connector.sync_batch");
  assert.equal(Methods.ConnectorWriteback, "connector.writeback");
  assert.equal(Methods.ActionExecute, "action.execute");
  assert.equal(ErrorCodes.Canceled, -32800);
});
