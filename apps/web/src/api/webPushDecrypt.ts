/**
 * Pure WebCrypto Web Push Dual-Layer Zero-Knowledge Inner Decryption (ADR-0009 §3.3).
 * Runs in browser main thread or Service Worker (`crypto.subtle`), ZERO Wasm.
 * Unwraps ephemeral X25519 + HKDF-SHA256 + AES-256-GCM + AAD with `push_id` replay dedupe.
 */
import {
  base64UrlToBytes, bytesToBase64Url, decryptAes256Gcm, deriveX25519SharedSecret,
  encryptAes256Gcm, generateX25519KeyPair, importAes256GcmKey,
} from './remoteCrypto';

export const WEB_PUSH_VERSION = 1;
export const WEB_PUSH_HKDF_INFO = 'fdbase:webpush:v1:key';
export const WEB_PUSH_MAX_CIPHERTEXT_BYTES = 4096;
export const WEB_PUSH_DEFAULT_REPLAY_CAPACITY = 256;

export interface WebPushSealedEnvelope {
  version: number;
  push_id: string;
  host_id: string;
  device_id: string;
  created_at: number;
  ttl_sec: number;
  ephemeral_x25519_pub: string;
  ciphertext: string;
}

export interface WebPushNotificationPayload {
  title: string;
  body: string;
  kind?: 'approval' | 'message' | 'system';
  conversation_id?: string;
  approval_id?: string;
  space_id?: string;
}

export interface WebPushKeyMaterial { privateKey: CryptoKey; publicKeyRaw: Uint8Array; }
export interface WebPushKeyProvider { getPushKey(hostId: string): Promise<WebPushKeyMaterial | null>; }

export class WebPushKeyLockedError extends Error {
  readonly code = 'key_locked' as const;
  constructor(message = 'Web Push decryption key is locked or unavailable') { super(message); this.name = 'WebPushKeyLockedError'; }
}

export class WebPushDecryptError extends Error {
  readonly code: 'invalid_envelope' | 'payload_too_large' | 'expired' | 'replayed_push_id' | 'decryption_failed';
  constructor(code: WebPushDecryptError['code'], message: string) { super(message); this.name = 'WebPushDecryptError'; this.code = code; }
}

export interface WebPushDecryptResult {
  pushId: string;
  title: string;
  body: string;
  payload: WebPushNotificationPayload | null;
  decryptedLocally: boolean;
  usedFallback: boolean;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Native WebCrypto subtle API is unavailable');
  return s;
};
const toBuf = (b: Uint8Array): ArrayBuffer => { const c = new Uint8Array(b.byteLength); c.set(b); return c.buffer; };

export function buildWebPushAad(e: Pick<WebPushSealedEnvelope, 'host_id' | 'device_id' | 'push_id' | 'created_at' | 'ttl_sec'>): Uint8Array {
  return enc.encode(`fdbase:webpush:v1|${e.host_id}|${e.device_id}|${e.push_id}|${Math.trunc(e.created_at)}|${Math.trunc(e.ttl_sec)}`);
}

async function deriveKeyAndNonce(ss: Uint8Array, ephPub: Uint8Array, devPub: Uint8Array): Promise<{ key: CryptoKey; nonce: Uint8Array }> {
  const salt = new Uint8Array(ephPub.byteLength + devPub.byteLength);
  salt.set(ephPub, 0); salt.set(devPub, ephPub.byteLength);
  const baseKey = await subtle().importKey('raw', toBuf(ss), 'HKDF', false, ['deriveBits']);
  const bits = new Uint8Array(await subtle().deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: toBuf(salt), info: toBuf(enc.encode(WEB_PUSH_HKDF_INFO)) },
    baseKey, 44 * 8,
  ));
  return { key: await importAes256GcmKey(bits.slice(0, 32), false), nonce: bits.slice(32, 44) };
}

/** Fixed-capacity `push_id` replay dedupe ring buffer (default 256 entries). */
export class PushReplayCache {
  private readonly cap: number;
  private readonly ring: string[] = [];
  private readonly seen = new Set<string>();
  private idx = 0;
  constructor(capacity = WEB_PUSH_DEFAULT_REPLAY_CAPACITY) { this.cap = Math.max(1, Math.trunc(capacity)); }
  checkAndRecord(pushId: string): boolean {
    if (this.seen.has(pushId)) return true;
    if (this.ring.length < this.cap) this.ring.push(pushId);
    else { this.seen.delete(this.ring[this.idx]); this.ring[this.idx] = pushId; this.idx = (this.idx + 1) % this.cap; }
    this.seen.add(pushId);
    return false;
  }
  has(pushId: string): boolean { return this.seen.has(pushId); }
  get size(): number { return this.seen.size; }
}

const isValidPushId = (id: string): boolean => id.length > 0 && id.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(id);

