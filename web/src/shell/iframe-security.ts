import {
  type DesktopAudioBridgeLike,
  type DesktopAudioChannelRegistry,
  IFRAME_RPC_DESKTOP_AUDIO_EVENT,
  createDesktopAudioChannelRegistry,
  handleDesktopAudioRpcMethod,
  isDesktopAudioBridgeAllowed,
  isDesktopAudioRpcMethod,
} from "./iframe-desktop-audio-rpc.ts";

export { type DesktopAudioBridgeLike, IFRAME_RPC_DESKTOP_AUDIO_EVENT, isDesktopAudioBridgeAllowed };

export const IFRAME_SANDBOX_ATTR = "allow-scripts allow-forms";
export const IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR =
  "allow-scripts allow-same-origin allow-forms allow-downloads allow-modals";
export const IFRAME_RPC_CHANNEL = "fdbase.shell.rpc";
export const IFRAME_RPC_INIT_TYPE = "fdbase:rpc-init";
export const IFRAME_RPC_THEME_EVENT = "theme_state_changed";
export const IFRAME_RPC_ROUTE_EVENT = "route_state_changed";
export const IFRAME_RPC_LOCALE_EVENT = "locale_state_changed";
export const IFRAME_RPC_COLLAB_EVENT = "collab_channel_event";
export const IFRAME_RPC_STREAM_EVENT = "api_stream_event";
export const COLLAB_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const COLLAB_MAX_ACTIVE_CHANNELS = 4;
export const VFS_STREAM_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
export const API_STREAM_MAX_ACTIVE = 4;

const COLLAB_TICKET_TOKEN_RE = /^fdct_v1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}$/;
const COLLAB_CHANNEL_PATH_PREFIX = "/api/v1/ext/collab-channel/";
const VFS_STREAM_TICKET_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{15,511}$/;
const VFS_STREAM_PATH_PREFIX = "/api/v1/ext/vfs-stream/";

const BOUND_PLUGIN_SLUG_RE = /^[a-z][a-z0-9-]{0,46}[a-z0-9]$|^[a-z]$/;
const API_PROXY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const API_PROXY_ENCODED_FORBIDDEN_RE = /%(?:2e|2f|5c|00|0a|0d)/i;
const API_PROXY_ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const API_PROXY_ALLOWED_REQ_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-type",
  "idempotency-key",
  "if-match",
  "if-none-match",
  "if-modified-since",
]);
const API_PROXY_STRIPPED_RES_HEADERS = new Set([
  "set-cookie",
  "set-cookie2",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "strict-transport-security",
  "www-authenticate",
  "proxy-authenticate",
  "location",
]);
const MAX_API_PROXY_PATH_LENGTH = 2048;
const MAX_API_PROXY_BODY_BYTES = 4 * 1024 * 1024;
const CORE_TONE_CSS_VARS: ReadonlyArray<string> = [
  "--tone-bg",
  "--tone-canvas-base",
  "--tone-bg-stage",
  "--tone-bg-recessed",
  "--tone-bg-sidebar",
  "--tone-bg-subtle",
  "--tone-bg-muted",
  "--tone-bg-surface",
  "--tone-bg-card",
  "--tone-bg-elevated",
  "--tone-bg-popover",
  "--tone-bg-input",
  "--tone-bg-hover",
  "--tone-bg-active",
  "--tone-bg-selected",
  "--tone-border",
  "--tone-border-subtle",
  "--tone-border-strong",
  "--tone-border-control",
  "--tone-border-hover",
  "--tone-ink",
  "--tone-ink-secondary",
  "--tone-ink-muted",
  "--tone-ink-faint",
  "--tone-primary",
  "--tone-primary-hover",
  "--tone-ink-on-primary",
  "--tone-secondary",
  "--tone-secondary-hover",
  "--tone-ink-on-secondary",
  "--tone-accent",
  "--tone-accent-solid",
  "--tone-accent-hover",
  "--tone-accent-soft",
  "--tone-accent-border",
  "--tone-accent-ink",
  "--tone-ink-on-accent",
  "--tone-ring",
  "--tone-success",
  "--tone-success-soft",
  "--tone-success-border",
  "--tone-success-ink",
  "--tone-warning",
  "--tone-warning-soft",
  "--tone-warning-border",
  "--tone-warning-ink",
  "--tone-danger",
  "--tone-danger-soft",
  "--tone-danger-border",
  "--tone-danger-ink",
  "--tone-info",
  "--tone-info-soft",
  "--tone-info-border",
  "--tone-info-ink",
  "--tone-ai",
  "--tone-ai-soft",
  "--tone-ai-border",
  "--tone-ai-ink",
  "--tone-radius-sm",
  "--tone-radius-md",
  "--tone-radius-lg",
  "--tone-radius-pill",
];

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

export interface IframeRpcCollabTicketRequest {
  readonly role?: "auto" | "editor" | "viewer";
  readonly ttlSeconds?: number;
}

export interface IframeRpcCollabTicketResponse {
  readonly ticket: string;
  readonly room_id: string;
  readonly role: "editor" | "viewer" | string;
  readonly expires_at: string;
  readonly channel_url: string;
  readonly space_slug?: string;
  readonly rel_path?: string;
  readonly plugin_id?: string;
  readonly max_frame_bytes?: number;
}

export interface IframeRpcWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => unknown) | null;
  onmessage: ((event: { data: unknown }) => unknown) | null;
  onerror: ((event: unknown) => unknown) | null;
  onclose: ((event: { code?: number; reason?: string; wasClean?: boolean }) => unknown) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface IframeThemeStateSnapshot {
  readonly mode: "light" | "dark";
  readonly tokens: Readonly<Record<string, string>>;
}

export interface IframeRouteStateSnapshot {
  readonly navKey?: string;
  readonly spaceSlug?: string;
  readonly routeTargetId?: string | null;
  readonly routeSubTarget?: string | null;
  readonly routeQuery?: Readonly<Record<string, string>> | null;
}

export interface IframeSyncRouteRequest {
  readonly target?: string | null;
  readonly subTarget?: string | null;
  readonly query?: Readonly<Record<string, string>> | null;
  readonly spaceSlug?: string;
  readonly replace?: boolean;
}

export interface IframeResourceDrawerRequest {
  readonly uri: string;
  readonly spaceSlug: string;
  readonly title?: string;
  readonly initialSlotId?: string;
}

export interface IframeRpcErrorDetail {
  readonly code: string;
  readonly message: string;
}

