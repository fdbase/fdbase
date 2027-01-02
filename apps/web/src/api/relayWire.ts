/** ADR-0009 Relay Wire v1 binary frame codec (`[1B ver/type][4B link_id BE][raw]`) & PrioritySendQueue. */

export const RELAY_WIRE_VERSION = 1;
export const RELAY_FRAME_HEADER_BYTES = 5;
export const RELAY_MAX_FRAME_PAYLOAD_BYTES = 256 * 1024;

export const RELAY_FRAME_TYPE = { DATA: 0x00, HANDSHAKE: 0x01, CONTROL: 0x02 } as const;
export type RelayFrameType = (typeof RELAY_FRAME_TYPE)[keyof typeof RELAY_FRAME_TYPE];

export interface RelayBinaryFrame {
  version: number;
  frameType: RelayFrameType;
  linkId: number;
  payload: Uint8Array;
}

export type SendPriority = 'high' | 'low';
export interface PriorityQueuedFrame<T> {
  item: T;
  priority: SendPriority;
  enqueuedAt: number;
}

const VALID_RELAY_TYPES = new Set<number>(Object.values(RELAY_FRAME_TYPE));

export function encodeRelayBinaryFrame(frame: {
  version?: number;
  frameType: RelayFrameType;
  linkId: number;
  payload: Uint8Array;
}): Uint8Array {
  const version = frame.version ?? RELAY_WIRE_VERSION;
  if (version < 0 || version > 0x0f) throw new RangeError('Relay wire version must be 0..15');
  if (!Number.isInteger(frame.linkId) || frame.linkId < 0 || frame.linkId > 0xffff_ffff) {
    throw new RangeError('Relay link_id must be an unsigned 32-bit integer');
  }
  if (frame.payload.byteLength > RELAY_MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(`Relay payload exceeds max ${RELAY_MAX_FRAME_PAYLOAD_BYTES} bytes`);
  }
  const out = new Uint8Array(RELAY_FRAME_HEADER_BYTES + frame.payload.byteLength);
  out[0] = ((version & 0x0f) << 4) | (frame.frameType & 0x0f);
  new DataView(out.buffer).setUint32(1, frame.linkId >>> 0, false);
  out.set(frame.payload, RELAY_FRAME_HEADER_BYTES);
  return out;
}

export function decodeRelayBinaryFrame(bytes: Uint8Array): RelayBinaryFrame {
  if (bytes.byteLength < RELAY_FRAME_HEADER_BYTES) {
    throw new RangeError('Relay binary frame shorter than 5-byte header');
  }
  if (bytes.byteLength - RELAY_FRAME_HEADER_BYTES > RELAY_MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError('Relay binary frame payload exceeds 256 KiB limit');
  }
  const version = (bytes[0] >> 4) & 0x0f;
  const rawType = bytes[0] & 0x0f;
  if (version !== RELAY_WIRE_VERSION) throw new RangeError(`Unsupported relay wire version: ${version}`);
  if (!VALID_RELAY_TYPES.has(rawType)) throw new RangeError(`Unknown relay binary frame type: 0x${rawType.toString(16)}`);
  const linkId = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1, false);
  return { version, frameType: rawType as RelayFrameType, linkId, payload: bytes.slice(RELAY_FRAME_HEADER_BYTES) };
}

export class PrioritySendQueue<T> {
  private readonly high: PriorityQueuedFrame<T>[] = [];
  private readonly low: PriorityQueuedFrame<T>[] = [];
  private readonly maxPerTier: number;

  constructor(maxPerTier = 64) {
    if (!Number.isInteger(maxPerTier) || maxPerTier <= 0) throw new RangeError('maxPerTier must be positive');
    this.maxPerTier = maxPerTier;
  }

  enqueue(item: T, priority: SendPriority, nowMs = Date.now()): boolean {
    const bucket = priority === 'high' ? this.high : this.low;
    if (bucket.length >= this.maxPerTier) return false;
    bucket.push({ item, priority, enqueuedAt: nowMs });
    return true;
  }

  dequeue(): PriorityQueuedFrame<T> | undefined {
    return this.high.length > 0 ? this.high.shift() : this.low.shift();
  }

  drain(maxCount = Number.POSITIVE_INFINITY): PriorityQueuedFrame<T>[] {
    const out: PriorityQueuedFrame<T>[] = [];
    while (out.length < maxCount) {
      const next = this.dequeue();
      if (!next) break;
      out.push(next);
    }
    return out;
  }

  get highSize(): number { return this.high.length; }
  get lowSize(): number { return this.low.length; }
  get size(): number { return this.high.length + this.low.length; }
  clear(): void { this.high.length = 0; this.low.length = 0; }
}
