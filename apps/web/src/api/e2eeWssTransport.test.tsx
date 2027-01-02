import { afterEach, describe, expect, it, vi } from 'vitest';
const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};
import {
  E2eeWssTransport,
  type RelayPresenceState,
  type WebSocketLike,
} from './e2eeWssTransport';
import {
  checkVersionFloor,
  importX25519PrivateKey,
  NoiseIkHandshake,
  type NoiseTransportState,
  UpgradeRequiredError,
} from './noiseIk';
import {
  bytesToHex,
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
  type ExportedKeyPair,
  generateX25519KeyPair,
  hexToBytes,
  RELAY_FRAME_TYPE,
} from './remoteCrypto';
import {
  decryptWebPushEnvelope,
  PushReplayCache,
  sealWebPushPayload,
  WebPushDecryptError,
  WebPushKeyLockedError,
} from './webPushDecrypt';

const enc = new TextEncoder();
const dec = new TextDecoder();

interface GoldenVectors {
  noise_ik: {
    route_mode: 'relay';
    initiator_static_sk_hex: string;
    initiator_static_pk_hex: string;
    initiator_ephemeral_sk_hex: string;
    initiator_ephemeral_pk_hex: string;
    responder_static_sk_hex: string;
    responder_static_pk_hex: string;
    responder_ephemeral_sk_hex: string;
    responder_ephemeral_pk_hex: string;
    msg1_payload_utf8: string;
    msg1_wire_hex: string;
    msg2_payload_utf8: string;
    msg2_wire_hex: string;
    handshake_hash_hex: string;
    transport_messages: Array<{
      direction: 'i2r' | 'r2i';
      ad_hex: string;
      plaintext_utf8: string;
      ciphertext_hex: string;
    }>;
  };
}