export type ApiProxyPathValidationResult =
  | { readonly ok: true; readonly targetUrl: string; readonly normalizedPath: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Reports whether slug is a canonical external plugin slug safe for route prefix binding. */
export function isValidBoundPluginSlug(slug?: string | null): slug is string {
  if (typeof slug !== "string") return false;
  return !slug.includes("--") && BOUND_PLUGIN_SLUG_RE.test(slug);
}

/**
 * Extracts a validated plugin slug from a same-origin entry URL under
 * `/apps/<slug>...` or `/api/v1/ext/routes/<slug>...`.
 */
export function extractBoundPluginSlugFromEntryUrl(entryUrl?: string | null): string | null {
  if (typeof entryUrl !== "string" || !entryUrl.startsWith("/")) return null;
  const pathPart = entryUrl.split(/[?#]/, 1)[0] ?? "";
  let rest = "";
  if (pathPart.startsWith("/apps/")) {
    rest = pathPart.slice("/apps/".length);
  } else if (pathPart.startsWith("/api/v1/ext/routes/")) {
    rest = pathPart.slice("/api/v1/ext/routes/".length);
  } else {
    return null;
  }
  const slug = rest.split("/", 1)[0] ?? "";
  return isValidBoundPluginSlug(slug) ? slug : null;
}

/**
 * Resolves the authoritative bound plugin slug for `api_proxy` with fail-closed conflict detection:
 * - If both `explicitSlug` and the slug derived from `entryUrl` are non-empty and disagree,
 *   returns `undefined` so `api_proxy` fails closed instead of binding a conflicting slug.
 * - If `explicitSlug` is non-empty and invalid, returns `undefined`.
 */
export function resolveSafeBoundPluginSlug(
  explicitSlug?: string | null,
  entryUrl?: string | null,
): string | undefined {
  const trimmedExplicit = typeof explicitSlug === "string" ? explicitSlug.trim() : "";
  const derived = extractBoundPluginSlugFromEntryUrl(entryUrl);
  if (trimmedExplicit) {
    if (!isValidBoundPluginSlug(trimmedExplicit)) {
      return undefined;
    }
    if (derived && derived !== trimmedExplicit) {
      return undefined;
    }
    return trimmedExplicit;
  }
  return derived ?? undefined;
}

/**
 * Normalizes and validates an `api_proxy` request path against the bound plugin slug:
 * - Rejects absolute URLs (`http:`, `https:`, `javascript:`, `//...`)
 * - Rejects raw/encoded/double-encoded path traversal (`..`, `%2e`, `%2f`, `%5c`, `\`, control chars)
 * - Hard-locks the normalized path to `/api/v1/ext/routes/<boundSlug>` or `/api/v1/ext/routes/<boundSlug>/*`
 */
export function validateApiProxyTarget(
  rawPath: unknown,
  boundPluginSlug: string | null | undefined,
  rawQuery?: unknown,
): ApiProxyPathValidationResult {
  if (!isValidBoundPluginSlug(boundPluginSlug)) {
    return { ok: false, code: "PROXY_UNBOUND", message: "No bound plugin slug for api_proxy" };
  }
  if (typeof rawPath !== "string") {
    return { ok: false, code: "INVALID_PATH", message: "Request path must be a non-empty string" };
  }
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed !== rawPath ||
    trimmed.length > MAX_API_PROXY_PATH_LENGTH ||
    hasControlOrSpaceChar(trimmed) ||
    trimmed.includes("#")
  ) {
    return {
      ok: false,
      code: "INVALID_PATH",
      message: "Request path contains forbidden characters",
    };
  }
  if (API_PROXY_SCHEME_RE.test(trimmed) || trimmed.startsWith("//")) {
    return {
      ok: false,
      code: "ABSOLUTE_URL_FORBIDDEN",
      message: "Absolute or protocol-relative URLs are forbidden in api_proxy",
    };
  }
  if (!trimmed.startsWith("/")) {
    return {
      ok: false,
      code: "INVALID_PATH",
      message: "Request path must be same-origin relative",
    };
  }

  const qIdx = trimmed.indexOf("?");
  const pathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  const embeddedQuery = qIdx >= 0 ? trimmed.slice(qIdx + 1) : "";

  if (
    pathPart.includes("\\") ||
    pathPart.includes("//") ||
    API_PROXY_ENCODED_FORBIDDEN_RE.test(pathPart) ||
    hasDotPathSegment(pathPart)
  ) {
    return {
      ok: false,
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: "Path traversal or encoded traversal sequence is forbidden",
    };
  }

  // Iteratively decode percent-encoding (up to 3 rounds) to defeat double/triple-encoded traversal.
  let decoded = pathPart;
  for (let pass = 0; pass < 3; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return {
        ok: false,
        code: "PATH_TRAVERSAL_FORBIDDEN",
        message: "Malformed percent-encoding in request path",
      };
    }
    if (next === decoded) break;
    if (
      hasControlOrSpaceChar(next) ||
      next.includes("\\") ||
      next.includes("//") ||
      hasDotPathSegment(next)
    ) {
      return {
        ok: false,
        code: "PATH_TRAVERSAL_FORBIDDEN",
        message: "Encoded path traversal sequence is forbidden",
      };
    }
    decoded = next;
  }

  let normalizedPath: string;
  try {
    const parsed = new URL(pathPart, "https://fdbase.invalid");
    if (parsed.origin !== "https://fdbase.invalid" || parsed.pathname !== pathPart) {
      return {
        ok: false,
        code: "PATH_TRAVERSAL_FORBIDDEN",
        message: "Request path failed canonical normalization check",
      };
    }
    normalizedPath = parsed.pathname;
  } catch {
    return { ok: false, code: "INVALID_PATH", message: "Invalid request path" };
  }

  const requiredPrefix = `/api/v1/ext/routes/${boundPluginSlug}`;
  const matchesPrefix =
    normalizedPath === requiredPrefix || normalizedPath.startsWith(`${requiredPrefix}/`);
  if (!matchesPrefix) {
    if (normalizedPath.startsWith("/api/v1/ext/routes/")) {
      return {
        ok: false,
        code: "CROSS_PLUGIN_FORBIDDEN",
        message: `Access outside bound plugin route prefix ${requiredPrefix}/* is forbidden`,
      };
    }
    return {
      ok: false,
      code: "PATH_FORBIDDEN",
      message: `Target path must be under ${requiredPrefix}/*`,
    };
  }

  const searchParams = new URLSearchParams(embeddedQuery);
  if (typeof rawQuery === "string" && rawQuery.trim() !== "") {
    const qStr = rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery;
    if (hasControlOrSpaceChar(qStr)) {
      return { ok: false, code: "INVALID_QUERY", message: "Query string contains forbidden chars" };
    }
    for (const [k, v] of new URLSearchParams(qStr).entries()) {
      searchParams.append(k, v);
    }
  } else if (rawQuery && typeof rawQuery === "object" && !Array.isArray(rawQuery)) {
    for (const [k, v] of Object.entries(rawQuery as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      const sv =
        typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
      if (sv === "" && v !== "") continue;
      searchParams.append(k, sv);
    }
  }

  const qs = searchParams.toString();
  return {
    ok: true,
    normalizedPath,
    targetUrl: qs ? `${normalizedPath}?${qs}` : normalizedPath,
  };
}

/**
 * Reads the active host light/dark mode and resolved `--tone-*` CSS variables from `documentElement`
 * so sandboxed L2 plugin iframes synchronize visually with zero FOUC.
 */
export function readHostThemeState(doc?: Document | null): IframeThemeStateSnapshot {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  const root = targetDoc?.documentElement ?? null;
  if (!root) {
    return { mode: "light", tokens: {} };
  }
  const isDark =
    root.getAttribute("data-theme") === "dark" ||
    root.getAttribute("data-tone-mode") === "dark" ||
    root.getAttribute("data-tn-mode") === "dark" ||
    root.classList.contains("dark");

  const tokens: Record<string, string> = {};
  const win = targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const computed =
    win && typeof win.getComputedStyle === "function" ? win.getComputedStyle(root) : null;

  const collectVar = (name: string) => {
    if (!name.startsWith("--tone-") || name in tokens) return;
    const inlineVal = root.style?.getPropertyValue(name)?.trim() ?? "";
    const resolvedVal = inlineVal || computed?.getPropertyValue(name)?.trim() || "";
    if (resolvedVal) {
      tokens[name] = resolvedVal;
    }
  };

  for (const varName of CORE_TONE_CSS_VARS) {
    collectVar(varName);
  }
  if (root.style) {
    for (let i = 0; i < root.style.length; i++) {
      const prop = root.style.item(i);
      if (prop.startsWith("--tone-")) {
        collectVar(prop);
      }
    }
  }
  return { mode: isDark ? "dark" : "light", tokens };
}

export interface IframeRpcContextSnapshot {
  readonly locale?: string;
  readonly spaceSlug?: string;
  /** Active host navigation key for full-page L2/L3 iframe views. */
  readonly navKey?: string;
  /** Current deep-link route target segment(s) under the active nav key. */
  readonly routeTargetId?: string | null;
  /** Current deep-link sub-target segment (if any). */
  readonly routeSubTarget?: string | null;
  /** Current deep-link query parameters (excluding host `space`). */
  readonly routeQuery?: Readonly<Record<string, string>> | null;
  /** Bound external plugin slug enforcing `/api/v1/ext/routes/<boundPluginSlug>/*` for `api_proxy`. */
  readonly boundPluginSlug?: string;
  readonly file?: IframeRpcFileContext;
  readonly onNavigateUri?: (uri: string) => void;
  /** Syncs sub-route target/query within the iframe's own active nav route. */
  readonly onSyncRoute?: (req: IframeSyncRouteRequest) => void;
  /** Optional host hash synchronization callback paired with `navKey`. */
  readonly syncHash?: (
    route: {
      nav: string;
      spaceSlug?: string;
      target?: string;
      subTarget?: string;
      query?: Record<string, string>;
    },
    opts?: { replace?: boolean },
  ) => void;
  readonly onOpenResourceDrawer?: (req: IframeResourceDrawerRequest) => void;
  readonly getThemeState?: () => IframeThemeStateSnapshot;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: (url: string) => IframeRpcWebSocketLike;
  readonly currentOrigin?: string;
  readonly onRequestResourceSession?: (
    params: IframeRpcResourceSessionRequest,
  ) => Promise<unknown> | unknown;
  readonly onRequestCollabTicket?: (
    params: IframeRpcCollabTicketRequest,
  ) => Promise<unknown> | unknown;
  /** Opt-in host capability enabling scoped `desktop_audio_*` RPC strictly for allowlisted meetings plugins. */
  readonly allowDesktopAudioBridge?: boolean;
  /** Optional injectable Desktop audio bridge for deterministic unit tests. */
  readonly desktopAudioBridge?: DesktopAudioBridgeLike | null;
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
  /** Pushes an updated theme state snapshot over the active bound MessagePort (zero broadcast). */
  pushThemeState(theme?: IframeThemeStateSnapshot): boolean;
  /** Pushes an updated host route state snapshot over the active bound MessagePort (zero broadcast). */
  pushRouteState(route?: IframeRouteStateSnapshot): boolean;
  /** Pushes an updated host UI locale snapshot over the active bound MessagePort (zero broadcast). */
  pushLocaleState(locale?: string): boolean;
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
  readonly errorDetail?: IframeRpcErrorDetail;
}

const RPC_ACCEPTED: IframeRpcDispatchResult = Object.freeze({ accepted: true });
const rpcReject = (reason: string): IframeRpcDispatchResult => ({ accepted: false, reason });

function sanitizeApiProxyRequestHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") continue;
    const lk = k.trim().toLowerCase();
    if (!API_PROXY_ALLOWED_REQ_HEADERS.has(lk)) continue;
    if (hasControlOrSpaceChar(lk) || /[\r\n\0]/.test(v)) continue;
    out[k.trim()] = v;
  }
  return out;
}

function sanitizeApiProxyResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lk = key.trim().toLowerCase();
    if (!lk || API_PROXY_STRIPPED_RES_HEADERS.has(lk)) return;
    out[lk] = value;
  });
  return out;
}

function extractSpaceFromFdbUri(uri: string): string {
  if (!uri.startsWith("fdb://")) return "";
  const rest = uri.slice("fdb://".length);
  const slashIdx = rest.indexOf("/");
  return slashIdx > 0 ? rest.slice(0, slashIdx) : "";
}

const MAX_SYNC_ROUTE_SEGMENT_LENGTH = 512;
const MAX_SYNC_ROUTE_QUERY_KEYS = 32;
const FORBIDDEN_QUERY_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function validateSyncRouteSegment(
  raw: unknown,
  allowSlash: boolean,
): { ok: true; value: string | null | undefined } | { ok: false; code: string; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_ROUTE_TARGET", message: "Route target must be a string" };
  }
  const rawTrimmed = raw.trim();
  if (rawTrimmed.startsWith("//")) {
    return {
      ok: false,
      code: "INVALID_ROUTE_TARGET",
      message: "Protocol-relative route targets are forbidden",
    };
  }
  const trimmed = rawTrimmed.replace(/^\/+/, "");
  if (!trimmed) return { ok: true, value: null };
  if (
    trimmed.length > MAX_SYNC_ROUTE_SEGMENT_LENGTH ||
    hasControlOrSpaceChar(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("//") ||
    API_PROXY_SCHEME_RE.test(trimmed) ||
    FDB_URI_ENCODED_FORBIDDEN_RE.test(trimmed) ||
    hasDotPathSegment(trimmed) ||
    (!allowSlash && trimmed.includes("/"))
  ) {
    return {
      ok: false,
      code: "INVALID_ROUTE_TARGET",
      message: "Route target contains forbidden characters or traversal",
    };
  }
  return { ok: true, value: trimmed };
}

function sanitizeIframeSyncRouteParams(
  raw: unknown,
): { ok: true; request: IframeSyncRouteRequest } | { ok: false; code: string; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "INVALID_PARAMS", message: "sync_route params object is required" };
  }
  const params = raw as Record<string, unknown>;
  const targetRes = validateSyncRouteSegment(
    params.target !== undefined ? params.target : params.routeTargetId,
    true,
  );
  if (!targetRes.ok) return targetRes;

  const subTargetRaw =
    params.subTarget !== undefined
      ? params.subTarget
      : params.sub_target !== undefined
        ? params.sub_target
        : params.routeSubTarget;
  const subTargetRes = validateSyncRouteSegment(subTargetRaw, false);
  if (!subTargetRes.ok) return subTargetRes;

  let query: Record<string, string> | null | undefined;
  const rawQuery = params.query !== undefined ? params.query : params.routeQuery;
  if (rawQuery === null) {
    query = null;
  } else if (rawQuery !== undefined) {
    if (typeof rawQuery !== "object" || Array.isArray(rawQuery)) {
      return { ok: false, code: "INVALID_QUERY", message: "Route query must be an object" };
    }
    const entries = Object.entries(rawQuery as Record<string, unknown>);
    if (entries.length > MAX_SYNC_ROUTE_QUERY_KEYS) {
      return { ok: false, code: "INVALID_QUERY", message: "Route query exceeds key limit" };
    }
    const cleanQuery: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (v === undefined || v === null) continue;
      const key = k.trim();
      if (!key || key.length > 64 || FORBIDDEN_QUERY_KEYS.has(key) || hasControlOrSpaceChar(key)) {
        return { ok: false, code: "INVALID_QUERY", message: "Invalid route query key" };
      }
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        return { ok: false, code: "INVALID_QUERY", message: "Invalid route query value" };
      }
      const sv = String(v);
      if (sv.length > MAX_SYNC_ROUTE_SEGMENT_LENGTH || /[\r\n\0]/.test(sv)) {
        return { ok: false, code: "INVALID_QUERY", message: "Invalid route query value" };
      }
      if (sv !== "") {
        cleanQuery[key] = sv;
      }
    }
    query = Object.keys(cleanQuery).length > 0 ? cleanQuery : null;
  }

  let spaceSlug: string | undefined;
  const rawSpace = params.spaceSlug !== undefined ? params.spaceSlug : params.space_slug;
  if (rawSpace !== undefined && rawSpace !== null) {
    if (typeof rawSpace !== "string") {
      return { ok: false, code: "INVALID_SPACE", message: "spaceSlug must be a string" };
    }
    const trimmedSpace = rawSpace.trim();
    if (trimmedSpace && !FDB_SPACE_SEG_RE.test(trimmedSpace)) {
      return { ok: false, code: "INVALID_SPACE", message: "Invalid spaceSlug format" };
    }
    if (trimmedSpace) spaceSlug = trimmedSpace;
  }

  const replace = typeof params.replace === "boolean" ? params.replace : true;

  return {
    ok: true,
    request: {
      ...(targetRes.value !== undefined ? { target: targetRes.value } : {}),
      ...(subTargetRes.value !== undefined ? { subTarget: subTargetRes.value } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(spaceSlug !== undefined ? { spaceSlug } : {}),
      replace,
    },
  };
}

function buildRouteStateSnapshot(opts: IframeRpcContextSnapshot): IframeRouteStateSnapshot {
  return {
    navKey: opts.navKey ?? "",
    spaceSlug: opts.file?.spaceSlug ?? opts.spaceSlug ?? "",
    routeTargetId: opts.routeTargetId ?? null,
    routeSubTarget: opts.routeSubTarget ?? null,
    routeQuery: opts.routeQuery ?? null,
  };
}

/**
 * Validates an L2 collaboration ticket token or relative `/api/v1/ext/collab-channel/<ticket>` path.
 * Strictly rejects arbitrary URLs, schemes, query/hash injection, and path traversal.
 */
