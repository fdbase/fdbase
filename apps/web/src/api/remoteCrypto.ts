/**
 * Pure WebCrypto E2EE primitives for ADR-0009 (ZERO Wasm).
 * Aligned byte-for-byte with `docs/contracts/fixtures/remote-channel-vectors.json`.
 */
export {
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
  PrioritySendQueue,
  type PriorityQueuedFrame,
  RELAY_FRAME_HEADER_BYTES,
  RELAY_FRAME_TYPE,
  RELAY_MAX_FRAME_PAYLOAD_BYTES,
  RELAY_WIRE_VERSION,
  type RelayBinaryFrame,
  type RelayFrameType,
  type SendPriority,
} from './relayWire';

export const E2EE_PROTOCOL_ID = 'fdbase-e2ee-v1';
export const E2EE_DEFAULT_SUITE_ID = 'Noise_IK_25519_AESGCM_SHA256';
export const FDBASE_SIG_MAX_SKEW_SEC = 60;

export interface ExportedKeyPair {
  keyPair: CryptoKeyPair;
  publicKeyRaw: Uint8Array;
}

export interface FdbaseSigInput {
  method: string;
  authority: string;
  pathAndQuery: string;
  timestampSec: number;
  nonce: string;
  bodySha256Hex: string;
}

const textEncoder = new TextEncoder();

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Native WebCrypto subtle API is unavailable');
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) throw new Error('Invalid hex string');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
  return bytesToHex(new Uint8Array(await getSubtle().digest('SHA-256', toArrayBuffer(bytes))));
}

export function buildE2eePrologue(suiteId = E2EE_DEFAULT_SUITE_ID, routeMode = 'relay'): Uint8Array {
  return textEncoder.encode(`${E2EE_PROTOCOL_ID}${suiteId}${routeMode}`);
}

/** 12B Noise AES-GCM nonce: `[0;4] || be64(counter)`. */
export function encodeNoiseNonce(counter: bigint): Uint8Array {
  if (counter < 0n || counter > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError('Noise nonce counter must fit in uint64');
  }
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, counter, false);
  return nonce;
}

export async function generateEd25519KeyPair(): Promise<ExportedKeyPair> {
  const subtle = getSubtle();
  const keyPair = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  return { keyPair, publicKeyRaw: new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey)) };
}

export async function generateX25519KeyPair(): Promise<ExportedKeyPair> {
  const subtle = getSubtle();
  const keyPair = (await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  return { keyPair, publicKeyRaw: new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey)) };
}

export async function deriveX25519SharedSecret(localPrivateKey: CryptoKey, peerPublicKeyRaw: Uint8Array): Promise<Uint8Array> {
  if (peerPublicKeyRaw.byteLength !== 32) throw new RangeError('X25519 public key must be 32 bytes');
  const subtle = getSubtle();
  const peerKey = await subtle.importKey('raw', toArrayBuffer(peerPublicKeyRaw), { name: 'X25519' }, true, []);
  return new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: peerKey }, localPrivateKey, 256));
}

export async function deriveAes256GcmKey(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(salt), info: toArrayBuffer(info) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function importAes256GcmKey(rawKey32: Uint8Array, extractable = false): Promise<CryptoKey> {
  if (rawKey32.byteLength !== 32) throw new RangeError('AES-256-GCM key must be 32 bytes');
  return getSubtle().importKey('raw', toArrayBuffer(rawKey32), { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
}

export async function encryptAes256Gcm(key: CryptoKey, plaintext: Uint8Array, nonce12: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  if (nonce12.byteLength !== 12) throw new RangeError('AES-256-GCM nonce must be 12 bytes');
  const params: AesGcmParams = { name: 'AES-GCM', iv: toArrayBuffer(nonce12), tagLength: 128 };
  if (aad && aad.byteLength > 0) params.additionalData = toArrayBuffer(aad);
  return new Uint8Array(await getSubtle().encrypt(params, key, toArrayBuffer(plaintext)));
}

export async function decryptAes256Gcm(key: CryptoKey, ciphertext: Uint8Array, nonce12: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  if (nonce12.byteLength !== 12) throw new RangeError('AES-256-GCM nonce must be 12 bytes');
  if (ciphertext.byteLength < 16) throw new RangeError('AES-256-GCM ciphertext too short');
  const params: AesGcmParams = { name: 'AES-GCM', iv: toArrayBuffer(nonce12), tagLength: 128 };
  if (aad && aad.byteLength > 0) params.additionalData = toArrayBuffer(aad);
  return new Uint8Array(await getSubtle().decrypt(params, key, toArrayBuffer(ciphertext)));
}

export function buildFdbaseSigCanonical(input: FdbaseSigInput): string {
  return [
    'fdbase-sig-v1',
    input.method.trim().toUpperCase(),
    input.authority.trim().toLowerCase(),
    input.pathAndQuery.trim(),
    String(Math.trunc(input.timestampSec)),
    input.nonce.trim(),
    input.bodySha256Hex.trim().toLowerCase(),
  ].join('\n');
}

export function formatFdbaseSigHeader(params: {
  publicKeyRaw: Uint8Array;
  timestampSec: number;
  nonce: string;
  signature: Uint8Array;
}): string {
  return `v=1,pk=${bytesToBase64Url(params.publicKeyRaw)},ts=${Math.trunc(params.timestampSec)},nonce=${params.nonce},sig=${bytesToBase64Url(params.signature)}`;
}

export function isFdbaseSigTimestampValid(timestampSec: number, nowSec = Math.floor(Date.now() / 1000), maxSkewSec = FDBASE_SIG_MAX_SKEW_SEC): boolean {
  return Number.isFinite(timestampSec) && Number.isFinite(nowSec) && Math.abs(Math.trunc(nowSec) - Math.trunc(timestampSec)) <= maxSkewSec;
}

export async function signFdbaseSig(privateKey: CryptoKey, canonical: string): Promise<Uint8Array> {
  return new Uint8Array(await getSubtle().sign({ name: 'Ed25519' }, privateKey, toArrayBuffer(textEncoder.encode(canonical))));
}

export async function verifyFdbaseSig(publicKeyRaw: Uint8Array, canonical: string, signature: Uint8Array): Promise<boolean> {
  if (publicKeyRaw.byteLength !== 32 || signature.byteLength !== 64) return false;
  const subtle = getSubtle();
  const pubKey = await subtle.importKey('raw', toArrayBuffer(publicKeyRaw), { name: 'Ed25519' }, true, ['verify']);
  return subtle.verify({ name: 'Ed25519' }, pubKey, toArrayBuffer(signature), toArrayBuffer(textEncoder.encode(canonical)));
}