class MockWebSocket implements WebSocketLike {
  binaryType = 'arraybuffer';
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];

  constructor(
    readonly url: string,
    private readonly onClientSend: (ws: MockWebSocket, data: string | Uint8Array) => void,
  ) {
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.onopen?.({});
      }
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    const normalized =
      typeof data === 'string'
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.sent.push(normalized);
    this.onClientSend(this, normalized);
  }

  deliver(data: string | Uint8Array): void {
    if (this.readyState !== 1) return;
    this.onmessage?.({ data });
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

async function createHostResponderHarness(options?: {
  routeKind?: 'direct_wss' | 'relay';
  relayLinkId?: number;
  hostVersion?: string;
  minClientVersion?: string;
  protocolVersion?: number;
  hostStatic?: ExportedKeyPair;
  onDecrypted?: (
    msg: Record<string, unknown>,
    reply: (payload: unknown, frameType?: 0 | 2) => Promise<void>,
    ws: MockWebSocket,
  ) => Promise<void> | void;
}) {
  const hostStatic = options?.hostStatic ?? (await generateX25519KeyPair());
  const routeKind = options?.routeKind ?? 'direct_wss';
  const sockets: MockWebSocket[] = [];
  const controlFrames: Array<Record<string, unknown>> = [];
  const receivedLinkIds: number[] = [];
  const decryptedOrder: Array<Record<string, unknown>> = [];
  const socketNoises = new Map<MockWebSocket, NoiseTransportState>();

  const wsFactory = (url: string): WebSocketLike => {
    let responderHs: NoiseIkHandshake | null = null;
    let chain: Promise<void> = Promise.resolve();
    const ws = new MockWebSocket(url, (_sock, data) => {
      if (typeof data === 'string') {
        controlFrames.push(JSON.parse(data) as Record<string, unknown>);
        return;
      }
      chain = chain.then(async () => {
        const frame = decodeRelayBinaryFrame(data);
        receivedLinkIds.push(frame.linkId);
        if (frame.frameType === RELAY_FRAME_TYPE.HANDSHAKE) {
          responderHs = await NoiseIkHandshake.create({
            initiator: false,
            routeMode: routeKind === 'relay' ? 'relay' : 'direct_wss',
            localStatic: hostStatic,
          });
          await responderHs.readMessage(frame.payload);
          const ack = enc.encode(
            JSON.stringify({
              type: 'ack',
              protocol_version: options?.protocolVersion ?? 1,
              host_version: options?.hostVersion ?? '1.0.0',
              min_client_version: options?.minClientVersion ?? '1.0.0',
              host_id: 'host-alpha',
            }),
          );
          const msg2 = await responderHs.writeMessage(ack);
          const noise = await responderHs.intoTransport();
          socketNoises.set(ws, noise);
          ws.deliver(
            encodeRelayBinaryFrame({
              frameType: RELAY_FRAME_TYPE.HANDSHAKE,
              linkId: frame.linkId,
              payload: msg2,
            }),
          );
          return;
        }
        const noise = socketNoises.get(ws);
        if (!noise) return;
        const pt = await noise.decrypt(frame.payload);
        const parsed = JSON.parse(dec.decode(pt)) as Record<string, unknown>;
        decryptedOrder.push(parsed);
        const reply = async (payload: unknown, ft: 0 | 2 = RELAY_FRAME_TYPE.DATA) => {
          const ct = await noise.encrypt(enc.encode(JSON.stringify(payload)));
          ws.deliver(
            encodeRelayBinaryFrame({
              frameType: ft,
              linkId: frame.linkId,
              payload: ct,
            }),
          );
        };
        await options?.onDecrypted?.(parsed, reply, ws);
      });
    });
    sockets.push(ws);
    if (routeKind === 'relay') {
      const assignedLinkId = options?.relayLinkId ?? 1;
      queueMicrotask(() => {
        queueMicrotask(() => {
          ws.deliver(
            JSON.stringify({
              type: 'open',
              link_id: assignedLinkId,
              device_pub: 'dev-pub',
              protocol_version: 1,
              client_version: '1.0.0',
            }),
          );
        });
      });
    }
    return ws;
  };

  return { hostStatic, sockets, controlFrames, receivedLinkIds, decryptedOrder, wsFactory, socketNoises };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Noise_IK_25519_AESGCM_SHA256 pure WebCrypto golden vectors', () => {
  it('matches docs/contracts/fixtures/remote-channel-vectors.json byte-for-byte', async () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL('../../../../docs/contracts/fixtures/remote-channel-vectors.json', import.meta.url),
        'utf8',
      ),
    ) as GoldenVectors;
    const v = vectors.noise_ik;

    const makeKp = async (skHex: string, pkHex: string): Promise<ExportedKeyPair> => {
      const privateKey = await importX25519PrivateKey(hexToBytes(skHex));
      expect(privateKey.extractable).toBe(false);
      return {
        keyPair: { privateKey, publicKey: privateKey },
        publicKeyRaw: hexToBytes(pkHex),
      };
    };

    const initStatic = await makeKp(v.initiator_static_sk_hex, v.initiator_static_pk_hex);
    const initEph = await makeKp(v.initiator_ephemeral_sk_hex, v.initiator_ephemeral_pk_hex);
    const respStatic = await makeKp(v.responder_static_sk_hex, v.responder_static_pk_hex);
    const respEph = await makeKp(v.responder_ephemeral_sk_hex, v.responder_ephemeral_pk_hex);

    const initiator = await NoiseIkHandshake.create({
      initiator: true,
      routeMode: v.route_mode,
      localStatic: initStatic,
      remoteStaticPublicKey: respStatic.publicKeyRaw,
      localEphemeral: initEph,
    });
    const responder = await NoiseIkHandshake.create({
      initiator: false,
      routeMode: v.route_mode,
      localStatic: respStatic,
      localEphemeral: respEph,
    });

    const msg1Wire = await initiator.writeMessage(enc.encode(v.msg1_payload_utf8));
    expect(bytesToHex(msg1Wire)).toBe(v.msg1_wire_hex);
    expect(dec.decode(await responder.readMessage(msg1Wire))).toBe(v.msg1_payload_utf8);

    const msg2Wire = await responder.writeMessage(enc.encode(v.msg2_payload_utf8));
    expect(bytesToHex(msg2Wire)).toBe(v.msg2_wire_hex);
    expect(dec.decode(await initiator.readMessage(msg2Wire))).toBe(v.msg2_payload_utf8);

    const initTr = await initiator.intoTransport();
    const respTr = await responder.intoTransport();
    expect(bytesToHex(initTr.handshakeHash)).toBe(v.handshake_hash_hex);
    expect(bytesToHex(respTr.handshakeHash)).toBe(v.handshake_hash_hex);

    for (const tm of v.transport_messages) {
      const ad = hexToBytes(tm.ad_hex);
      const pt = enc.encode(tm.plaintext_utf8);
      if (tm.direction === 'i2r') {
        const ct = await initTr.encrypt(pt, ad);
        expect(bytesToHex(ct)).toBe(tm.ciphertext_hex);
        expect(dec.decode(await respTr.decrypt(ct, ad))).toBe(tm.plaintext_utf8);
      } else {
        const ct = await respTr.encrypt(pt, ad);
        expect(bytesToHex(ct)).toBe(tm.ciphertext_hex);
        expect(dec.decode(await initTr.decrypt(ct, ad))).toBe(tm.plaintext_utf8);
      }
    }
  });

  it('enforces version floor with structured UpgradeRequiredError', () => {
    expect(() =>
      checkVersionFloor({
        peerRole: 'client',
        currentProtocolVersion: 1,
        minProtocolVersion: 1,
        currentVersion: '0.9.0',
        minVersion: '1.0.0',
      }),
    ).toThrow(UpgradeRequiredError);
  });
});

