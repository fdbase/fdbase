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
  JSONRPC_VERSION,
  Methods,
  WireClient,
  WireRPCError,
  jsonResponse,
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
    let buf = Buffer.alloc(0);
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

  // http.invoke
  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 10, method: Methods.HTTPInvoke, params: { method: "GET", path: "/ping" } }));
  const httpResp = await waitResp(10);
  assert.equal((httpResp.result as { status_code: number }).status_code, 200);

  // tool.invoke
  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 11, method: Methods.ToolInvoke, params: { tool_name: "ts_echo", arguments: { msg: "hi" } } }));
  const toolResp = await waitResp(11);
  assert.equal((toolResp.result as { content: string }).content, "ts:hi");

  // search.query, resource.resolve, command.invoke, event.deliver
  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 12, method: Methods.SearchQuery, params: { query: { query: "wire" } } }));
  const searchResp = await waitResp(12);
  assert.equal((searchResp.result as { hits: Array<{ title: string }> }).hits[0]?.title, "wire");

  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 13, method: Methods.ResourceResolve, params: { uri: "fdb://eng/ext:ts-demo/doc/1" } }));
  const resResp = await waitResp(13);
  assert.equal((resResp.result as { title: string }).title, "TS Resource");

  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 14, method: Methods.CommandInvoke, params: { command: "ping", args: ["a", "b"] } }));
  const cmdResp = await waitResp(14);
  assert.equal((cmdResp.result as { output: string }).output, "pong:a,b");

  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 15, method: Methods.EventDeliver, params: { event: { id: "e1", type: "resource.upserted", source: "test" } } }));
  const evtResp = await waitResp(15);
  assert.equal((evtResp.result as { ok: boolean }).ok, true);
  assert.equal(deliveredEventType, "resource.upserted");

  // rpc.cancel aborts slow tool
  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, id: 16, method: Methods.ToolInvoke, params: { tool_name: "ts_echo", arguments: { msg: "slow", delay_ms: 4000 } } }));
  await new Promise((r) => setTimeout(r, 25));
  hostSocket!.write(encodeUDSFrame({ jsonrpc: JSONRPC_VERSION, method: Methods.RPCCancel, params: { id: 16, reason: "cancel" } }));
  const cancelResp = await waitResp(16);
  assert.equal(cancelResp.error?.code, ErrorCodes.Canceled);

  // Wait for >= 1 heartbeat
  for (let i = 0; i < 40 && heartbeats === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(heartbeats >= 1, `expected >=1 heartbeat, got ${heartbeats}`);

  ac.abort();
  await runPromise;
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("WireClient Reverse WS with X-FDBase-Plugin-Token and automatic reconnect", async () => {
  let connCount = 0;
  let sawToken = "";

  const srv = http.createServer();
  srv.on("upgrade", (req, socket) => {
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
    let buf = Buffer.alloc(0);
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
  srv.close();
});
