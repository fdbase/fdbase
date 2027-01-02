/**
 * Pure WebCrypto `Noise_IK_25519_AESGCM_SHA256` state machine & version floor check (ZERO Wasm).
 * Byte-for-byte aligned with `server/crates/fdbase-connect-proto/src/noise.rs` and golden vectors.
 */
import {
  buildE2eePrologue,
  decryptAes256Gcm,
  deriveX25519SharedSecret,
  encodeNoiseNonce,
  encryptAes256Gcm,
  type ExportedKeyPair,
  generateX25519KeyPair,
  hexToBytes,
  importAes256GcmKey,
} from './remoteCrypto';

export const NOISE_IK_PROTOCOL_NAME = 'Noise_IK_25519_AESGCM_SHA256';
export const E2EE_PROTOCOL_VERSION = 1;
export const E2EE_MIN_CLIENT_VERSION = '1.0.0';
export const E2EE_MIN_HOST_VERSION = '1.0.0';

export type NoiseRouteMode = 'direct_lan' | 'direct_tailscale' | 'direct_wss' | 'relay';
export type UpgradePeerRole = 'client' | 'host' | 'relay';

export interface UpgradeRequiredDetails {
  peerRole: UpgradePeerRole;
  currentProtocolVersion: number;
  minProtocolVersion: number;
  currentVersion: string;
  minVersion: string;
}

export class UpgradeRequiredError extends Error {
  readonly code = 'upgrade_required' as const;
  readonly details: UpgradeRequiredDetails;

  constructor(details: UpgradeRequiredDetails, customMessage?: string) {
    const role = details.peerRole === 'client' ? '当前 Web 客户端' : details.peerRole === 'host' ? '远端主机 (fdbased)' : '中继节点 (fdbase-relay)';
    super(customMessage?.trim() || `${role}版本过旧（当前 v${details.currentProtocolVersion}/${details.currentVersion}，最低要求 v${details.minProtocolVersion}/${details.minVersion}），请升级后重试。`);
    this.name = 'UpgradeRequiredError';
    this.details = details;
  }
}

const enc = new TextEncoder();
const X25519_PKCS8_PREFIX = hexToBytes('302e020100300506032b656e04220420');
const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Native WebCrypto subtle API is unavailable');
  return s;
};
const toBuf = (b: Uint8Array): ArrayBuffer => { const c = new Uint8Array(b.byteLength); c.set(b); return c.buffer; };
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
};
const isAllZero = (b: Uint8Array): boolean => b.reduce((a, v) => a | v, 0) === 0;

