export const IFRAME_SANDBOX_ATTR = "allow-scripts allow-forms";
export const IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR =
  "allow-scripts allow-same-origin allow-forms allow-downloads allow-modals";
export const IFRAME_RPC_CHANNEL = "fdbase.shell.rpc";
export const IFRAME_RPC_INIT_TYPE = "fdbase:rpc-init";

function hasControlOrSpaceChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}
const ENCODED_TRAVERSAL_RE = /%(?:2e|5c|00)/i;
const FDB_URI_ENCODED_FORBIDDEN_RE = /%(?:2e|2f|5c|00|0a|0d)/i;
const FDB_URI_DISALLOWED_CHAR_RE = /[\\<>"';`?]/;
const FDB_SPACE_SEG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FDB_BUILTIN_PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const FDB_EXT_PROVIDER_RE = /^ext:(?:[a-z][a-z0-9-]{0,46}[a-z0-9]|[a-z])$/;
const FDB_KIND_SEG_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_FDB_URI_LENGTH = 2048;

function hasDotPathSegment(rawPath: string): boolean {
  for (const seg of rawPath.split("/")) {
    if (seg === "." || seg === "..") return true;
  }
  return false;
}

function extractRawUrlPath(raw: string): string {
  const schemeIdx = raw.indexOf("://");
  if (schemeIdx < 0) return "";
  let rest = raw.slice(schemeIdx + 3);
  const qIdx = rest.search(/[?#]/);
  if (qIdx >= 0) rest = rest.slice(0, qIdx);
  const slashIdx = rest.indexOf("/");
  return slashIdx < 0 ? "" : rest.slice(slashIdx);
}

/**
 * Strict `fdb://` URI validator with 100% parity against Go `extsdk.ParseURI`:
 * rejects path traversal (`.` / `..`, colon-delimited `a:b:..`), percent-encoded
 * `%2e`/`%2f`/`%5c`/`%00`/`%0a`/`%0d`, backslashes, control/space/C1 chars,
 * disallowed injection chars, empty segments, and malformed anchors.
 */
export function isSafeFdbNavigateUri(raw?: string | null): boolean {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > MAX_FDB_URI_LENGTH) return false;
  if (hasControlOrSpaceChar(raw)) return false;
  if (FDB_URI_DISALLOWED_CHAR_RE.test(raw)) return false;
  if (FDB_URI_ENCODED_FORBIDDEN_RE.test(raw)) return false;
  if (!raw.startsWith("fdb://")) return false;

  let rest = raw.slice("fdb://".length);
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    const anchor = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
    if (!anchor || anchor.includes("#")) return false;
  }

  const parts = rest.split("/");
  if (parts.length < 4) return false;
  const [space, provider, kind] = parts;
  const resourceIdParts = parts.slice(3);

  if (!FDB_SPACE_SEG_RE.test(space)) return false;
  if (provider.includes("--")) return false;
  if (!FDB_BUILTIN_PROVIDER_RE.test(provider) && !FDB_EXT_PROVIDER_RE.test(provider)) return false;
  if (!FDB_KIND_SEG_RE.test(kind)) return false;

  const resourceId = resourceIdParts.join("/");
  if (!resourceId || resourceId.startsWith("/") || resourceId.endsWith("/")) return false;
  for (const seg of resourceIdParts) {
    if (!seg || seg === "." || seg === "..") return false;
    if (seg.includes(":")) {
      for (const sub of seg.split(":")) {
        if (sub === "." || sub === "..") return false;
      }
    }
  }
  return true;
}

/**
 * Validates L2/L3 plugin iframe entry URLs against a strict allowlist:
 * - Same-origin relative paths under `/apps/...` or `/api/v1/ext/...`
 * - Explicitly allowlisted `https://` origins (empty by default)
 * Strictly rejects `javascript:`, `data:`, `blob:`, `vbscript:`, `http://`, `//`, and path traversal.
 */
export function validateIframeEntryUrl(
  raw?: string | null,
  allowedOrigins: ReadonlyArray<string> = [],
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || hasControlOrSpaceChar(trimmed) || trimmed.includes("\\")) {
    return null;
  }
  if (ENCODED_TRAVERSAL_RE.test(trimmed)) return null;

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return null;
    try {
      const parsed = new URL(trimmed, "https://fdbase.invalid");
      if (parsed.origin !== "https://fdbase.invalid") return null;
      const pathname = parsed.pathname;
      if (!pathname.startsWith("/apps/") && !pathname.startsWith("/api/v1/ext/")) return null;
      const rawPath = trimmed.split(/[?#]/, 1)[0] ?? "";
      if (hasDotPathSegment(rawPath)) return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    if (hasDotPathSegment(parsed.pathname) || hasDotPathSegment(extractRawUrlPath(trimmed))) {
      return null;
    }
    for (const rawAllowed of allowedOrigins) {
      try {
        const ao = new URL(rawAllowed.trim());
        if (
          ao.protocol === "https:" &&
          !ao.username &&
          !ao.password &&
          ao.origin === parsed.origin
        ) {
          return trimmed;
        }
      } catch {
        // Skip invalid allowlist entries
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveIframeExpectedOrigin(
  validatedEntryUrl: string,
  currentOrigin?: string,
): string | null {
  if (validatedEntryUrl.startsWith("/")) {
    if (!currentOrigin || currentOrigin === "null") return null;
    try {
      return new URL(currentOrigin).origin;
    } catch {
      return null;
    }
  }
  try {
    return new URL(validatedEntryUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Validates a same-origin relative `session_endpoint` declared in `space.previewTab` slot meta.
 * Mirrors Go `extsdk.ValidateUISlotSessionEndpoint`: must start with "/", reject "//",
 * control/whitespace chars, backslashes, encoded traversal, and dot path segments.
 */
export function validateSessionEndpoint(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || !trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return null;
  }
  if (hasControlOrSpaceChar(trimmed) || trimmed.includes("\\")) return null;
  if (ENCODED_TRAVERSAL_RE.test(trimmed)) return null;
  const pathPart = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (hasDotPathSegment(pathPart)) return null;
  return trimmed;
}

/**
 * Returns true if the URL carries `access_token` in its query string or fragment.
 * Tokens for cross-origin POST launch MUST travel exclusively in hidden POST form fields.
 */
export function hasForbiddenTokenInUrlQuery(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, "https://fdbase.invalid");
    for (const key of parsed.searchParams.keys()) {
      if (key.toLowerCase() === "access_token") {
        return true;
      }
    }
    if (parsed.hash && /(?:^|[#&?])access_token=/i.test(parsed.hash)) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export interface ResolvedSlotIframeSecurity {
  readonly entryUrl: string;
  readonly expectedOrigin: string | null;
  readonly isSameOrigin: boolean;
  readonly isTrustedCrossOrigin: boolean;
  readonly sandbox: string;
}

/**
 * Dual-track sandbox security resolver for plugin iframes:
 * - Same-origin (`entryOrigin === currentOrigin` or relative `/apps/...`, `/api/v1/ext/...`):
 *   STRICTLY forbids `allow-same-origin`, locking `sandbox="allow-scripts allow-forms"`.
 * - Trusted allowlisted cross-origin HTTPS (`entryOrigin !== currentOrigin` and in `allowedOrigins`):
 *   Permits controlled `allow-scripts allow-same-origin allow-forms allow-downloads allow-modals`
 *   (strictly disabling `allow-top-navigation`).
 */
export function resolveSlotIframeSecurity(
  rawEntryUrl: string | null | undefined,
  allowedOrigins: ReadonlyArray<string> = [],
  currentOrigin?: string,
): ResolvedSlotIframeSecurity | null {
  const validated = validateIframeEntryUrl(rawEntryUrl, allowedOrigins);
  if (!validated) return null;

  const expectedOrigin = resolveIframeExpectedOrigin(validated, currentOrigin);

  let normalizedCurrentOrigin: string | null = null;
  if (currentOrigin && currentOrigin !== "null") {
    try {
      normalizedCurrentOrigin = new URL(currentOrigin).origin;
    } catch {
      normalizedCurrentOrigin = null;
    }
  }

  if (validated.startsWith("/")) {
    return {
      entryUrl: validated,
      expectedOrigin,
      isSameOrigin: true,
      isTrustedCrossOrigin: false,
      sandbox: IFRAME_SANDBOX_ATTR,
    };
  }

  if (expectedOrigin && normalizedCurrentOrigin && expectedOrigin === normalizedCurrentOrigin) {
    return {
      entryUrl: validated,
      expectedOrigin,
      isSameOrigin: true,
      isTrustedCrossOrigin: false,
      sandbox: IFRAME_SANDBOX_ATTR,
    };
  }

  const isTrustedCrossOrigin = Boolean(
    isCanonicalHttpsOrigin(expectedOrigin) &&
    normalizedCurrentOrigin !== null &&
    expectedOrigin !== normalizedCurrentOrigin,
  );

  return {
    entryUrl: validated,
    expectedOrigin,
    isSameOrigin: false,
    isTrustedCrossOrigin,
    sandbox: isTrustedCrossOrigin ? IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR : IFRAME_SANDBOX_ATTR,
  };
}

/**
 * Validates a cross-origin POST form `action_url` (e.g. WOPI launch):
 * - Must be an allowlisted cross-origin HTTPS URL (never same-origin)
 * - Must never leak `access_token` in URL query or hash
 * - If `expectedEngineOrigin` is provided, its origin must match `action_url`
 */
export function validateTrustedPostActionUrl(
  rawActionUrl: string | null | undefined,
  allowedOrigins: ReadonlyArray<string> = [],
  currentOrigin?: string,
  expectedEngineOrigin?: string | null,
): ResolvedSlotIframeSecurity | null {
  if (typeof rawActionUrl !== "string" || hasForbiddenTokenInUrlQuery(rawActionUrl)) {
    return null;
  }
  const resolved = resolveSlotIframeSecurity(rawActionUrl, allowedOrigins, currentOrigin);
  if (!resolved || !resolved.isTrustedCrossOrigin || !resolved.expectedOrigin) {
    return null;
  }
  if (expectedEngineOrigin && expectedEngineOrigin.trim()) {
    try {
      const engineOrigin = new URL(expectedEngineOrigin.trim()).origin;
      if (engineOrigin !== resolved.expectedOrigin) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return resolved;
}

export interface IframeRpcMessageEventLike {
  readonly origin: string;
  readonly source: MessageEventSource | null;
  readonly data: unknown;
}

export interface IframeRpcFileContext {
  readonly spaceSlug: string;
  readonly relPath: string;
  readonly fdbUri: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sha256?: string;
  readonly canWrite: boolean;
}

export interface IframeRpcResourceSessionRequest {
  readonly mode?: "read" | "write";
  readonly ttlSeconds?: number;
}

export interface IframeRpcContextSnapshot {
  readonly locale?: string;
  readonly spaceSlug?: string;
  readonly file?: IframeRpcFileContext;
  readonly onNavigateUri?: (uri: string) => void;
  readonly onRequestResourceSession?: (
    params: IframeRpcResourceSessionRequest,
  ) => Promise<unknown> | unknown;
}

export interface IframeRpcHostOptions extends IframeRpcContextSnapshot {
  readonly iframeWindow: Window | null;
  readonly expectedOrigin: string | null;
}

export interface IframeRpcDispatchResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

export interface IframeRpcMessagePortLike {
  onmessage: ((event: MessageEvent) => unknown) | null;
  postMessage(message: unknown): void;
  close(): void;
  start?: () => void;
}

export interface IframeRpcMessageChannelLike {
  readonly port1: IframeRpcMessagePortLike;
  readonly port2: unknown;
}

export interface IframeRpcChannelHostOptions {
  readonly getContext: () => IframeRpcContextSnapshot;
  /**
   * Optional targetOrigin for the one-time `fdbase:rpc-init` MessagePort transfer.
   * Defaults to `"*"`, which is required by the HTML standard for opaque-origin
   * (`sandbox="allow-scripts allow-forms"`) iframes.
   */
  readonly handshakeTargetOrigin?: string;
  /** Optional MessageChannel factory for deterministic unit tests. */
  readonly createChannel?: () => IframeRpcMessageChannelLike;
  /** Optional observer invoked after each port message is dispatched. */
  readonly onDispatchResult?: (result: IframeRpcDispatchResult) => void;
}

export interface IframeRpcChannelHost {
  /**
   * Handles the mounted iframe's `load` event.
   * - On first load (`pending`): creates a per-mount `MessageChannel`, binds `port1.onmessage`,
   *   and transfers `port2` once via `fdbase:rpc-init`.
   * - On any subsequent load (navigation/reload): immediately tears down the active `MessagePort`
   *   and refuses to transfer a new port.
   */
  handleIframeLoad(iframeWindow: Window | null): boolean;
  /** Permanently closes the bound `MessagePort` and detaches handlers. */
  dispose(): void;
  /** Current lifecycle state of this per-mount RPC channel. */
  getState(): "pending" | "bound" | "closed";
}

interface IframeRpcEnvelope {
  readonly channel?: unknown;
  readonly version?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

interface IframeRpcReplyEnvelope {
  readonly channel: typeof IFRAME_RPC_CHANNEL;
  readonly version: 1;
  readonly id: string | number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

const RPC_ACCEPTED: IframeRpcDispatchResult = Object.freeze({ accepted: true });
const rpcReject = (reason: string): IframeRpcDispatchResult => ({ accepted: false, reason });

function handleIframeRpcPayload(
  data: unknown,
  opts: IframeRpcContextSnapshot,
  sendReply: (payload: IframeRpcReplyEnvelope) => void,
): IframeRpcDispatchResult {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return rpcReject("invalid_payload");
  }
  const msg = data as IframeRpcEnvelope;
  if (msg.channel !== IFRAME_RPC_CHANNEL || msg.version !== 1 || typeof msg.method !== "string") {
    return rpcReject("invalid_envelope");
  }

  const reply = (ok: boolean, result?: unknown, error?: string) => {
    if (typeof msg.id !== "string" && typeof msg.id !== "number") return;
    try {
      sendReply({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: msg.id,
        ok,
        ...(ok ? { result } : { error }),
      });
    } catch {
      // Ignore detached iframe or closed MessagePort failures
    }
  };

  if (msg.method === "ping") {
    reply(true, { pong: true });
    return RPC_ACCEPTED;
  }

  if (msg.method === "get_context") {
    const result: Record<string, unknown> = {
      locale: opts.locale ?? "en",
      spaceSlug: opts.file?.spaceSlug ?? opts.spaceSlug ?? "",
    };
    if (opts.file) {
      result.relPath = opts.file.relPath;
      result.fdbUri = opts.file.fdbUri;
      result.fileName = opts.file.fileName;
      result.mimeType = opts.file.mimeType;
      result.sha256 = opts.file.sha256 ?? "";
      result.canWrite = Boolean(opts.file.canWrite);
    }
    reply(true, result);
    return RPC_ACCEPTED;
  }

  if (msg.method === "request_resource_session") {
    if (typeof opts.onRequestResourceSession !== "function") {
      reply(false, undefined, "SESSION_UNAVAILABLE");
      return rpcReject("session_unavailable");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const rawMode = typeof params.mode === "string" ? params.mode.trim().toLowerCase() : "read";
    if (rawMode !== "read" && rawMode !== "write") {
      reply(false, undefined, "INVALID_MODE");
      return rpcReject("invalid_mode");
    }
    if (rawMode === "write" && opts.file && !opts.file.canWrite) {
      reply(false, undefined, "FORBIDDEN");
      return rpcReject("forbidden");
    }
    const rawTtl =
      typeof params.ttl_seconds === "number"
        ? params.ttl_seconds
        : typeof params.ttlSeconds === "number"
          ? params.ttlSeconds
          : undefined;
    const ttlSeconds =
      rawTtl !== undefined && Number.isFinite(rawTtl) ? Math.trunc(rawTtl) : undefined;
    try {
      const sessionResult = opts.onRequestResourceSession({
        mode: rawMode,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      });
      if (sessionResult && typeof (sessionResult as Promise<unknown>).then === "function") {
        void (sessionResult as Promise<unknown>).then(
          (resolved) => reply(true, resolved),
          () => reply(false, undefined, "SESSION_FAILED"),
        );
      } else {
        reply(true, sessionResult);
      }
      return RPC_ACCEPTED;
    } catch {
      reply(false, undefined, "SESSION_FAILED");
      return rpcReject("session_failed");
    }
  }

  if (msg.method === "navigate_uri") {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const rawUri = typeof params?.uri === "string" ? params.uri.trim() : "";
    if (!isSafeFdbNavigateUri(rawUri)) {
      reply(false, undefined, "INVALID_URI");
      return rpcReject("invalid_uri");
    }
    opts.onNavigateUri?.(rawUri);
    reply(true, { navigated: true });
    return RPC_ACCEPTED;
  }

  reply(false, undefined, "UNSUPPORTED_METHOD");
  return rpcReject("unsupported_method");
}

/**
 * Dispatches an RPC envelope received over a bound per-mount `MessageChannel` port.
 * Replies travel strictly back through the bound `MessagePort` (never broadcast with `"*"`).
 */
export function dispatchIframeRpcPortMessage(
  data: unknown,
  port: Pick<IframeRpcMessagePortLike, "postMessage"> | null,
  opts: IframeRpcContextSnapshot,
): IframeRpcDispatchResult {
  if (!port) {
    return rpcReject("port_detached");
  }
  return handleIframeRpcPayload(data, opts, (payload) => {
    port.postMessage(payload);
  });
}

/**
 * Creates a per-mount `MessageChannel` RPC host for a sandboxed L2/L3 iframe.
 * Transfers `port2` at most once on initial load, processes RPC strictly on `port1.onmessage`,
 * and immediately tears down the port on any subsequent load (navigation/reload) or unmount.
 */
export function createIframeRpcChannelHost(
  opts: IframeRpcChannelHostOptions,
): IframeRpcChannelHost {
  let state: "pending" | "bound" | "closed" = "pending";
  let activePort: IframeRpcMessagePortLike | null = null;

  const dispose = () => {
    state = "closed";
    if (activePort) {
      activePort.onmessage = null;
      try {
        activePort.close();
      } catch {
        // Ignore already-closed MessagePort errors
      }
      activePort = null;
    }
  };

  return {
    handleIframeLoad(iframeWindow: Window | null): boolean {
      if (state === "closed") {
        return false;
      }
      if (state === "bound") {
        // Subsequent load indicates navigation or reload inside the iframe; revoke the channel.
        dispose();
        return false;
      }
      if (!iframeWindow) {
        return false;
      }

      let channel: IframeRpcMessageChannelLike;
      if (opts.createChannel) {
        channel = opts.createChannel();
      } else if (typeof MessageChannel !== "undefined") {
        channel = new MessageChannel();
      } else {
        return false;
      }

      const port1 = channel.port1;
      activePort = port1;
      state = "bound";
      port1.onmessage = (event) => {
        if (state !== "bound" || activePort !== port1) return;
        const result = dispatchIframeRpcPortMessage(event.data, port1, opts.getContext());
        opts.onDispatchResult?.(result);
      };
      port1.start?.();

      const targetOrigin =
        opts.handshakeTargetOrigin && opts.handshakeTargetOrigin !== "null"
          ? opts.handshakeTargetOrigin
          : "*";
      try {
        iframeWindow.postMessage(
          {
            type: IFRAME_RPC_INIT_TYPE,
            channel: IFRAME_RPC_CHANNEL,
            version: 1,
          },
          targetOrigin,
          [channel.port2 as Transferable],
        );
        return true;
      } catch {
        const port2 = channel.port2 as { close?: () => void } | null | undefined;
        try {
          port2?.close?.();
        } catch {
          // Ignore close errors
        }
        dispose();
        return false;
      }
    },
    dispose,
    getState() {
      return state;
    },
  };
}

function isCanonicalHttpsOrigin(origin: string | null | undefined): origin is string {
  if (!origin || origin === "null" || origin === "*") return false;
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      Boolean(parsed.hostname) &&
      parsed.origin === origin
    );
  } catch {
    return false;
  }
}

/**
 * Origin- and source-pinned `window.message` RPC host for explicit HTTPS allowlisted origins.
 * Strictly rejects opaque `"null"` origins (which must use the per-mount `MessageChannel` port),
 * non-HTTPS origins, wildcard origins, mismatched origins, and untrusted source windows.
 */
export function dispatchIframeRpcMessage(
  event: IframeRpcMessageEventLike,
  opts: IframeRpcHostOptions,
): IframeRpcDispatchResult {
  if (!opts.iframeWindow || event.source !== opts.iframeWindow) {
    return rpcReject("source_mismatch");
  }
  if (!event.origin || event.origin === "*") {
    return rpcReject("invalid_origin");
  }
  // Opaque sandboxed origins ("null") MUST use the one-time MessageChannel port bound at mount;
  // ambient window.message events with origin "null" remain spoofable after iframe navigation.
  if (event.origin === "null") {
    return rpcReject("opaque_origin_rejected");
  }
  if (!isCanonicalHttpsOrigin(opts.expectedOrigin) || event.origin !== opts.expectedOrigin) {
    return rpcReject("origin_mismatch");
  }

  return handleIframeRpcPayload(event.data, opts, (payload) => {
    opts.iframeWindow?.postMessage(payload, event.origin);
  });
}