describe('E2eeWssTransport live mock-WebSocket e2e', () => {
  it('completes Noise_IK, multiplexes concurrent RPCs, and streams SSE events with boot_id + rev catch-up', async () => {
    const subOpens: Array<Record<string, unknown>> = [];
    const harness = await createHostResponderHarness({
      routeKind: 'direct_wss',
      onDecrypted: async (msg, reply) => {
        if (msg.kind === 'rpc_req') {
          const delay = msg.req_id === 1 ? 25 : 2;
          setTimeout(() => {
            void reply({
              kind: 'rpc_res',
              req_id: msg.req_id,
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: msg.path, req_id: msg.req_id }),
            });
          }, delay);
        } else if (msg.kind === 'sub_open') {
          subOpens.push(msg);
          const nextRev = Number(msg.since ?? 0) + 1;
          await reply(
            {
              id: nextRev,
              sub: msg.sub,
              ev: { type: 'heartbeat', boot_id: 'boot-42', rev: nextRev },
            },
            RELAY_FRAME_TYPE.CONTROL,
          );
        }
      },
    });

    const transport = new E2eeWssTransport({
      routeKind: 'direct_wss',
      url: 'wss://host.example.com/api/v1/connect/channel',
      hostId: 'host-alpha',
      hostStaticX25519Pub: harness.hostStatic.publicKeyRaw,
      wsFactory: harness.wsFactory,
      heartbeatIntervalMs: 0,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
    });

    const [r1, r2] = await Promise.all([
      transport.request('/api/v1/spaces'),
      transport.request('/api/v1/approvals'),
    ]);
    expect(await r1.json()).toEqual({ path: '/api/v1/spaces', req_id: 1 });
    expect(await r2.json()).toEqual({ path: '/api/v1/approvals', req_id: 2 });

    const seenRevs: number[] = [];
    const seenBoots: string[] = [];
    const unsub = transport.subscribeEvents('tok-1', () => {}, {
      initialRev: 5,
      initialBootId: 'boot-41',
      onRev: (r) => seenRevs.push(r),
      onBootId: (b) => seenBoots.push(b),
    });

    await vi.waitFor(() => expect(seenRevs).toContain(6));
    expect(seenBoots).toContain('boot-42');

    // Simulate network drop -> automatic reconnect -> catch-up from rev=6 & boot_id='boot-42'
    harness.sockets[0].close(1006, 'drop');
    await vi.waitFor(() => expect(subOpens.length).toBe(2));
    expect(subOpens[1]).toMatchObject({ since: 6, boot_id: 'boot-42' });
    await vi.waitFor(() => expect(seenRevs).toContain(7));

    unsub();
    transport.close();
  });

  it('supports relay FDBase-Sig, relay-assigned link_id, presence tracking, drain switch, and acl_revoked terminal close', async () => {
    const presences: RelayPresenceState[] = [];
    const harness = await createHostResponderHarness({
      routeKind: 'relay',
      relayLinkId: 7,
      onDecrypted: async (msg, reply) => {
        if (msg.kind === 'rpc_req') {
          await reply({ kind: 'rpc_res', req_id: msg.req_id, status: 200, body: '{"ok":true}' });
        }
      },
    });
    const transport = new E2eeWssTransport({
      routeKind: 'relay',
      url: 'wss://relay-a.fdbase.com/v1/relay/device/host-alpha',
      hostId: 'host-alpha',
      hostStaticX25519Pub: harness.hostStatic.publicKeyRaw,
      wsFactory: harness.wsFactory,
      heartbeatIntervalMs: 0,
      onPresenceChange: (p) => presences.push(p),
    });

    await transport.connect();
    expect(harness.sockets[0].url).toContain('fdbase_sig=v%3D1%2Cpk%3D');
    const rpcRes = await transport.request('/api/v1/ping');
    expect(await rpcRes.json()).toEqual({ ok: true });
    // Both Noise_IK handshake (0x11) and subsequent RPC data frame (0x10) must use relay-assigned link_id 7
    expect(harness.receivedLinkIds).toEqual([7, 7]);

    harness.sockets[0].deliver(
      JSON.stringify({ type: 'presence', host_id: 'host-alpha', online: true, session_epoch: 3, active_links: 2 }),
    );
    expect(presences[0]).toEqual({ hostId: 'host-alpha', online: true, sessionEpoch: 3, activeLinks: 2 });

    // Drain switches to alternate relay URL automatically
    harness.sockets[0].deliver(
      JSON.stringify({
        type: 'drain',
        reason: 'rolling_upgrade',
        retry_after_ms: 10,
        alternate_relay_url: 'wss://relay-b.fdbase.com/v1/relay/device/host-alpha',
      }),
    );
    await vi.waitFor(() => expect(harness.sockets.length).toBe(2));
    expect(transport.getActiveUrl()).toBe('wss://relay-b.fdbase.com/v1/relay/device/host-alpha');

    // acl_revoked closes permanently without further reconnect
    harness.sockets[1].deliver(JSON.stringify({ type: 'close', link_id: 7, reason: 'acl_revoked' }));
    expect(transport.getState()).toBe('closed');
    await expect(transport.connect()).rejects.toThrow('FullRevoke');
  });

  it('emits structured UpgradeRequiredError and stops reconnecting on version floor mismatch', async () => {
    const upgradeErrors: UpgradeRequiredError[] = [];
    const harness = await createHostResponderHarness({
      routeKind: 'direct_wss',
      minClientVersion: '2.0.0',
    });
    const transport = new E2eeWssTransport({
      routeKind: 'direct_wss',
      url: 'wss://host.example.com/api/v1/connect/channel',
      hostId: 'host-alpha',
      hostStaticX25519Pub: harness.hostStatic.publicKeyRaw,
      clientVersion: '1.0.0',
      wsFactory: harness.wsFactory,
      heartbeatIntervalMs: 0,
      onUpgradeRequired: (e) => upgradeErrors.push(e),
    });

    await expect(transport.connect()).rejects.toThrow(UpgradeRequiredError);
    expect(transport.getState()).toBe('upgrade_required');
    expect(upgradeErrors).toHaveLength(1);
    expect(upgradeErrors[0].message).toContain('2.0.0');
  });

  it('preempts queued low-priority attachment chunks with high-priority approval/stop/ping frames', async () => {
    const harness = await createHostResponderHarness({
      routeKind: 'direct_wss',
      onDecrypted: async (msg, reply) => {
        if (msg.kind === 'rpc_req' || (msg.kind === 'rpc_req_chunk' && msg.chunk_index === Number(msg.total_chunks) - 1)) {
          await reply({ kind: 'rpc_res', req_id: msg.req_id, status: 200, body: '{}' });
        }
      },
    });
    const transport = new E2eeWssTransport({
      routeKind: 'direct_wss',
      url: 'wss://host.example.com/api/v1/connect/channel',
      hostId: 'host-alpha',
      hostStaticX25519Pub: harness.hostStatic.publicKeyRaw,
      wsFactory: harness.wsFactory,
      heartbeatIntervalMs: 0,
      lowPriorityChunkBytes: 1024,
    });
    await transport.connect();

    // Queue a 4-chunk low-priority upload + urgent approval & ping in the same tick
    const bigBody = 'x'.repeat(4096);
    const uploadPromise = transport.request('/api/v1/attachments/upload', { method: 'POST', body: bigBody });
    const approvePromise = transport.request('/api/v1/approvals/apr-1/approve', { method: 'POST', body: '{}' });
    transport.sendHighPriorityPing(12345);

    await Promise.all([uploadPromise, approvePromise]);

    const firstHighIdx = harness.decryptedOrder.findIndex((m) => m.path === '/api/v1/approvals/apr-1/approve');
    const pingIdx = harness.decryptedOrder.findIndex((m) => m.kind === 'ping');
    const firstChunkIdx = harness.decryptedOrder.findIndex((m) => m.kind === 'rpc_req_chunk');
    expect(firstHighIdx).toBeGreaterThanOrEqual(0);
    expect(pingIdx).toBeGreaterThanOrEqual(0);
    expect(firstChunkIdx).toBeGreaterThan(firstHighIdx);
    expect(firstChunkIdx).toBeGreaterThan(pingIdx);

    transport.close();
  });
});