export function validateCollabChannelTarget(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || hasControlOrSpaceChar(trimmed)) return null;
  if (COLLAB_TICKET_TOKEN_RE.test(trimmed)) {
    return `${COLLAB_CHANNEL_PATH_PREFIX}${trimmed}`;
  }
  if (trimmed.startsWith(COLLAB_CHANNEL_PATH_PREFIX)) {
    const token = trimmed.slice(COLLAB_CHANNEL_PATH_PREFIX.length);
    if (COLLAB_TICKET_TOKEN_RE.test(token)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Validates a signed VFS stream ticket token or same-origin `/api/v1/ext/vfs-stream/<ticket>` path.
 * Strictly rejects traversal, query/fragment suffixes, schemes, backslashes, and malformed tokens.
 */
export function validateVfsStreamTicketTarget(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed !== raw ||
    hasControlOrSpaceChar(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("..") ||
    ENCODED_TRAVERSAL_RE.test(trimmed)
  ) {
    return null;
  }
  if (VFS_STREAM_TICKET_TOKEN_RE.test(trimmed)) {
    return `${VFS_STREAM_PATH_PREFIX}${trimmed}`;
  }
  if (trimmed.startsWith(VFS_STREAM_PATH_PREFIX)) {
    const token = trimmed.slice(VFS_STREAM_PATH_PREFIX.length);
    if (!token.includes("/") && VFS_STREAM_TICKET_TOKEN_RE.test(token)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Resolves a validated same-origin `/api/v1/ext/collab-channel/<ticket>` path into a host `ws:`/`wss:` URL.
 */
export function resolveCollabWebSocketUrl(
  channelPath: string,
  currentOrigin?: string,
): string | null {
  const safePath = validateCollabChannelTarget(channelPath);
  if (!safePath) return null;
  const rawOrigin =
    currentOrigin ?? (typeof window !== "undefined" ? window.location.origin : undefined);
  if (!rawOrigin || rawOrigin === "null") return null;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProtocol}//${parsed.host}${safePath}`;
  } catch {
    return null;
  }
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64ToBytesWithLimit(raw: string, maxBytes: number): Uint8Array | null {
  const trimmed = raw.trim();
  if (!trimmed) return new Uint8Array(0);
  const estimatedBytes = Math.ceil((trimmed.length * 3) / 4);
  if (estimatedBytes > maxBytes + 4) {
    return null;
  }
  try {
    const binary = atob(trimmed);
    if (binary.length > maxBytes) return null;
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeBase64ToBytes(raw: string): Uint8Array | null {
  return decodeBase64ToBytesWithLimit(raw, COLLAB_MAX_FRAME_BYTES);
}

function sanitizeCollabTicketResult(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const ticket = typeof src.ticket === "string" ? src.ticket.trim() : "";
  const channelUrl = validateCollabChannelTarget(src.channel_url ?? src.channelUrl ?? ticket) ?? "";
  if (!channelUrl) return null;
  const out: Record<string, unknown> = {
    ticket: ticket || channelUrl.slice(COLLAB_CHANNEL_PATH_PREFIX.length),
    channel_url: channelUrl,
    max_frame_bytes:
      typeof src.max_frame_bytes === "number" && src.max_frame_bytes > 0
        ? Math.min(Math.trunc(src.max_frame_bytes), COLLAB_MAX_FRAME_BYTES)
        : COLLAB_MAX_FRAME_BYTES,
  };
  if (typeof src.room_id === "string") out.room_id = src.room_id;
  if (typeof src.role === "string") out.role = src.role;
  if (typeof src.expires_at === "string") out.expires_at = src.expires_at;
  if (typeof src.space_slug === "string") out.space_slug = src.space_slug;
  if (typeof src.rel_path === "string") out.rel_path = src.rel_path;
  if (typeof src.plugin_id === "string") out.plugin_id = src.plugin_id;
  return out;
}

interface CollabChannelSocketEntry {
  ws: IframeRpcWebSocketLike;
  encoding: "binary" | "base64";
}

interface CollabChannelRegistry {
  readonly sockets: Map<string, CollabChannelSocketEntry>;
  nextId(): string;
  emitEvent(params: Record<string, unknown>): void;
  closeAll(): void;
}

function createCollabChannelRegistry(
  getPort: () => Pick<IframeRpcMessagePortLike, "postMessage"> | null,
  isActive: () => boolean,
): CollabChannelRegistry {
  const sockets = new Map<string, CollabChannelSocketEntry>();
  let seq = 0;
  return {
    sockets,
    nextId() {
      seq += 1;
      return `cc_${seq}`;
    },
    emitEvent(params: Record<string, unknown>) {
      if (!isActive()) return;
      const port = getPort();
      if (!port) return;
      try {
        port.postMessage({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          event: IFRAME_RPC_COLLAB_EVENT,
          params,
        });
      } catch {
        // Ignore closed MessagePort errors
      }
    },
    closeAll() {
      for (const [id, entry] of sockets.entries()) {
        sockets.delete(id);
        entry.ws.onopen = null;
        entry.ws.onmessage = null;
        entry.ws.onerror = null;
        entry.ws.onclose = null;
        try {
          entry.ws.close(1000, "iframe disposed");
        } catch {
          // Ignore already-closed WebSocket errors
        }
      }
    },
  };
}

interface ApiStreamRegistry {
  readonly controllers: Map<string, AbortController>;
  nextId(): string;
  emitEvent(params: Record<string, unknown>): void;
  abortAll(): void;
}

function createApiStreamRegistry(
  getPort: () => Pick<IframeRpcMessagePortLike, "postMessage"> | null,
  isActive: () => boolean,
): ApiStreamRegistry {
  const controllers = new Map<string, AbortController>();
  let seq = 0;
  return {
    controllers,
    nextId() {
      seq += 1;
      return `as_${seq}`;
    },
    emitEvent(params: Record<string, unknown>) {
      if (!isActive()) return;
      const port = getPort();
      if (!port) return;
      try {
        port.postMessage({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          event: IFRAME_RPC_STREAM_EVENT,
          params,
        });
      } catch {
        // Ignore closed MessagePort errors
      }
    },
    abortAll() {
      for (const [id, ctrl] of controllers.entries()) {
        controllers.delete(id);
        try {
          ctrl.abort();
        } catch {
          // Ignore abort errors
        }
      }
    },
  };
}

function handleIframeRpcPayload(
  data: unknown,
  opts: IframeRpcContextSnapshot,
  sendReply: (payload: IframeRpcReplyEnvelope) => void,
  channelControls?: {
    readonly allowApiProxy: boolean;
    readonly isActive?: () => boolean;
    readonly signal?: AbortSignal;
    readonly collab?: CollabChannelRegistry;
    readonly streams?: ApiStreamRegistry;
    readonly desktopAudio?: DesktopAudioChannelRegistry;
  },
): IframeRpcDispatchResult {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return rpcReject("invalid_payload");
  }
  const msg = data as IframeRpcEnvelope;
  if (msg.channel !== IFRAME_RPC_CHANNEL || msg.version !== 1 || typeof msg.method !== "string") {
    return rpcReject("invalid_envelope");
  }

  const reply = (ok: boolean, result?: unknown, error?: string, errorMessage?: string) => {
    if (typeof msg.id !== "string" && typeof msg.id !== "number") return;
    if (channelControls?.isActive && !channelControls.isActive()) return;
    try {
      sendReply({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: msg.id,
        ok,
        ...(ok
          ? { result }
          : {
              error,
              ...(error && errorMessage
                ? { errorDetail: { code: error, message: errorMessage } }
                : {}),
            }),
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
    if (opts.navKey !== undefined) {
      result.navKey = opts.navKey;
    }
    if (opts.routeTargetId !== undefined) {
      result.routeTargetId = opts.routeTargetId;
    }
    if (opts.routeSubTarget !== undefined) {
      result.routeSubTarget = opts.routeSubTarget;
    }
    if (opts.routeQuery !== undefined) {
      result.routeQuery = opts.routeQuery;
    }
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

  if (msg.method === "get_route_state") {
    reply(true, buildRouteStateSnapshot(opts));
    return RPC_ACCEPTED;
  }

  if (msg.method === "sync_route" || msg.method === "sync_hash") {
    const validated = sanitizeIframeSyncRouteParams(msg.params);
    if (!validated.ok) {
      reply(false, undefined, validated.code, validated.message);
      return rpcReject(validated.code.toLowerCase());
    }
    const req = validated.request;
    // Lock sync_route to the active host space; cross-space navigation must use navigate_uri.
    if (req.spaceSlug && req.spaceSlug !== opts.spaceSlug) {
      reply(
        false,
        undefined,
        "SPACE_SWITCH_FORBIDDEN",
        "sync_route cannot switch spaces; use navigate_uri for cross-space navigation",
      );
      return rpcReject("space_switch_forbidden");
    }
    const scopedReq: IframeSyncRouteRequest = {
      ...(req.target !== undefined ? { target: req.target } : {}),
      ...(req.subTarget !== undefined ? { subTarget: req.subTarget } : {}),
      ...(req.query !== undefined ? { query: req.query } : {}),
      ...(opts.spaceSlug ? { spaceSlug: opts.spaceSlug } : {}),
      replace: req.replace ?? true,
    };
    if (typeof opts.onSyncRoute === "function") {
      opts.onSyncRoute(scopedReq);
      reply(true, { synced: true, ...scopedReq });
      return RPC_ACCEPTED;
    }
    if (typeof opts.syncHash === "function" && opts.navKey) {
      opts.syncHash(
        {
          nav: opts.navKey,
          spaceSlug: opts.spaceSlug,
          target:
            scopedReq.target === undefined
              ? (opts.routeTargetId ?? undefined)
              : (scopedReq.target ?? undefined),
          subTarget:
            scopedReq.subTarget === undefined
              ? (opts.routeSubTarget ?? undefined)
              : (scopedReq.subTarget ?? undefined),
          query:
            scopedReq.query === undefined
              ? opts.routeQuery
                ? { ...opts.routeQuery }
                : undefined
              : scopedReq.query
                ? { ...scopedReq.query }
                : undefined,
        },
        { replace: scopedReq.replace ?? true },
      );
      reply(true, { synced: true, ...scopedReq });
      return RPC_ACCEPTED;
    }
    reply(
      false,
      undefined,
      "ROUTE_SYNC_UNAVAILABLE",
      "Host route synchronization callback is not configured",
    );
    return rpcReject("route_sync_unavailable");
  }

  if (msg.method === "get_theme_state") {
    const theme =
      typeof opts.getThemeState === "function" ? opts.getThemeState() : readHostThemeState();
    reply(true, theme);
    return RPC_ACCEPTED;
  }

  if (msg.method === "open_resource_drawer") {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const rawUri = typeof params?.uri === "string" ? params.uri.trim() : "";
    if (!isSafeFdbNavigateUri(rawUri)) {
      reply(false, undefined, "INVALID_URI", "Only valid fdb:// resource URIs are allowed");
      return rpcReject("invalid_uri");
    }
    if (typeof opts.onOpenResourceDrawer !== "function") {
      reply(
        false,
        undefined,
        "DRAWER_UNAVAILABLE",
        "Host resource drawer callback is not configured",
      );
      return rpcReject("drawer_unavailable");
    }
    const rawTitle = typeof params?.title === "string" ? params.title.trim().slice(0, 200) : "";
    const rawSlotId =
      typeof params?.initialSlotId === "string" ? params.initialSlotId.trim().slice(0, 128) : "";
    const spaceSlug =
      extractSpaceFromFdbUri(rawUri) ||
      (typeof params?.spaceSlug === "string" ? params.spaceSlug.trim() : "") ||
      opts.spaceSlug ||
      "";
    opts.onOpenResourceDrawer({
      uri: rawUri,
      spaceSlug,
      ...(rawTitle ? { title: rawTitle } : {}),
      ...(rawSlotId ? { initialSlotId: rawSlotId } : {}),
    });
    reply(true, { opened: true, uri: rawUri });
    return RPC_ACCEPTED;
  }

  if (msg.method === "api_proxy") {
    if (!channelControls?.allowApiProxy) {
      reply(
        false,
        undefined,
        "API_PROXY_PORT_REQUIRED",
        "api_proxy requires a bound MessageChannel port",
      );
      return rpcReject("api_proxy_port_required");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    if (!params) {
      reply(false, undefined, "INVALID_PARAMS", "api_proxy params object is required");
      return rpcReject("invalid_params");
    }
    const method =
      typeof params.method === "string" && params.method.trim()
        ? params.method.trim().toUpperCase()
        : "GET";
    if (!API_PROXY_ALLOWED_METHODS.has(method)) {
      reply(false, undefined, "INVALID_METHOD", `HTTP method ${method} is not allowed`);
      return rpcReject("invalid_method");
    }
    const validated = validateApiProxyTarget(params.path, opts.boundPluginSlug, params.query);
    if (!validated.ok) {
      reply(false, undefined, validated.code, validated.message);
      return rpcReject(validated.code.toLowerCase());
    }

    const reqHeaders = sanitizeApiProxyRequestHeaders(params.headers);
    let serializedBody: string | undefined;
    if (params.body !== undefined && params.body !== null) {
      if (method === "GET" || method === "HEAD") {
        reply(false, undefined, "INVALID_BODY", `${method} requests must not carry a body`);
        return rpcReject("invalid_body");
      }
      if (typeof params.body === "string") {
        serializedBody = params.body;
      } else {
        try {
          serializedBody = JSON.stringify(params.body);
        } catch {
          reply(false, undefined, "INVALID_BODY", "Request body could not be serialized");
          return rpcReject("invalid_body");
        }
        const hasContentType = Object.keys(reqHeaders).some(
          (k) => k.toLowerCase() === "content-type",
        );
        if (!hasContentType) {
          reqHeaders["Content-Type"] = "application/json";
        }
      }
      if (serializedBody.length > MAX_API_PROXY_BODY_BYTES) {
        reply(false, undefined, "PAYLOAD_TOO_LARGE", "Request body exceeds proxy size limit");
        return rpcReject("payload_too_large");
      }
    }

    const fetcher =
      opts.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetcher) {
      reply(false, undefined, "PROXY_UNAVAILABLE", "Host fetch is unavailable");
      return rpcReject("proxy_unavailable");
    }

    void Promise.resolve()
      .then(() =>
        fetcher(validated.targetUrl, {
          method,
          headers: reqHeaders,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          credentials: "same-origin",
          redirect: "manual",
          ...(channelControls.signal ? { signal: channelControls.signal } : {}),
        }),
      )
      .then(async (res) => {
        if (channelControls.isActive && !channelControls.isActive()) return;
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          reply(
            false,
            undefined,
            "REDIRECT_FORBIDDEN",
            "Proxied plugin endpoints must not redirect",
          );
          return;
        }
        const safeHeaders = sanitizeApiProxyResponseHeaders(res.headers);
        const contentType = safeHeaders["content-type"] ?? "";
        let responseBody: unknown = null;
        if (method !== "HEAD" && res.status !== 204 && res.status !== 304) {
          const text = await res.text();
          if (text.length > 0) {
            if (contentType.toLowerCase().includes("json")) {
              try {
                responseBody = JSON.parse(text);
              } catch {
                responseBody = text;
              }
            } else {
              responseBody = text;
            }
          }
        }
        reply(true, {
          status: res.status,
          ok: res.ok,
          headers: safeHeaders,
          contentType,
          body: responseBody,
        });
      })
      .catch(() => {
        reply(false, undefined, "PROXY_FETCH_FAILED", "Host proxy request failed");
      });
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

  if (msg.method === "request_collab_ticket") {
    if (!channelControls?.allowApiProxy) {
      reply(
        false,
        undefined,
        "COLLAB_PORT_REQUIRED",
        "request_collab_ticket requires a bound MessageChannel port",
      );
      return rpcReject("collab_port_required");
    }
    if (typeof opts.onRequestCollabTicket !== "function") {
      reply(false, undefined, "COLLAB_UNAVAILABLE", "Collaboration ticket provider is unavailable");
      return rpcReject("collab_unavailable");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const rawRole = typeof params.role === "string" ? params.role.trim().toLowerCase() : "auto";
    if (rawRole !== "" && rawRole !== "auto" && rawRole !== "editor" && rawRole !== "viewer") {
      reply(false, undefined, "INVALID_ROLE", "role must be editor, viewer, or auto");
      return rpcReject("invalid_role");
    }
    const role = (rawRole || "auto") as "auto" | "editor" | "viewer";
    if (role === "editor" && opts.file && !opts.file.canWrite) {
      reply(false, undefined, "FORBIDDEN", "Write permission is required for editor collab role");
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
      const ticketResult = opts.onRequestCollabTicket({
        role,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      });
      const finish = (resolved: unknown) => {
        const sanitized = sanitizeCollabTicketResult(resolved);
        if (!sanitized) {
          reply(false, undefined, "COLLAB_TICKET_INVALID", "Invalid collaboration ticket response");
          return;
        }
        reply(true, sanitized);
      };
      if (ticketResult && typeof (ticketResult as Promise<unknown>).then === "function") {
        void (ticketResult as Promise<unknown>).then(finish, () =>
          reply(false, undefined, "COLLAB_TICKET_FAILED", "Failed to issue collaboration ticket"),
        );
      } else {
        finish(ticketResult);
      }
      return RPC_ACCEPTED;
    } catch {
      reply(false, undefined, "COLLAB_TICKET_FAILED", "Failed to issue collaboration ticket");
      return rpcReject("collab_ticket_failed");
    }
  }

  if (msg.method === "collab_channel_open") {
    if (!channelControls?.allowApiProxy || !channelControls.collab) {
      reply(
        false,
        undefined,
        "COLLAB_PORT_REQUIRED",
        "collab_channel_open requires a bound MessageChannel port",
      );
      return rpcReject("collab_port_required");
    }
    const collab = channelControls.collab;
    if (collab.sockets.size >= COLLAB_MAX_ACTIVE_CHANNELS) {
      reply(
        false,
        undefined,
        "TOO_MANY_CHANNELS",
        `Maximum of ${COLLAB_MAX_ACTIVE_CHANNELS} concurrent collaboration channels exceeded`,
      );
      return rpcReject("too_many_channels");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const encoding: "binary" | "base64" = params.encoding === "base64" ? "base64" : "binary";
    const explicitTarget = params.channel_url ?? params.channelUrl ?? params.ticket;

    const openSocketForTarget = (
      channelPath: string,
      meta?: { roomId?: string; role?: string },
    ) => {
      if (channelControls.isActive && !channelControls.isActive()) return;
      if (collab.sockets.size >= COLLAB_MAX_ACTIVE_CHANNELS) {
        reply(false, undefined, "TOO_MANY_CHANNELS", "Active collaboration channel limit reached");
        return;
      }
      const wsUrl = resolveCollabWebSocketUrl(channelPath, opts.currentOrigin);
      if (!wsUrl) {
        reply(false, undefined, "INVALID_CHANNEL_URL", "Invalid collaboration channel URL");
        return;
      }
      const wsFactory =
        opts.createWebSocket ??
        (typeof WebSocket !== "undefined"
          ? (u: string) => new WebSocket(u) as unknown as IframeRpcWebSocketLike
          : null);
      if (!wsFactory) {
        reply(false, undefined, "WS_UNAVAILABLE", "Host WebSocket runtime is unavailable");
        return;
      }
      let ws: IframeRpcWebSocketLike;
      try {
        ws = wsFactory(wsUrl);
      } catch {
        reply(false, undefined, "WS_CONNECT_FAILED", "Failed to open collaboration WebSocket");
        return;
      }
      ws.binaryType = "arraybuffer";
      const channelId = collab.nextId();
      collab.sockets.set(channelId, { ws, encoding });

      ws.onopen = () => {
        collab.emitEvent({ channelId, type: "open" });
      };
      ws.onmessage = (ev) => {
        if (!collab.sockets.has(channelId)) return;
        const payload = ev.data;
        if (typeof payload === "string") {
          const byteLen = new TextEncoder().encode(payload).byteLength;
          if (byteLen > COLLAB_MAX_FRAME_BYTES) {
            collab.emitEvent({
              channelId,
              type: "error",
              error: "FRAME_TOO_LARGE",
              message: "Inbound collaboration frame exceeds 2 MiB limit",
            });
            return;
          }
          collab.emitEvent({ channelId, type: "frame", encoding: "text", data: payload });
          return;
        }
        let bytes: Uint8Array | null = null;
        if (payload instanceof Uint8Array) {
          bytes = payload;
        } else if (payload instanceof ArrayBuffer) {
          bytes = new Uint8Array(payload);
        } else if (ArrayBuffer.isView(payload)) {
          bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
        }
        if (!bytes) return;
        if (bytes.byteLength > COLLAB_MAX_FRAME_BYTES) {
          collab.emitEvent({
            channelId,
            type: "error",
            error: "FRAME_TOO_LARGE",
            message: "Inbound collaboration frame exceeds 2 MiB limit",
          });
          return;
        }
        if (encoding === "base64") {
          const b64 = encodeBytesBase64(bytes);
          collab.emitEvent({
            channelId,
            type: "frame",
            encoding: "base64",
            data: b64,
            base64: b64,
          });
        } else {
          collab.emitEvent({ channelId, type: "frame", encoding: "binary", data: bytes });
        }
      };
      ws.onerror = () => {
        if (!collab.sockets.has(channelId)) return;
        collab.emitEvent({
          channelId,
          type: "error",
          error: "WS_ERROR",
          message: "Collaboration channel transport error",
        });
      };
      ws.onclose = (ev) => {
        collab.sockets.delete(channelId);
        collab.emitEvent({
          channelId,
          type: "close",
          code: typeof ev?.code === "number" ? ev.code : 1000,
          reason: typeof ev?.reason === "string" ? ev.reason : "",
          wasClean: Boolean(ev?.wasClean),
        });
      };

      reply(true, {
        channelId,
        ...(meta?.roomId ? { roomId: meta.roomId } : {}),
        ...(meta?.role ? { role: meta.role } : {}),
        maxFrameBytes: COLLAB_MAX_FRAME_BYTES,
      });
    };

    if (explicitTarget !== undefined && explicitTarget !== null && explicitTarget !== "") {
      const safePath = validateCollabChannelTarget(explicitTarget);
      if (!safePath) {
        reply(
          false,
          undefined,
          "INVALID_CHANNEL_URL",
          "Collaboration channel target must be a valid host collab ticket or /api/v1/ext/collab-channel/<ticket> path",
        );
        return rpcReject("invalid_channel_url");
      }
      openSocketForTarget(safePath);
      return RPC_ACCEPTED;
    }

    if (typeof opts.onRequestCollabTicket !== "function") {
      reply(false, undefined, "COLLAB_UNAVAILABLE", "Collaboration ticket provider is unavailable");
      return rpcReject("collab_unavailable");
    }
    const rawRole = typeof params.role === "string" ? params.role.trim().toLowerCase() : "auto";
    if (rawRole !== "" && rawRole !== "auto" && rawRole !== "editor" && rawRole !== "viewer") {
      reply(false, undefined, "INVALID_ROLE", "role must be editor, viewer, or auto");
      return rpcReject("invalid_role");
    }
    const role = (rawRole || "auto") as "auto" | "editor" | "viewer";
    if (role === "editor" && opts.file && !opts.file.canWrite) {
      reply(false, undefined, "FORBIDDEN", "Write permission is required for editor collab role");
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
      const ticketRes = opts.onRequestCollabTicket({
        role,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      });
      const afterTicket = (resolved: unknown) => {
        const sanitized = sanitizeCollabTicketResult(resolved);
        if (!sanitized || typeof sanitized.channel_url !== "string") {
          reply(false, undefined, "COLLAB_TICKET_INVALID", "Invalid collaboration ticket response");
          return;
        }
        openSocketForTarget(sanitized.channel_url, {
          roomId: typeof sanitized.room_id === "string" ? sanitized.room_id : undefined,
          role: typeof sanitized.role === "string" ? sanitized.role : undefined,
        });
      };
      if (ticketRes && typeof (ticketRes as Promise<unknown>).then === "function") {
        void (ticketRes as Promise<unknown>).then(afterTicket, () =>
          reply(false, undefined, "COLLAB_TICKET_FAILED", "Failed to issue collaboration ticket"),
        );
      } else {
        afterTicket(ticketRes);
      }
      return RPC_ACCEPTED;
    } catch {
      reply(false, undefined, "COLLAB_TICKET_FAILED", "Failed to issue collaboration ticket");
      return rpcReject("collab_ticket_failed");
    }
  }

  if (msg.method === "collab_channel_send") {
    if (!channelControls?.allowApiProxy || !channelControls.collab) {
      reply(
        false,
        undefined,
        "COLLAB_PORT_REQUIRED",
        "collab_channel_send requires a bound MessageChannel port",
      );
      return rpcReject("collab_port_required");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const channelId =
      typeof params?.channelId === "string"
        ? params.channelId.trim()
        : typeof params?.channel_id === "string"
          ? params.channel_id.trim()
          : "";
    const entry = channelId ? channelControls.collab.sockets.get(channelId) : undefined;
    if (!entry) {
      reply(false, undefined, "CHANNEL_NOT_FOUND", "Unknown collaboration channelId");
      return rpcReject("channel_not_found");
    }
    if (entry.ws.readyState !== 1) {
      reply(false, undefined, "CHANNEL_NOT_OPEN", "Collaboration WebSocket is not open");
      return rpcReject("channel_not_open");
    }

    let outbound: Uint8Array | string | null = null;
    let byteLength = 0;
    const rawBase64 = typeof params?.base64 === "string" ? params.base64 : undefined;
    const rawData = params?.data;
    const rawEnc = typeof params?.encoding === "string" ? params.encoding.toLowerCase() : "";

    if (rawData instanceof Uint8Array) {
      byteLength = rawData.byteLength;
      outbound = rawData;
    } else if (rawData instanceof ArrayBuffer) {
      byteLength = rawData.byteLength;
      outbound = new Uint8Array(rawData);
    } else if (ArrayBuffer.isView(rawData)) {
      byteLength = rawData.byteLength;
      outbound = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    } else if (rawBase64 !== undefined || (typeof rawData === "string" && rawEnc === "base64")) {
      const srcB64 = rawBase64 ?? (rawData as string);
      if (Math.ceil((srcB64.trim().length * 3) / 4) > COLLAB_MAX_FRAME_BYTES + 4) {
        reply(
          false,
          undefined,
          "FRAME_TOO_LARGE",
          `Collaboration frame exceeds ${COLLAB_MAX_FRAME_BYTES} byte limit`,
        );
        return rpcReject("frame_too_large");
      }
      const decoded = decodeBase64ToBytes(srcB64);
      if (!decoded) {
        reply(false, undefined, "INVALID_FRAME", "Invalid base64 collaboration frame");
        return rpcReject("invalid_frame");
      }
      byteLength = decoded.byteLength;
      outbound = decoded;
    } else if (typeof rawData === "string") {
      byteLength = new TextEncoder().encode(rawData).byteLength;
      outbound = rawData;
    }

    if (outbound === null) {
      reply(
        false,
        undefined,
        "INVALID_FRAME",
        "Frame payload (Uint8Array, base64, or string) is required",
      );
      return rpcReject("invalid_frame");
    }
    if (byteLength > COLLAB_MAX_FRAME_BYTES) {
      reply(
        false,
        undefined,
        "FRAME_TOO_LARGE",
        `Collaboration frame exceeds ${COLLAB_MAX_FRAME_BYTES} byte limit`,
      );
      return rpcReject("frame_too_large");
    }

    try {
      entry.ws.send(outbound);
      reply(true, { sent: true, byteLength });
      return RPC_ACCEPTED;
    } catch {
      reply(false, undefined, "WS_SEND_FAILED", "Failed to send collaboration frame");
      return rpcReject("ws_send_failed");
    }
  }

  if (msg.method === "collab_channel_close") {
    if (!channelControls?.allowApiProxy || !channelControls.collab) {
      reply(
        false,
        undefined,
        "COLLAB_PORT_REQUIRED",
        "collab_channel_close requires a bound MessageChannel port",
      );
      return rpcReject("collab_port_required");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const channelId =
      typeof params?.channelId === "string"
        ? params.channelId.trim()
        : typeof params?.channel_id === "string"
          ? params.channel_id.trim()
          : "";
    const entry = channelId ? channelControls.collab.sockets.get(channelId) : undefined;
    if (!entry) {
      reply(false, undefined, "CHANNEL_NOT_FOUND", "Unknown collaboration channelId");
      return rpcReject("channel_not_found");
    }
    const rawCode = typeof params?.code === "number" ? Math.trunc(params.code) : 1000;
    const safeCode = rawCode === 1000 || (rawCode >= 3000 && rawCode <= 4999) ? rawCode : 1000;
    const safeReason =
      typeof params?.reason === "string" ? params.reason.trim().slice(0, 120) : "closed by client";

    channelControls.collab.sockets.delete(channelId);
    entry.ws.onopen = null;
    entry.ws.onmessage = null;
    entry.ws.onerror = null;
    entry.ws.onclose = null;
    try {
      entry.ws.close(safeCode, safeReason);
    } catch {
      // Ignore close errors
    }
    reply(true, { closed: true, channelId });
    return RPC_ACCEPTED;
  }

  if (msg.method === "vfs_stream_upload") {
    if (!channelControls?.allowApiProxy) {
      reply(
        false,
        undefined,
        "API_PROXY_PORT_REQUIRED",
        "vfs_stream_upload requires a bound MessageChannel port",
      );
      return rpcReject("api_proxy_port_required");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    if (!params) {
      reply(false, undefined, "INVALID_PARAMS", "vfs_stream_upload params object is required");
      return rpcReject("invalid_params");
    }
    const targetPath = validateVfsStreamTicketTarget(
      params.ticketUrl ??
        params.ticket_url ??
        params.streamUrl ??
        params.stream_url ??
        params.ticket,
    );
    if (!targetPath) {
      reply(
        false,
        undefined,
        "INVALID_VFS_TICKET",
        "Target must be a valid scoped VFS stream ticket or /api/v1/ext/vfs-stream/<ticket> path",
      );
      return rpcReject("invalid_vfs_ticket");
    }

    let uploadBody: Blob | Uint8Array | null = null;
    let byteLength = 0;
    const rawData = params.data;
    const rawB64 = typeof params.base64 === "string" ? params.base64 : undefined;
    if (typeof Blob !== "undefined" && rawData instanceof Blob) {
      byteLength = rawData.size;
      uploadBody = rawData;
    } else if (rawData instanceof Uint8Array) {
      byteLength = rawData.byteLength;
      uploadBody = rawData;
    } else if (rawData instanceof ArrayBuffer) {
      byteLength = rawData.byteLength;
      uploadBody = new Uint8Array(rawData);
    } else if (ArrayBuffer.isView(rawData)) {
      byteLength = rawData.byteLength;
      uploadBody = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    } else if (rawB64 !== undefined) {
      const decoded = decodeBase64ToBytesWithLimit(rawB64, VFS_STREAM_MAX_UPLOAD_BYTES);
      if (!decoded) {
        reply(false, undefined, "INVALID_BODY", "Invalid or oversized base64 binary payload");
        return rpcReject("invalid_body");
      }
      byteLength = decoded.byteLength;
      uploadBody = decoded;
    }
    if (!uploadBody) {
      reply(
        false,
        undefined,
        "INVALID_BODY",
        "Binary data (Uint8Array, ArrayBuffer, Blob, or base64) is required",
      );
      return rpcReject("invalid_body");
    }
    if (byteLength > VFS_STREAM_MAX_UPLOAD_BYTES) {
      reply(false, undefined, "PAYLOAD_TOO_LARGE", "VFS stream upload exceeds 64 MiB limit");
      return rpcReject("payload_too_large");
    }

    const fetcher =
      opts.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetcher) {
      reply(false, undefined, "PROXY_UNAVAILABLE", "Host fetch is unavailable");
      return rpcReject("proxy_unavailable");
    }

    const headers: Record<string, string> = {};
    if (
      typeof params.contentType === "string" &&
      params.contentType.trim() &&
      !/[\r\n\0]/.test(params.contentType)
    ) {
      headers["Content-Type"] = params.contentType.trim();
    }
    if (
      typeof params.ifMatch === "string" &&
      params.ifMatch.trim() &&
      !/[\r\n\0]/.test(params.ifMatch)
    ) {
      headers["If-Match"] = params.ifMatch.trim();
    }
    if (
      typeof params.expectedSha256 === "string" &&
      /^[0-9a-fA-F]{64}$/.test(params.expectedSha256.trim())
    ) {
      headers["X-Expected-SHA256"] = params.expectedSha256.trim().toLowerCase();
    }

    const fetchBody: BodyInit =
      uploadBody instanceof Uint8Array
        ? new Uint8Array(uploadBody).buffer
        : (uploadBody as BodyInit);

    void Promise.resolve()
      .then(() =>
        fetcher(targetPath, {
          method: "PUT",
          headers,
          body: fetchBody,
          credentials: "same-origin",
          redirect: "manual",
          ...(channelControls.signal ? { signal: channelControls.signal } : {}),
        }),
      )
      .then(async (res) => {
        if (channelControls.isActive && !channelControls.isActive()) return;
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          reply(false, undefined, "REDIRECT_FORBIDDEN", "VFS stream endpoint must not redirect");
          return;
        }
        const safeHeaders = sanitizeApiProxyResponseHeaders(res.headers);
        const contentType = safeHeaders["content-type"] ?? "";
        let responseBody: unknown = null;
        const text = await res.text();
        if (text.length > 0) {
          if (contentType.toLowerCase().includes("json")) {
            try {
              responseBody = JSON.parse(text);
            } catch {
              responseBody = text;
            }
          } else {
            responseBody = text;
          }
        }
        reply(true, {
          status: res.status,
          ok: res.ok,
          byteLength,
          headers: safeHeaders,
          body: responseBody,
        });
      })
      .catch(() => {
        reply(false, undefined, "VFS_STREAM_UPLOAD_FAILED", "Host VFS stream upload failed");
      });
    return RPC_ACCEPTED;
  }

  if (msg.method === "vfs_stream_blob") {
    if (!channelControls?.allowApiProxy) {
      reply(
        false,
        undefined,
        "API_PROXY_PORT_REQUIRED",
        "vfs_stream_blob requires a bound MessageChannel port",
      );
      return rpcReject("api_proxy_port_required");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    if (!params) {
      reply(false, undefined, "INVALID_PARAMS", "vfs_stream_blob params object is required");
      return rpcReject("invalid_params");
    }
    const targetPath = validateVfsStreamTicketTarget(
      params.ticketUrl ??
        params.ticket_url ??
        params.streamUrl ??
        params.stream_url ??
        params.ticket,
    );
    if (!targetPath) {
      reply(
        false,
        undefined,
        "INVALID_VFS_TICKET",
        "Target must be a valid scoped VFS stream ticket or /api/v1/ext/vfs-stream/<ticket> path",
      );
      return rpcReject("invalid_vfs_ticket");
    }

    const fetcher =
      opts.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetcher) {
      reply(false, undefined, "PROXY_UNAVAILABLE", "Host fetch is unavailable");
      return rpcReject("proxy_unavailable");
    }

    const headers: Record<string, string> = {};
    if (
      typeof params.range === "string" &&
      /^bytes=\d*-\d*$/.test(params.range.trim()) &&
      params.range.trim() !== "bytes=-"
    ) {
      headers["Range"] = params.range.trim();
    }

    void Promise.resolve()
      .then(() =>
        fetcher(targetPath, {
          method: "GET",
          headers,
          credentials: "same-origin",
          redirect: "manual",
          ...(channelControls.signal ? { signal: channelControls.signal } : {}),
        }),
      )
      .then(async (res) => {
        if (channelControls.isActive && !channelControls.isActive()) return;
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          reply(false, undefined, "REDIRECT_FORBIDDEN", "VFS stream endpoint must not redirect");
          return;
        }
        const safeHeaders = sanitizeApiProxyResponseHeaders(res.headers);
        const contentType = safeHeaders["content-type"] ?? "application/octet-stream";
        const buf = await res.arrayBuffer();
        if (buf.byteLength > VFS_STREAM_MAX_UPLOAD_BYTES) {
          reply(false, undefined, "PAYLOAD_TOO_LARGE", "VFS stream blob exceeds 64 MiB limit");
          return;
        }
        reply(true, {
          status: res.status,
          ok: res.ok,
          contentType,
          byteLength: buf.byteLength,
          headers: safeHeaders,
          data: buf,
        });
      })
      .catch(() => {
        reply(false, undefined, "VFS_STREAM_FETCH_FAILED", "Host VFS stream read failed");
      });
    return RPC_ACCEPTED;
  }

  if (msg.method === "api_stream_open") {
    if (!channelControls?.allowApiProxy || !channelControls.streams) {
      reply(
        false,
        undefined,
        "API_PROXY_PORT_REQUIRED",
        "api_stream_open requires a bound MessageChannel port",
      );
      return rpcReject("api_proxy_port_required");
    }
    const streams = channelControls.streams;
    if (streams.controllers.size >= API_STREAM_MAX_ACTIVE) {
      reply(
        false,
        undefined,
        "TOO_MANY_STREAMS",
        `Maximum of ${API_STREAM_MAX_ACTIVE} concurrent API streams exceeded`,
      );
      return rpcReject("too_many_streams");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    if (!params) {
      reply(false, undefined, "INVALID_PARAMS", "api_stream_open params object is required");
      return rpcReject("invalid_params");
    }
    const method =
      typeof params.method === "string" && params.method.trim()
        ? params.method.trim().toUpperCase()
        : "GET";
    if (method !== "GET" && method !== "POST") {
      reply(false, undefined, "INVALID_METHOD", `HTTP stream method ${method} is not allowed`);
      return rpcReject("invalid_method");
    }
    const validated = validateApiProxyTarget(params.path, opts.boundPluginSlug, params.query);
    if (!validated.ok) {
      reply(false, undefined, validated.code, validated.message);
      return rpcReject(validated.code.toLowerCase());
    }

    const reqHeaders = sanitizeApiProxyRequestHeaders(params.headers);
    let serializedBody: string | undefined;
    if (params.body !== undefined && params.body !== null) {
      if (method === "GET") {
        reply(false, undefined, "INVALID_BODY", "GET streams must not carry a body");
        return rpcReject("invalid_body");
      }
      if (typeof params.body === "string") {
        serializedBody = params.body;
      } else {
        try {
          serializedBody = JSON.stringify(params.body);
        } catch {
          reply(false, undefined, "INVALID_BODY", "Stream request body could not be serialized");
          return rpcReject("invalid_body");
        }
        const hasContentType = Object.keys(reqHeaders).some(
          (k) => k.toLowerCase() === "content-type",
        );
        if (!hasContentType) {
          reqHeaders["Content-Type"] = "application/json";
        }
      }
      if (serializedBody.length > MAX_API_PROXY_BODY_BYTES) {
        reply(false, undefined, "PAYLOAD_TOO_LARGE", "Stream request body exceeds size limit");
        return rpcReject("payload_too_large");
      }
    }

    const fetcher =
      opts.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetcher) {
      reply(false, undefined, "PROXY_UNAVAILABLE", "Host fetch is unavailable");
      return rpcReject("proxy_unavailable");
    }

    const encoding: "text" | "binary" = params.encoding === "binary" ? "binary" : "text";
    const streamCtrl = new AbortController();
    const streamId = streams.nextId();
    streams.controllers.set(streamId, streamCtrl);
    const parentSignal = channelControls.signal;
    const onParentAbort = () => {
      try {
        streamCtrl.abort();
      } catch {
        // Ignore abort errors
      }
    };
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    void Promise.resolve()
      .then(() =>
        fetcher(validated.targetUrl, {
          method,
          headers: reqHeaders,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          credentials: "same-origin",
          redirect: "manual",
          signal: streamCtrl.signal,
        }),
      )
      .then(async (res) => {
        if (channelControls.isActive && !channelControls.isActive()) {
          streams.controllers.delete(streamId);
          parentSignal?.removeEventListener("abort", onParentAbort);
          return;
        }
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          streams.controllers.delete(streamId);
          parentSignal?.removeEventListener("abort", onParentAbort);
          reply(false, undefined, "REDIRECT_FORBIDDEN", "Streamed endpoints must not redirect");
          return;
        }
        const safeHeaders = sanitizeApiProxyResponseHeaders(res.headers);
        const contentType = safeHeaders["content-type"] ?? "";
        reply(true, {
          streamId,
          status: res.status,
          ok: res.ok,
          headers: safeHeaders,
          contentType,
        });
        streams.emitEvent({
          streamId,
          type: "open",
          status: res.status,
          ok: res.ok,
          contentType,
        });

        if (!res.body || typeof res.body.getReader !== "function") {
          const fallbackText = await res.text();
          if (fallbackText.length > 0 && streams.controllers.has(streamId)) {
            streams.emitEvent({ streamId, type: "chunk", encoding: "text", data: fallbackText });
          }
          streams.controllers.delete(streamId);
          parentSignal?.removeEventListener("abort", onParentAbort);
          streams.emitEvent({ streamId, type: "end" });
          return;
        }

        const reader = res.body.getReader();
        const decoder = encoding === "text" ? new TextDecoder() : null;
        try {
          while (streams.controllers.has(streamId)) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (decoder) {
              const chunkText = decoder.decode(value, { stream: true });
              if (chunkText) {
                streams.emitEvent({ streamId, type: "chunk", encoding: "text", data: chunkText });
              }
            } else {
              streams.emitEvent({ streamId, type: "chunk", encoding: "binary", data: value });
            }
          }
          if (decoder && streams.controllers.has(streamId)) {
            const tail = decoder.decode();
            if (tail) {
              streams.emitEvent({ streamId, type: "chunk", encoding: "text", data: tail });
            }
          }
          if (streams.controllers.delete(streamId)) {
            streams.emitEvent({ streamId, type: "end" });
          }
        } catch {
          const wasActive = streams.controllers.delete(streamId);
          if (wasActive && !streamCtrl.signal.aborted) {
            streams.emitEvent({
              streamId,
              type: "error",
              error: "STREAM_READ_FAILED",
              message: "API stream read interrupted",
            });
          }
        } finally {
          parentSignal?.removeEventListener("abort", onParentAbort);
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors
          }
        }
      })
      .catch(() => {
        const wasActive = streams.controllers.delete(streamId);
        parentSignal?.removeEventListener("abort", onParentAbort);
        if (wasActive && !streamCtrl.signal.aborted) {
          reply(false, undefined, "PROXY_FETCH_FAILED", "Host stream request failed");
        }
      });
    return RPC_ACCEPTED;
  }

  if (msg.method === "api_stream_abort") {
    if (!channelControls?.allowApiProxy || !channelControls.streams) {
      reply(
        false,
        undefined,
        "API_PROXY_PORT_REQUIRED",
        "api_stream_abort requires a bound MessageChannel port",
      );
      return rpcReject("api_proxy_port_required");
    }
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const streamId =
      typeof params?.streamId === "string"
        ? params.streamId.trim()
        : typeof params?.stream_id === "string"
          ? params.stream_id.trim()
          : "";
    const ctrl = streamId ? channelControls.streams.controllers.get(streamId) : undefined;
    if (!ctrl) {
      reply(false, undefined, "STREAM_NOT_FOUND", "Unknown or already closed streamId");
      return rpcReject("stream_not_found");
    }
    channelControls.streams.controllers.delete(streamId);
    try {
      ctrl.abort();
    } catch {
      // Ignore abort errors
    }
    reply(true, { aborted: true, streamId });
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

  if (isDesktopAudioRpcMethod(msg.method)) {
    return handleDesktopAudioRpcMethod(msg.method, msg.params, opts, reply, {
      allowApiProxy: Boolean(channelControls?.allowApiProxy),
      desktopAudio: channelControls?.desktopAudio,
    });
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
  channelControls?: {
    readonly isActive?: () => boolean;
    readonly signal?: AbortSignal;
    readonly collab?: CollabChannelRegistry;
    readonly streams?: ApiStreamRegistry;
    readonly desktopAudio?: DesktopAudioChannelRegistry;
  },
): IframeRpcDispatchResult {
  if (!port) {
    return rpcReject("port_detached");
  }
  return handleIframeRpcPayload(
    data,
    opts,
    (payload) => {
      port.postMessage(payload);
    },
    {
      allowApiProxy: true,
      isActive: channelControls?.isActive,
      signal: channelControls?.signal,
      collab: channelControls?.collab,
      streams: channelControls?.streams,
      desktopAudio: channelControls?.desktopAudio,
    },
  );
}

/**
 * Creates a per-mount `MessageChannel` RPC host for a sandboxed L2/L3 iframe.
 * Transfers `port2` at most once on initial load, processes RPC strictly on `port1.onmessage`,
 * and immediately tears down the port (and aborts any in-flight `api_proxy` requests and
 * active `collab_channel` WebSockets) on any subsequent load (navigation/reload) or unmount.
 */
export function createIframeRpcChannelHost(
  opts: IframeRpcChannelHostOptions,
): IframeRpcChannelHost {
  let state: "pending" | "bound" | "closed" = "pending";
  let activePort: IframeRpcMessagePortLike | null = null;
  let activeAbort: AbortController | null = null;
  let activeCollab: CollabChannelRegistry | null = null;
  let activeStreams: ApiStreamRegistry | null = null;
  let activeDesktopAudio: DesktopAudioChannelRegistry | null = null;

  const dispose = () => {
    state = "closed";
    if (activeStreams) {
      activeStreams.abortAll();
      activeStreams = null;
    }
    if (activeDesktopAudio) {
      activeDesktopAudio.dispose();
      activeDesktopAudio = null;
    }
    if (activeCollab) {
      activeCollab.closeAll();
      activeCollab = null;
    }
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        // Ignore abort errors
      }
      activeAbort = null;
    }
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
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const collab = createCollabChannelRegistry(
        () => activePort,
        () => state === "bound" && activePort === port1,
      );
      const streams = createApiStreamRegistry(
        () => activePort,
        () => state === "bound" && activePort === port1,
      );
      const desktopAudio = createDesktopAudioChannelRegistry(
        IFRAME_RPC_CHANNEL,
        () => activePort,
        () => state === "bound" && activePort === port1,
      );
      activePort = port1;
      activeAbort = controller;
      activeCollab = collab;
      activeStreams = streams;
      activeDesktopAudio = desktopAudio;
      state = "bound";
      port1.onmessage = (event) => {
        if (state !== "bound" || activePort !== port1) return;
        const result = dispatchIframeRpcPortMessage(event.data, port1, opts.getContext(), {
          isActive: () => state === "bound" && activePort === port1,
          signal: controller?.signal,
          collab,
          streams,
          desktopAudio,
        });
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
    pushThemeState(theme?: IframeThemeStateSnapshot): boolean {
      if (state !== "bound" || !activePort) {
        return false;
      }
      const ctx = opts.getContext();
      const snapshot =
        theme ??
        (typeof ctx.getThemeState === "function" ? ctx.getThemeState() : readHostThemeState());
      try {
        activePort.postMessage({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          event: IFRAME_RPC_THEME_EVENT,
          params: snapshot,
        });
        return true;
      } catch {
        return false;
      }
    },
    pushRouteState(route?: IframeRouteStateSnapshot): boolean {
      if (state !== "bound" || !activePort) {
        return false;
      }
      const snapshot = route ?? buildRouteStateSnapshot(opts.getContext());
      try {
        activePort.postMessage({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          event: IFRAME_RPC_ROUTE_EVENT,
          params: snapshot,
        });
        return true;
      } catch {
        return false;
      }
    },
    pushLocaleState(locale?: string): boolean {
      if (state !== "bound" || !activePort) {
        return false;
      }
      const effectiveLocale = (locale ?? opts.getContext().locale ?? "en").trim() || "en";
      try {
        activePort.postMessage({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          event: IFRAME_RPC_LOCALE_EVENT,
          params: { locale: effectiveLocale },
        });
        return true;
      } catch {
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

  return handleIframeRpcPayload(
    event.data,
    opts,
    (payload) => {
      opts.iframeWindow?.postMessage(payload, event.origin);
    },
    { allowApiProxy: false },
  );
}
