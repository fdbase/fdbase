import type { SystemEvent } from './types';

export type FdbTransportMode = 'same-origin' | 'e2ee-wss';

export interface FdbTransportRequestOptions extends RequestInit {
  skipAuth?: boolean;
  skipUnauthorizedHandler?: boolean;
}

export type TransportSseConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  | 'unauthorized';

export interface TransportSubscribeEventsOptions {
  spaceId?: string | null;
  initialRev?: number;
  initialBootId?: string | null;
  dropGraceMs?: number;
  initialGraceMs?: number;
  onRev?: (rev: number) => void;
  onBootId?: (bootId: string) => void;
  onConnectionStateChange?: (state: TransportSseConnectionState) => void;
  onError?: () => void;
}

export interface FdbTransport {
  readonly mode: FdbTransportMode;
  request(path: string, init?: FdbTransportRequestOptions): Promise<Response>;
  subscribeEvents(
    token: string,
    onEvent: (ev: SystemEvent) => void,
    options?: TransportSubscribeEventsOptions | (() => void),
  ): () => void;
}

export interface SameOriginTransportDelegates {
  request: FdbTransport['request'];
  subscribeEvents: FdbTransport['subscribeEvents'];
}

let defaultDelegates: SameOriginTransportDelegates = {
  async request(path, init) {
    const { skipAuth: _a, skipUnauthorizedHandler: _u, ...rest } = init ?? {};
    void _a;
    void _u;
    return fetch(path, rest);
  },
  subscribeEvents: () => () => {},
};

export function registerSameOriginTransportDelegates(delegates: SameOriginTransportDelegates): void {
  defaultDelegates = delegates;
}

export class SameOriginHttpTransport implements FdbTransport {
  readonly mode = 'same-origin' as const;
  constructor(private readonly delegates?: SameOriginTransportDelegates) {}

  request(path: string, init?: FdbTransportRequestOptions): Promise<Response> {
    return (this.delegates ?? defaultDelegates).request(path, init);
  }

  subscribeEvents(
    token: string,
    onEvent: (ev: SystemEvent) => void,
    options?: TransportSubscribeEventsOptions | (() => void),
  ): () => void {
    return (this.delegates ?? defaultDelegates).subscribeEvents(token, onEvent, options);
  }
}

const defaultSameOriginTransport = new SameOriginHttpTransport();
let activeTransport: FdbTransport = defaultSameOriginTransport;

export const getActiveTransport = (): FdbTransport => activeTransport;
export const setActiveTransport = (transport: FdbTransport): void => { activeTransport = transport; };
export const resetActiveTransport = (): void => { activeTransport = defaultSameOriginTransport; };
