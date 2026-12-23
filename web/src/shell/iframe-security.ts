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
