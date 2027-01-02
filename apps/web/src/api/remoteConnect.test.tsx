import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetchRaw, subscribeSystemEvents } from './client';
import {
  base64UrlToBytes,
  buildE2eePrologue,
  buildFdbaseSigCanonical,
  bytesToHex,
  decodeRelayBinaryFrame,
  decryptAes256Gcm,
  deriveAes256GcmKey,
  deriveX25519SharedSecret,
  encodeNoiseNonce,
  encodeRelayBinaryFrame,
  encryptAes256Gcm,
  formatFdbaseSigHeader,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  hexToBytes,
  importAes256GcmKey,
  isFdbaseSigTimestampValid,
  PrioritySendQueue,
  RELAY_FRAME_HEADER_BYTES,
  RELAY_FRAME_TYPE,
  RELAY_MAX_FRAME_PAYLOAD_BYTES,
  RELAY_WIRE_VERSION,
  sha256Hex,
  signFdbaseSig,
  verifyFdbaseSig,
} from './remoteCrypto';
import {
  type FdbTransport,
  getActiveTransport,
  resetActiveTransport,
  SameOriginHttpTransport,
  setActiveTransport,
} from './transport';
import {
  formatWebRouteBadge,
  selectWebRoutes,
  type WebRouteCandidate,
} from './webRouteSelector';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => {
  resetActiveTransport();
  vi.restoreAllMocks();
});