describe('Web Push dual-layer E2EE decryption (pure WebCrypto)', () => {
  it('decrypts sealed X25519+HKDF+AES-256-GCM payload, dedupes replays, rejects tampering, and falls back when locked', async () => {
    const devPushKp = await generateX25519KeyPair();
    expect(devPushKp.keyPair.privateKey.extractable).toBe(false);

    const envelope = await sealWebPushPayload({
      payload: { title: '待审批操作', body: 'Agent 请求执行 git push', kind: 'approval', approval_id: 'apr-9' },
      hostId: 'host-alpha',
      deviceId: 'dev-web-1',
      pushId: 'push-001',
      devicePushPublicKeyRaw: devPushKp.publicKeyRaw,
      createdAtSec: 1_800_000_000,
      ttlSec: 3600,
    });

    const replayCache = new PushReplayCache(2);
    const provider = {
      getPushKey: async () => ({ privateKey: devPushKp.keyPair.privateKey, publicKeyRaw: devPushKp.publicKeyRaw }),
    };

    const decrypted = await decryptWebPushEnvelope(envelope, provider, replayCache, { nowSec: 1_800_000_100 });
    expect(decrypted.decryptedLocally).toBe(true);
    expect(decrypted.usedFallback).toBe(false);
    expect(decrypted.title).toBe('待审批操作');
    expect(decrypted.payload?.approval_id).toBe('apr-9');

    // Replay dedupe rejects duplicate push_id
    await expect(
      decryptWebPushEnvelope(envelope, provider, replayCache, { nowSec: 1_800_000_101 }),
    ).rejects.toMatchObject({ code: 'replayed_push_id' });

    // Tampered AAD (host_id modified) fails AEAD decryption
    const tampered = { ...envelope, push_id: 'push-002', host_id: 'host-evil' };
    await expect(
      decryptWebPushEnvelope(tampered, provider, replayCache, { nowSec: 1_800_000_102 }),
    ).rejects.toBeInstanceOf(WebPushDecryptError);

    // Expired notification is rejected
    await expect(
      decryptWebPushEnvelope({ ...envelope, push_id: 'push-003' }, provider, replayCache, { nowSec: 1_800_005_000 }),
    ).rejects.toMatchObject({ code: 'expired' });

    // Locked / unavailable key degrades gracefully to privacy-preserving fallback
    const lockedRes = await decryptWebPushEnvelope(
      { ...envelope, push_id: 'push-004' },
      { getPushKey: async () => { throw new WebPushKeyLockedError(); } },
      replayCache,
      { nowSec: 1_800_000_120 },
    );
    expect(lockedRes.decryptedLocally).toBe(false);
    expect(lockedRes.usedFallback).toBe(true);
    expect(lockedRes.title).toBe('FDBase 新消息');
  });
});
