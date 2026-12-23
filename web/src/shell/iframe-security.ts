export const IFRAME_SANDBOX_ATTR = "allow-scripts allow-forms";
export const IFRAME_RPC_CHANNEL = "fdbase.shell.rpc";

function hasControlOrSpaceChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}
const ENCODED_TRAVERSAL_RE = /%(?:2e|5c|00)/i;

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
      for (const seg of rawPath.split("/")) {
        if (seg === "." || seg === "..") return null;
      }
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

export interface IframeRpcMessageEventLike {
  readonly origin: string;
  readonly source: MessageEventSource | null;
  readonly data: unknown;
}

export interface IframeRpcHostOptions {
  readonly iframeWindow: Window | null;
  readonly expectedOrigin: string | null;
  readonly locale?: string;
  readonly spaceSlug?: string;
  readonly onNavigateUri?: (uri: string) => void;
}

export interface IframeRpcDispatchResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

interface IframeRpcEnvelope {
  readonly channel?: unknown;
  readonly version?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

const RPC_ACCEPTED: IframeRpcDispatchResult = Object.freeze({ accepted: true });
const rpcReject = (reason: string): IframeRpcDispatchResult => ({ accepted: false, reason });

/**
 * Origin- and source-pinned `postMessage` RPC host for sandboxed L2/L3 plugin iframes.
 * Rejects any message from a different source window or unpinned cross-origin sender.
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
  // Sandboxed iframes without allow-same-origin carry opaque origin "null" (bound above to exact iframeWindow).
  // Any non-opaque origin MUST strictly match the pinned expectedOrigin.
  const originMatches =
    event.origin === "null" ||
    (Boolean(opts.expectedOrigin) && event.origin === opts.expectedOrigin);
  if (!originMatches) {
    return rpcReject("origin_mismatch");
  }

  if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
    return rpcReject("invalid_payload");
  }
  const msg = event.data as IframeRpcEnvelope;
  if (msg.channel !== IFRAME_RPC_CHANNEL || msg.version !== 1 || typeof msg.method !== "string") {
    return rpcReject("invalid_envelope");
  }

  const replyTargetOrigin = event.origin === "null" ? "*" : event.origin;
  const reply = (ok: boolean, result?: unknown, error?: string) => {
    if (typeof msg.id !== "string" && typeof msg.id !== "number") return;
    try {
      opts.iframeWindow?.postMessage(
        {
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: msg.id,
          ok,
          ...(ok ? { result } : { error }),
        },
        replyTargetOrigin,
      );
    } catch {
      // Ignore detached iframe postMessage failures
    }
  };

  if (msg.method === "ping") {
    reply(true, { pong: true });
    return RPC_ACCEPTED;
  }

  if (msg.method === "get_context") {
    reply(true, { locale: opts.locale ?? "en", spaceSlug: opts.spaceSlug ?? "" });
    return RPC_ACCEPTED;
  }

  if (msg.method === "navigate_uri") {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const rawUri = typeof params?.uri === "string" ? params.uri.trim() : "";
    if (!rawUri || !rawUri.toLowerCase().startsWith("fdb://") || hasControlOrSpaceChar(rawUri)) {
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