describe('ADR-0009 WebCrypto E2EE primitives (zero Wasm)', () => {
  it('generates non-extractable Ed25519 & X25519 keys and completes ECDH + HKDF + AES-256-GCM round-trip', async () => {
    const aliceSign = await generateEd25519KeyPair();
    expect(aliceSign.keyPair.privateKey.extractable).toBe(false);
    expect(aliceSign.publicKeyRaw.byteLength).toBe(32);

    const aliceDh = await generateX25519KeyPair();
    const bobDh = await generateX25519KeyPair();
    expect(aliceDh.keyPair.privateKey.extractable).toBe(false);
    expect(bobDh.keyPair.privateKey.extractable).toBe(false);
    expect(aliceDh.publicKeyRaw.byteLength).toBe(32);

    const sharedA = await deriveX25519SharedSecret(
      aliceDh.keyPair.privateKey,
      bobDh.publicKeyRaw,
    );
    const sharedB = await deriveX25519SharedSecret(
      bobDh.keyPair.privateKey,
      aliceDh.publicKeyRaw,
    );
    expect(sharedA).toEqual(sharedB);
    expect(sharedA.byteLength).toBe(32);

    const salt = encoder.encode('fdbase-salt-v1');
    const info = buildE2eePrologue('Noise_IK_25519_AESGCM_SHA256', 'relay');
    const keyA = await deriveAes256GcmKey(sharedA, salt, info);
    const keyB = await deriveAes256GcmKey(sharedB, salt, info);
    expect(keyA.extractable).toBe(false);
    expect(keyB.extractable).toBe(false);

    // Big-endian Noise AES-GCM nonce: [0,0,0,0] || be64(42)
    const nonce = encodeNoiseNonce(42n);
    expect(nonce.byteLength).toBe(12);
    expect(Array.from(nonce)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 42]);

    const aad = encoder.encode('host-1:link-7');
    const plaintext = encoder.encode('approve:req_12345');
    const ciphertext = await encryptAes256Gcm(keyA, plaintext, nonce, aad);
    expect(ciphertext.byteLength).toBe(plaintext.byteLength + 16);

    const decrypted = await decryptAes256Gcm(keyB, ciphertext, nonce, aad);
    expect(decoder.decode(decrypted)).toBe('approve:req_12345');

    await expect(
      decryptAes256Gcm(keyB, ciphertext, nonce, encoder.encode('host-2:link-7')),
    ).rejects.toThrow();

    const tampered = new Uint8Array(ciphertext);
    tampered[0] ^= 0xff;
    await expect(decryptAes256Gcm(keyB, tampered, nonce, aad)).rejects.toThrow();
  });

  it('matches connect-proto remote-channel-vectors.json golden vectors byte-for-byte', async () => {
    // 1. Prologue format: b"fdbase-e2ee-v1" || suite_id || route_mode
    const prologue = buildE2eePrologue('Noise_IK_25519_AESGCM_SHA256', 'relay');
    expect(bytesToHex(prologue)).toBe(
      '6664626173652d653265652d76314e6f6973655f494b5f32353531395f41455347434d5f53484132353672656c6179',
    );

    // 2. Noise_IK AES-256-GCM transport messages (i2r & r2i, counter 0 and 1 with AAD)
    const i2rKey = await importAes256GcmKey(
      hexToBytes('f64a53bf579e222b4670772162488efa20e40e1eea0cab8618afcbb7826302ba'),
    );
    const r2iKey = await importAes256GcmKey(
      hexToBytes('9e74f203005739c1f1fa8ebc48a692148973a5ffd04822c22b2b269ef7a36a18'),
    );
    expect(i2rKey.extractable).toBe(false);

    const ct0 = await encryptAes256Gcm(
      i2rKey,
      encoder.encode('{"req_id":1,"op":"ping"}'),
      encodeNoiseNonce(0n),
    );
    expect(bytesToHex(ct0)).toBe(
      '788929526ef315b45045dc63d9c8f2b79fde536c3d5f7070705e5939d3933031cb9044f1284920cd',
    );

    const pt1 = await decryptAes256Gcm(
      r2iKey,
      hexToBytes('ae4fc629a0daee53e0dd4a2f50ede26cc7f07a80c754ccff6f75c540f4380d9f0dfc6aa30223'),
      encodeNoiseNonce(0n),
    );
    expect(decoder.decode(pt1)).toBe('{"req_id":1,"ok":true}');

    const ct2 = await encryptAes256Gcm(
      i2rKey,
      encoder.encode('approve:grant-42'),
      encodeNoiseNonce(1n),
      hexToBytes('7265713a32'),
    );
    expect(bytesToHex(ct2)).toBe(
      '4b5dc6dc8629911aa3bd1f43e8265a2bc3900dafa2e7d8ecca3772c9212261c2',
    );

    // 3. FDBase-Sig golden vector (canonical string, Ed25519 signature, header value)
    const emptyBodySha = await sha256Hex('');
    expect(emptyBodySha).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    const canonical = buildFdbaseSigCanonical({
      method: 'GET',
      authority: 'relay.fdbase.com',
      pathAndQuery: '/v1/relay/device/host-alpha?v=1',
      timestampSec: 1798848000,
      nonce: 'nonce_0123456789abcdef',
      bodySha256Hex: emptyBodySha,
    });
    const canonicalMixedCaseAuthority = buildFdbaseSigCanonical({
      method: 'get',
      authority: '  RELAY.FDBASE.COM  ',
      pathAndQuery: '/v1/relay/device/host-alpha?v=1',
      timestampSec: 1798848000,
      nonce: 'nonce_0123456789abcdef',
      bodySha256Hex: emptyBodySha.toUpperCase(),
    });
    expect(canonicalMixedCaseAuthority).toBe(canonical);
    const goldenPub = hexToBytes(
      '0b47823e71095dd59be78ac271c576ef389f87b64561ab07cf9a4ebcd02d2041',
    );
    const goldenSig = hexToBytes(
      '77761544d54b4745992b5961d040b772fd6887687ffd071878561a9a01804648566fa2c867a2b8e47cecce9e54fdda3f6eaec3e3eae133b698f4cfc22ae18009',
    );
    expect(await verifyFdbaseSig(goldenPub, canonical, goldenSig)).toBe(true);
    expect(await verifyFdbaseSig(goldenPub, canonicalMixedCaseAuthority, goldenSig)).toBe(true);
    expect(
      formatFdbaseSigHeader({
        publicKeyRaw: goldenPub,
        timestampSec: 1798848000,
        nonce: 'nonce_0123456789abcdef',
        signature: goldenSig,
      }),
    ).toBe(
      'v=1,pk=C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE,ts=1798848000,nonce=nonce_0123456789abcdef,sig=d3YVRNVLR0WZK1lh0EC3cv1oh2h__QcYeFYamgGARkhWb6LIZ6K45Hzszp5U_do_bq7D4-rhM7aY9M_CKuGACQ',
    );
    expect(base64UrlToBytes('C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE')).toEqual(goldenPub);

    // 4. Relay Wire v1 binary frames (data=0x10, handshake=0x11)
    const dataFrame = encodeRelayBinaryFrame({
      frameType: RELAY_FRAME_TYPE.DATA,
      linkId: 42,
      payload: encoder.encode('opaque-e2ee-ciphertext-bytes'),
    });
    expect(bytesToHex(dataFrame)).toBe(
      '100000002a6f70617175652d653265652d636970686572746578742d6279746573',
    );
    const hsFrame = encodeRelayBinaryFrame({
      frameType: RELAY_FRAME_TYPE.HANDSHAKE,
      linkId: 7,
      payload: encoder.encode('noise-handshake-msg'),
    });
    expect(bytesToHex(hsFrame)).toBe(
      '11000000076e6f6973652d68616e647368616b652d6d7367',
    );
  });

  it('signs/verifies ephemeral FDBase-Sig and enforces ±60s window & relay frame bounds', async () => {
    const kp = await generateEd25519KeyPair();
    const canonical = buildFdbaseSigCanonical({
      method: 'post',
      authority: 'relay.fdbase.com',
      pathAndQuery: '/v1/relay/host',
      timestampSec: 1700000000,
      nonce: 'nonce-abc-123',
      bodySha256Hex: await sha256Hex('{"action":"approve"}'),
    });
    const sig = await signFdbaseSig(kp.keyPair.privateKey, canonical);
    expect(sig.byteLength).toBe(64);
    expect(await verifyFdbaseSig(kp.publicKeyRaw, canonical, sig)).toBe(true);
    expect(await verifyFdbaseSig(kp.publicKeyRaw, `${canonical}!`, sig)).toBe(false);

    expect(isFdbaseSigTimestampValid(1700000000, 1700000060)).toBe(true);
    expect(isFdbaseSigTimestampValid(1700000000, 1700000061)).toBe(false);
    expect(isFdbaseSigTimestampValid(1700000000, 1699999939)).toBe(false);

    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const encoded = encodeRelayBinaryFrame({
      frameType: RELAY_FRAME_TYPE.CONTROL,
      linkId: 0x01020304,
      payload,
    });
    expect(encoded.byteLength).toBe(RELAY_FRAME_HEADER_BYTES + payload.byteLength);
    expect(encoded[0]).toBe((RELAY_WIRE_VERSION << 4) | RELAY_FRAME_TYPE.CONTROL);
    const decoded = decodeRelayBinaryFrame(encoded);
    expect(decoded.linkId).toBe(0x01020304);
    expect(decoded.payload).toEqual(payload);

    expect(() => decodeRelayBinaryFrame(new Uint8Array([0x10, 0, 0, 0]))).toThrow();
    expect(() =>
      encodeRelayBinaryFrame({
        frameType: RELAY_FRAME_TYPE.DATA,
        linkId: 1,
        payload: new Uint8Array(RELAY_MAX_FRAME_PAYLOAD_BYTES + 1),
      }),
    ).toThrow();
  });

  it('preempts low-priority attachment chunks with high-priority approval/stop/ping frames', () => {
    const queue = new PrioritySendQueue<{ id: string; kind: string }>(16);

    expect(queue.enqueue({ id: 'chunk-1', kind: 'attachment' }, 'low')).toBe(true);
    expect(queue.enqueue({ id: 'chunk-2', kind: 'attachment' }, 'low')).toBe(true);
    expect(queue.enqueue({ id: 'chunk-3', kind: 'attachment' }, 'low')).toBe(true);

    expect(queue.enqueue({ id: 'approve-1', kind: 'approval' }, 'high')).toBe(true);
    expect(queue.enqueue({ id: 'stop-1', kind: 'stop' }, 'high')).toBe(true);
    expect(queue.enqueue({ id: 'ping-1', kind: 'ping' }, 'high')).toBe(true);

    expect(queue.highSize).toBe(3);
    expect(queue.lowSize).toBe(3);
    expect(queue.drain().map((f) => f.item.id)).toEqual([
      'approve-1',
      'stop-1',
      'ping-1',
      'chunk-1',
      'chunk-2',
      'chunk-3',
    ]);
  });
});