export function parseSemver(v: string): [number, number, number] | null {
  const parts = (v.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? '').split('.');
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  return nums.some((n) => !Number.isInteger(n) || n < 0) ? null : [nums[0], nums[1], nums[2]];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

export function checkVersionFloor(details: UpgradeRequiredDetails): void {
  if (details.currentProtocolVersion < details.minProtocolVersion || compareSemver(details.currentVersion, details.minVersion) < 0) {
    throw new UpgradeRequiredError(details);
  }
}

export async function importX25519PrivateKey(rawSecret32: Uint8Array): Promise<CryptoKey> {
  if (rawSecret32.byteLength !== 32) throw new RangeError('X25519 private key must be 32 bytes');
  return subtle().importKey('pkcs8', toBuf(concat(X25519_PKCS8_PREFIX, rawSecret32)), { name: 'X25519' }, false, ['deriveBits']);
}

const sha256Bytes = async (d: Uint8Array): Promise<Uint8Array> => new Uint8Array(await subtle().digest('SHA-256', toBuf(d)));

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle().importKey('raw', toBuf(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', k, toBuf(data)));
}

async function noiseHkdf2(ck: Uint8Array, ikm: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  const tk = await hmacSha256(ck, ikm);
  const o1 = await hmacSha256(tk, new Uint8Array([0x01]));
  return [o1, await hmacSha256(tk, concat(o1, new Uint8Array([0x02])))];
}

export class NoiseCipherState {
  private nonce = 0n;
  constructor(private readonly key: CryptoKey | null = null) {}
  get hasKey(): boolean { return this.key !== null; }
  async encrypt(ad: Uint8Array, pt: Uint8Array): Promise<Uint8Array> {
    if (!this.key) return pt.slice();
    return encryptAes256Gcm(this.key, pt, encodeNoiseNonce(this.nonce++), ad);
  }
  async decrypt(ad: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
    if (!this.key) return ct.slice();
    return decryptAes256Gcm(this.key, ct, encodeNoiseNonce(this.nonce++), ad);
  }
}

export class NoiseTransportState {
  readonly tx: NoiseCipherState;
  readonly rx: NoiseCipherState;
  readonly handshakeHash: Uint8Array;
  readonly remoteStaticPublicKey: Uint8Array;
  constructor(p: { tx: NoiseCipherState; rx: NoiseCipherState; handshakeHash: Uint8Array; remoteStaticPublicKey: Uint8Array }) {
    this.tx = p.tx; this.rx = p.rx; this.handshakeHash = p.handshakeHash; this.remoteStaticPublicKey = p.remoteStaticPublicKey;
  }
  encrypt(pt: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> { return this.tx.encrypt(ad, pt); }
  decrypt(ct: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> { return this.rx.decrypt(ad, ct); }
}

export interface NoiseIkInitOptions {
  initiator: boolean;
  routeMode: NoiseRouteMode;
  localStatic: ExportedKeyPair;
  remoteStaticPublicKey?: Uint8Array;
  localEphemeral?: ExportedKeyPair;
}

/** Deterministic `Noise_IK_25519_AESGCM_SHA256` handshake (Rev 34). */
export class NoiseIkHandshake {
  private readonly initiator: boolean;
  private readonly localStatic: ExportedKeyPair;
  private localEphemeral: ExportedKeyPair | null;
  private remoteStatic: Uint8Array | null;
  private remoteEphemeral: Uint8Array | null = null;
  private ck: Uint8Array;
  private h: Uint8Array;
  private cipher = new NoiseCipherState(null);
  private step = 0;

  private constructor(o: NoiseIkInitOptions, ck: Uint8Array, h: Uint8Array) {
    this.initiator = o.initiator;
    this.localStatic = o.localStatic;
    this.localEphemeral = o.localEphemeral ?? null;
    this.remoteStatic = o.remoteStaticPublicKey ? o.remoteStaticPublicKey.slice() : null;
    this.ck = ck; this.h = h;
  }

  static async create(o: NoiseIkInitOptions): Promise<NoiseIkHandshake> {
    if (o.initiator && (!o.remoteStaticPublicKey || o.remoteStaticPublicKey.byteLength !== 32)) {
      throw new RangeError('Noise_IK initiator requires a 32-byte remote static X25519 public key');
    }
    const nameBytes = enc.encode(NOISE_IK_PROTOCOL_NAME);
    const init = new Uint8Array(32);
    init.set(nameBytes.byteLength <= 32 ? nameBytes : await sha256Bytes(nameBytes));
    const st = new NoiseIkHandshake(o, init.slice(), init.slice());
    await st.mixHash(buildE2eePrologue(NOISE_IK_PROTOCOL_NAME, o.routeMode));
    await st.mixHash(o.initiator ? o.remoteStaticPublicKey! : o.localStatic.publicKeyRaw);
    return st;
  }

  private async mixHash(d: Uint8Array): Promise<void> { this.h = await sha256Bytes(concat(this.h, d)); }
  private async mixKey(ikm: Uint8Array): Promise<void> {
    const [nextCk, rawKey] = await noiseHkdf2(this.ck, ikm);
    this.ck = nextCk;
    this.cipher = new NoiseCipherState(await importAes256GcmKey(rawKey, false));
  }
  private async encHash(pt: Uint8Array): Promise<Uint8Array> { const ct = await this.cipher.encrypt(this.h, pt); await this.mixHash(ct); return ct; }
  private async decHash(ct: Uint8Array): Promise<Uint8Array> { const pt = await this.cipher.decrypt(this.h, ct); await this.mixHash(ct); return pt; }
  private async dh(sk: CryptoKey, pk: Uint8Array): Promise<Uint8Array> {
    const ss = await deriveX25519SharedSecret(sk, pk);
    if (isAllZero(ss)) throw new Error('Low-order X25519 shared secret rejected');
    return ss;
  }

  async writeMessage(payload: Uint8Array): Promise<Uint8Array> {
    if (this.step >= 2 || (this.step === 0) !== this.initiator) throw new Error('Noise_IK writeMessage out of turn');
    if (!this.localEphemeral) this.localEphemeral = await generateX25519KeyPair();
    const ePub = this.localEphemeral.publicKeyRaw;
    await this.mixHash(ePub);
    if (this.step === 0) {
      const rs = this.remoteStatic!;
      await this.mixKey(await this.dh(this.localEphemeral.keyPair.privateKey, rs));
      const encS = await this.encHash(this.localStatic.publicKeyRaw);
      await this.mixKey(await this.dh(this.localStatic.keyPair.privateKey, rs));
      const encP = await this.encHash(payload);
      this.step = 1;
      return concat(ePub, encS, encP);
    }
    await this.mixKey(await this.dh(this.localEphemeral.keyPair.privateKey, this.remoteEphemeral!));
    await this.mixKey(await this.dh(this.localEphemeral.keyPair.privateKey, this.remoteStatic!));
    const encP = await this.encHash(payload);
    this.step = 2;
    return concat(ePub, encP);
  }

  async readMessage(wire: Uint8Array): Promise<Uint8Array> {
    if (this.step >= 2 || (this.step === 1) !== this.initiator) throw new Error('Noise_IK readMessage out of turn');
    if (wire.byteLength < 32) throw new Error('Noise_IK message shorter than ephemeral key');
    const re = wire.slice(0, 32);
    this.remoteEphemeral = re;
    await this.mixHash(re);
    let rest = wire.slice(32);
    if (this.step === 0) {
      await this.mixKey(await this.dh(this.localStatic.keyPair.privateKey, re));
      const sl = this.cipher.hasKey ? 48 : 32;
      if (rest.byteLength < sl) throw new Error('Noise_IK msg1 missing encrypted static key');
      const rs = await this.decHash(rest.slice(0, sl));
      if (rs.byteLength !== 32) throw new Error('Invalid remote static public key length');
      this.remoteStatic = rs;
      rest = rest.slice(sl);
      await this.mixKey(await this.dh(this.localStatic.keyPair.privateKey, rs));
      const pt = await this.decHash(rest);
      this.step = 1;
      return pt;
    }
    await this.mixKey(await this.dh(this.localEphemeral!.keyPair.privateKey, re));
    await this.mixKey(await this.dh(this.localStatic.keyPair.privateKey, re));
    const pt = await this.decHash(rest);
    this.step = 2;
    return pt;
  }

  async intoTransport(): Promise<NoiseTransportState> {
    if (this.step < 2 || !this.remoteStatic) throw new Error('Noise_IK handshake is incomplete');
    const [k1, k2] = await noiseHkdf2(this.ck, new Uint8Array(0));
    const [txRaw, rxRaw] = this.initiator ? [k1, k2] : [k2, k1];
    const [txKey, rxKey] = await Promise.all([importAes256GcmKey(txRaw, false), importAes256GcmKey(rxRaw, false)]);
    return new NoiseTransportState({
      tx: new NoiseCipherState(txKey), rx: new NoiseCipherState(rxKey),
      handshakeHash: this.h.slice(), remoteStaticPublicKey: this.remoteStatic.slice(),
    });
  }
}