function lockedFallback(pushId: string, locale: 'zh' | 'en'): WebPushDecryptResult {
  return {
    pushId,
    title: locale === 'en' ? 'New FDBase Notification' : 'FDBase 新消息',
    body: locale === 'en' ? 'You have an encrypted notification. Open FDBase to view details.' : '您有一条新的加密通知，打开应用解锁后查看详情。',
    payload: null, decryptedLocally: false, usedFallback: true,
  };
}

export async function sealWebPushPayload(params: {
  payload: WebPushNotificationPayload; hostId: string; deviceId: string; pushId: string;
  devicePushPublicKeyRaw: Uint8Array; createdAtSec?: number; ttlSec?: number;
}): Promise<WebPushSealedEnvelope> {
  if (!isValidPushId(params.pushId)) throw new WebPushDecryptError('invalid_envelope', 'Invalid push_id');
  const createdAt = Math.trunc(params.createdAtSec ?? Math.floor(Date.now() / 1000));
  const ttlSec = Math.trunc(params.ttlSec ?? 3600);
  const eph = await generateX25519KeyPair();
  const ss = await deriveX25519SharedSecret(eph.keyPair.privateKey, params.devicePushPublicKeyRaw);
  const { key, nonce } = await deriveKeyAndNonce(ss, eph.publicKeyRaw, params.devicePushPublicKeyRaw);
  const aad = buildWebPushAad({ host_id: params.hostId, device_id: params.deviceId, push_id: params.pushId, created_at: createdAt, ttl_sec: ttlSec });
  const ct = await encryptAes256Gcm(key, enc.encode(JSON.stringify(params.payload)), nonce, aad);
  if (ct.byteLength > WEB_PUSH_MAX_CIPHERTEXT_BYTES) throw new WebPushDecryptError('payload_too_large', 'Sealed Web Push ciphertext exceeds limit');
  return {
    version: WEB_PUSH_VERSION, push_id: params.pushId, host_id: params.hostId, device_id: params.deviceId,
    created_at: createdAt, ttl_sec: ttlSec, ephemeral_x25519_pub: bytesToBase64Url(eph.publicKeyRaw), ciphertext: bytesToBase64Url(ct),
  };
}

export async function decryptWebPushEnvelope(
  envelope: WebPushSealedEnvelope, keyProvider: WebPushKeyProvider, replayCache: PushReplayCache,
  options?: { nowSec?: number; locale?: 'zh' | 'en' },
): Promise<WebPushDecryptResult> {
  const locale = options?.locale ?? 'zh';
  const nowSec = Math.trunc(options?.nowSec ?? Math.floor(Date.now() / 1000));
  if (envelope.version !== WEB_PUSH_VERSION || !isValidPushId(envelope.push_id) || !envelope.host_id.trim() || !envelope.device_id.trim() || envelope.ttl_sec <= 0) {
    throw new WebPushDecryptError('invalid_envelope', 'Malformed sealed Web Push envelope');
  }
  if (nowSec > envelope.created_at + envelope.ttl_sec) throw new WebPushDecryptError('expired', 'Sealed Web Push notification expired');
  const ct = base64UrlToBytes(envelope.ciphertext);
  if (ct.byteLength < 17) throw new WebPushDecryptError('invalid_envelope', 'Sealed Web Push ciphertext too short');
  if (ct.byteLength > WEB_PUSH_MAX_CIPHERTEXT_BYTES) throw new WebPushDecryptError('payload_too_large', 'Sealed Web Push ciphertext exceeds 4 KiB');
  if (replayCache.checkAndRecord(envelope.push_id)) throw new WebPushDecryptError('replayed_push_id', `Duplicate push_id rejected: ${envelope.push_id}`);

  let km: WebPushKeyMaterial | null;
  try { km = await keyProvider.getPushKey(envelope.host_id); }
  catch (err) { if (err instanceof WebPushKeyLockedError) return lockedFallback(envelope.push_id, locale); throw err; }
  if (!km) return lockedFallback(envelope.push_id, locale);

  try {
    const ephPub = base64UrlToBytes(envelope.ephemeral_x25519_pub);
    const ss = await deriveX25519SharedSecret(km.privateKey, ephPub);
    const { key, nonce } = await deriveKeyAndNonce(ss, ephPub, km.publicKeyRaw);
    const parsed = JSON.parse(dec.decode(await decryptAes256Gcm(key, ct, nonce, buildWebPushAad(envelope)))) as WebPushNotificationPayload;
    if (typeof parsed.title !== 'string' || typeof parsed.body !== 'string') throw new Error('Invalid payload');
    return { pushId: envelope.push_id, title: parsed.title, body: parsed.body, payload: parsed, decryptedLocally: true, usedFallback: false };
  } catch { throw new WebPushDecryptError('decryption_failed', 'Failed to decrypt sealed Web Push payload'); }
}