describe('ADR-0009 2-tier WebRouteSelector & FdbTransport abstraction', () => {
  const sampleCandidates: WebRouteCandidate[] = [
    { id: 'lan-1', kind: 'lan', url: 'ws://192.168.1.24:8080/ws', rttMs: 4 },
    { id: 'loop-1', kind: 'loopback', url: 'ws://127.0.0.1:8080/ws', rttMs: 1 },
    { id: 'direct-untrusted', kind: 'direct_wss', url: 'wss://self-signed.local/ws', rttMs: 12, trustedCa: false },
    { id: 'relay-1', kind: 'relay', url: 'wss://relay.fdbase.com/ws', rttMs: 45 },
    { id: 'direct-ca', kind: 'direct_wss', url: 'wss://home.example.com/ws', rttMs: 28, trustedCa: true },
  ];

  it('enforces 2-tier HTTPS Web policy: skips LAN ws:// and prefers CA-trusted Direct WSS > Relay', () => {
    const decision = selectWebRoutes(sampleCandidates, {
      protocol: 'https:',
      hostname: 'app.fdbase.com',
    });
    expect(decision.policy).toBe('https-two-tier');
    expect(decision.selected?.id).toBe('direct-ca');
    expect(decision.eligible.map((c) => c.id)).toEqual(['direct-ca', 'relay-1']);
    expect(decision.skipped.map((s) => `${s.candidate.id}:${s.reason}`)).toEqual([
      'lan-1:mixed-content-lan-blocked',
      'loop-1:mixed-content-lan-blocked',
      'direct-untrusted:untrusted-direct-wss',
    ]);
    expect(formatWebRouteBadge(decision.selected)).toBe('直连 · Direct WSS');

    const relayOnly = selectWebRoutes(
      sampleCandidates.filter((c) => c.id !== 'direct-ca'),
      { protocol: 'https:', hostname: 'app.fdbase.com' },
    );
    expect(relayOnly.selected?.id).toBe('relay-1');
    expect(formatWebRouteBadge(relayOnly.selected)).toBe('E2EE 中继');
  });

  it('allows loopback on http://localhost and http://127.0.0.1 while still blocking LAN ws://', () => {
    const decision = selectWebRoutes(sampleCandidates, {
      protocol: 'http:',
      hostname: '127.0.0.1',
    });
    expect(decision.policy).toBe('loopback-local');
    expect(decision.selected?.id).toBe('loop-1');
    expect(decision.eligible.map((c) => c.id)).toEqual(['loop-1', 'direct-ca', 'relay-1']);
    expect(decision.skipped.some((s) => s.candidate.id === 'lan-1')).toBe(true);
    expect(formatWebRouteBadge(decision.selected)).toBe('直连 · 本机回环');
  });

  it('defaults to SameOriginHttpTransport and routes requests/events cleanly through custom e2ee-wss transport', async () => {
    expect(getActiveTransport()).toBeInstanceOf(SameOriginHttpTransport);
    expect(getActiveTransport().mode).toBe('same-origin');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const res = await apiFetchRaw('/api/v1/healthz', { skipAuth: true });
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const requestMock = vi.fn(async () => new Response('e2ee-ok', { status: 200 }));
    const unsubscribeMock = vi.fn();
    const subscribeMock = vi.fn(() => unsubscribeMock);
    const e2eeTransport: FdbTransport = {
      mode: 'e2ee-wss',
      request: requestMock,
      subscribeEvents: subscribeMock,
    };

    setActiveTransport(e2eeTransport);
    expect(getActiveTransport().mode).toBe('e2ee-wss');

    const e2eeRes = await apiFetchRaw('/api/v1/spaces');
    expect(await e2eeRes.text()).toBe('e2ee-ok');
    expect(requestMock).toHaveBeenCalledWith('/api/v1/spaces', undefined);

    const unsub = subscribeSystemEvents('tok-1', () => {});
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    unsub();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });
});
