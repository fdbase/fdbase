/**
 * FDBase Releases & Registry Static Control Plane Worker (fdbase.com/releases/* & fdbase.com/registry/*)
 *
 * Completely decoupled from `site/` Vite SPA (`not_found_handling: single-page-application`):
 * - Serves signed release manifests (`manifest.json`, `manifest.json.sig`), Atom feeds,
 *   desktop (`fdbase/desktop`) `latest*.yml` / `.blockmap` differential files, tarballs,
 *   `.fdbpkg` bundles, signed ecosystem registry feeds (`registry/index.json`, `registry/index.json.sig`,
 *   `registry/public.key`), and immutable content-addressed registry snapshots
 *   (`registry/snapshots/<sha256>/index.json`, `.sig`, `envelope.json`, `envelope.json.sig`) from R2.
 * - Never falls back to SPA `index.html`: missing objects strictly return `404` JSON.
 * - Supports `ETag` / `If-None-Match` (`304 Not Modified`) and HTTP `Range` (`206 Partial Content`)
 *   for Electron `.blockmap` differential updates and resumable tarball downloads.
 * - Zero telemetry: never logs or persists caller identity, instance IDs, or version headers.
 */

export interface R2HTTPMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

export interface R2Range {
  offset?: number;
  length?: number;
  suffix?: number;
}

export interface R2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
  uploadedBefore?: Date;
  uploadedAfter?: Date;
}

export interface R2GetOptions {
  onlyIf?: R2Conditional | Headers;
  range?: R2Range | Headers;
}

export interface R2Object {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata;
  range?: R2Range;
  writeHttpMetadata(headers: Headers): void;
}

export interface R2ObjectBody extends R2Object {
  body: ReadableStream<Uint8Array>;
  bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface R2Bucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null>;
}

export interface Env {
  RELEASES_BUCKET: R2Bucket;
  RELEASES_PREFIX?: string;
  REGISTRY_PREFIX?: string;
  DEFAULT_CACHE_MAX_AGE?: string;
}

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ENCODED_PATH_SEP_RE = /%(?:2f|5c)/i;
const ALLOWED_REGISTRY_SNAPSHOT_FILES = new Set([
  "index.json",
  "index.json.sig",
  "envelope.json",
  "envelope.json.sig",
  "index.envelope.json",
  "index.json.envelope",
]);
const IMMUTABLE_REGISTRY_SNAPSHOT_PATTERN =
  /^registry\/snapshots\/[0-9a-f]{64}\/(?:index\.json(?:\.sig)?|envelope\.json(?:\.sig)?|index\.envelope\.json|index\.json\.envelope)$/;
const VERSIONED_RELEASE_KEY_PATTERN = /^(?:releases\/)?v\d+\.\d+\.\d+\/.+$/;
const IMMUTABLE_BLOCKMAP_PATTERN = /(?:^|\/)[^/]+\.blockmap$/;

const MUTABLE_CONTROL_PLANE_PATTERNS: RegExp[] = [
  /^manifest\.json(?:\.sig)?$/,
  /^public\.key$/,
  /^registry\/index\.json(?:\.sig)?$/,
  /^registry\/(?:public\.key|registry-public-key\.pem)$/,
  /^atom\.xml$/,
  /^security-atom\.xml$/,
  /^desktop\/[^/]+\/latest(?:-[^/]+)?\.yml$/,
  /^desktop\/[^/]+\/beta(?:-[^/]+)?\.yml$/,
  /^desktop\/[^/]+\/alpha(?:-[^/]+)?\.yml$/,
];

const CORS_EXPOSE_HEADERS = "ETag, Content-Length, Content-Range, X-FDBase-Releases-Origin";

function jsonResponse(body: Record<string, unknown>, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function validateRelativeKey(rawKey: string): { segments: string[] } | { error: string } {
  if (!rawKey || rawKey.startsWith("/") || rawKey.includes("\\") || rawKey.includes("\0")) {
    return { error: "invalid_key" };
  }

  const segments = rawKey.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || /[\x00-\x1f\x7f]/.test(seg)) {
      return { error: "path_traversal_rejected" };
    }
  }
  return { segments };
}

export function normalizeObjectKey(
  pathname: string,
  releasesPrefix: string = "/releases",
  registryPrefix: string = "/registry",
): { key: string } | { error: string } {
  const cleanReleases = releasesPrefix.replace(/\/+$/, "") || "/releases";
  const cleanRegistry = registryPrefix.replace(/\/+$/, "") || "/registry";

  if (pathname === cleanReleases || pathname === `${cleanReleases}/`) {
    return { key: "manifest.json" };
  }
  if (pathname.startsWith(`${cleanReleases}/`)) {
    const encodedSuffix = pathname.slice(cleanReleases.length + 1);
    if (ENCODED_PATH_SEP_RE.test(encodedSuffix)) {
      return { error: "path_traversal_rejected" };
    }
    let rawKey: string;
    try {
      rawKey = decodeURIComponent(encodedSuffix);
    } catch {
      return { error: "malformed_uri_encoding" };
    }
    const validated = validateRelativeKey(rawKey);
    if ("error" in validated) return validated;
    return { key: validated.segments.join("/") };
  }

  if (pathname === cleanRegistry || pathname === `${cleanRegistry}/`) {
    return { key: "registry/index.json" };
  }
  if (pathname.startsWith(`${cleanRegistry}/`)) {
    const encodedSuffix = pathname.slice(cleanRegistry.length + 1);
    if (ENCODED_PATH_SEP_RE.test(encodedSuffix)) {
      return { error: "path_traversal_rejected" };
    }
    let rawKey: string;
    try {
      rawKey = decodeURIComponent(encodedSuffix);
    } catch {
      return { error: "malformed_uri_encoding" };
    }
    const validated = validateRelativeKey(rawKey);
    if ("error" in validated) return validated;
    if (validated.segments[0] === "snapshots") {
      if (
        validated.segments.length !== 3 ||
        !SHA256_HEX_RE.test(validated.segments[1]) ||
        !ALLOWED_REGISTRY_SNAPSHOT_FILES.has(validated.segments[2])
      ) {
        return { error: "invalid_snapshot_path" };
      }
      return { key: `registry/snapshots/${validated.segments[1]}/${validated.segments[2]}` };
    }
    return { key: `registry/${validated.segments.join("/")}` };
  }

  return { error: "invalid_prefix" };
}

export function inferContentType(key: string): string {
  const lower = key.toLowerCase();
  if (
    lower.endsWith(".sig") ||
    lower.endsWith(".key") ||
    lower.endsWith(".pem") ||
    lower.endsWith("sha256sums") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".asc")
  ) {
    return "text/plain; charset=utf-8";
  }
  if (lower.endsWith(".json") || lower.endsWith(".envelope")) {
    return "application/json; charset=utf-8";
  }
  if (lower.endsWith(".xml")) {
    return "application/atom+xml; charset=utf-8";
  }
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    return "text/yaml; charset=utf-8";
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    return "application/gzip";
  }
  if (lower.endsWith(".tar.zst")) {
    return "application/zstd";
  }
  if (lower.endsWith(".zip")) {
    return "application/zip";
  }
  if (lower.endsWith(".deb")) {
    return "application/vnd.debian.binary-package";
  }
  return "application/octet-stream";
}

export function isImmutableRegistrySnapshotKey(key: string): boolean {
  return IMMUTABLE_REGISTRY_SNAPSHOT_PATTERN.test(key);
}

export function isImmutableAllowlistedKey(key: string): boolean {
  return (
    isImmutableRegistrySnapshotKey(key) ||
    VERSIONED_RELEASE_KEY_PATTERN.test(key) ||
    IMMUTABLE_BLOCKMAP_PATTERN.test(key)
  );
}

export function isMutableControlPlaneKey(key: string): boolean {
  return MUTABLE_CONTROL_PLANE_PATTERNS.some((pattern) => pattern.test(key));
}

export function cacheControlForKey(key: string, defaultMaxAgeSec: number): string {
  // Explicit allowlist only: anything not proven immutable (including future
  // manifests/channel files) falls back to the safe short-lived default.
  if (isImmutableAllowlistedKey(key)) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  return `public, max-age=${defaultMaxAgeSec}, stale-while-revalidate=86400`;
}

function isObjectBody(obj: R2ObjectBody | R2Object): obj is R2ObjectBody {
  return "body" in obj && obj.body !== undefined;
}

function etagMatches(ifNoneMatch: string | null, httpEtag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = httpEtag.replace(/^W\//, "");
  return trimmed.split(",").some((part) => part.trim().replace(/^W\//, "") === target);
}

const DIGITS_ONLY_RE = /^\d+$/;

export function parseSingleByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | "invalid" | null {
  if (!rangeHeader.startsWith("bytes=")) {
    return null;
  }
  const spec = rangeHeader.slice("bytes=".length).trim();
  if (!spec || spec.includes(",")) {
    return null;
  }
  const dash = spec.indexOf("-");
  if (dash < 0) return "invalid";
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (totalSize <= 0) return "invalid";

  if (startStr === "") {
    if (!DIGITS_ONLY_RE.test(endStr)) return "invalid";
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  if (!DIGITS_ONLY_RE.test(startStr)) return "invalid";
  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start >= totalSize) return "invalid";

  if (endStr === "") {
    return { start, end: totalSize - 1 };
  }

  if (!DIGITS_ONLY_RE.test(endStr)) return "invalid";
  const end = Number.parseInt(endStr, 10);
  if (!Number.isFinite(end) || end < start) return "invalid";
  return { start, end: Math.min(end, totalSize - 1) };
}

function ifRangeAllowsRange(
  ifRangeHeader: string | null,
  meta: { httpEtag: string; uploaded: Date },
): boolean {
  if (!ifRangeHeader) return true;
  const trimmed = ifRangeHeader.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('"') || trimmed.startsWith("W/")) {
    // Strong comparison per RFC 9110: weak ETags never satisfy If-Range.
    return !trimmed.startsWith("W/") && trimmed === meta.httpEtag;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return false;
  return Math.floor(meta.uploaded.getTime() / 1000) <= Math.floor(dateMs / 1000);
}

function conditionalHeadersOnly(request: Request): Headers | undefined {
  const conditional = new Headers();
  const ifNoneMatch = request.headers.get("If-None-Match");
  const ifModifiedSince = request.headers.get("If-Modified-Since");
  if (ifNoneMatch) conditional.set("If-None-Match", ifNoneMatch);
  if (ifModifiedSince) conditional.set("If-Modified-Since", ifModifiedSince);
  return ifNoneMatch || ifModifiedSince ? conditional : undefined;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "If-None-Match, If-Modified-Since, Range",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse(
        { error: "method_not_allowed", allowed: ["GET", "HEAD", "OPTIONS"] },
        405,
        { Allow: "GET, HEAD, OPTIONS" },
      );
    }

    const url = new URL(request.url);
    const releasesPrefix = (env.RELEASES_PREFIX || "/releases").replace(/\/+$/, "") || "/releases";
    const registryPrefix = (env.REGISTRY_PREFIX || "/registry").replace(/\/+$/, "") || "/registry";
    const defaultMaxAge = Math.max(30, Number.parseInt(env.DEFAULT_CACHE_MAX_AGE || "300", 10) || 300);

    if (url.pathname === `${releasesPrefix}/healthz` || url.pathname === `${registryPrefix}/healthz`) {
      return jsonResponse({ ok: true, service: "fdbase-releases-worker" }, 200);
    }

    const parsed = normalizeObjectKey(url.pathname, releasesPrefix, registryPrefix);
    if ("error" in parsed) {
      return jsonResponse({ error: parsed.error, path: url.pathname }, 400);
    }
    const key = parsed.key;

    if (method === "HEAD") {
      const headObj = await env.RELEASES_BUCKET.head(key);
      if (!headObj) {
        return jsonResponse({ error: "not_found", key }, 404);
      }

      const headers = new Headers();
      headObj.writeHttpMetadata(headers);
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", inferContentType(key));
      }
      headers.set("ETag", headObj.httpEtag);
      headers.set("Last-Modified", headObj.uploaded.toUTCString());
      headers.set("Content-Length", String(headObj.size));
      headers.set("Accept-Ranges", "bytes");
      headers.set("Cache-Control", cacheControlForKey(key, defaultMaxAge));
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
      headers.set("X-FDBase-Releases-Origin", "r2");

      if (etagMatches(request.headers.get("If-None-Match"), headObj.httpEtag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(null, { status: 200, headers });
    }

    // Handle HTTP Range requests explicitly for Electron `.blockmap` differential updates & resumable downloads.
    const rangeHeader = request.headers.get("Range");
    if (rangeHeader) {
      const meta = await env.RELEASES_BUCKET.head(key);
      if (!meta) {
        return jsonResponse({ error: "not_found", key }, 404);
      }

      const honorRange = ifRangeAllowsRange(request.headers.get("If-Range"), meta);
      if (honorRange) {
        const byteRange = parseSingleByteRange(rangeHeader, meta.size);
        if (byteRange === "invalid") {
          return jsonResponse(
            { error: "range_not_satisfiable", size: meta.size },
            416,
            { "Content-Range": `bytes */${meta.size}` },
          );
        }

        if (byteRange) {
          const length = byteRange.end - byteRange.start + 1;
          const partial = await env.RELEASES_BUCKET.get(key, {
            range: { offset: byteRange.start, length },
          });
          if (!partial || !isObjectBody(partial)) {
            return jsonResponse({ error: "not_found", key }, 404);
          }

          const headers = new Headers();
          partial.writeHttpMetadata(headers);
          if (!headers.has("Content-Type")) {
            headers.set("Content-Type", inferContentType(key));
          }
          headers.set("ETag", partial.httpEtag);
          headers.set("Last-Modified", meta.uploaded.toUTCString());
          headers.set("Accept-Ranges", "bytes");
          headers.set("Content-Range", `bytes ${byteRange.start}-${byteRange.end}/${meta.size}`);
          headers.set("Content-Length", String(length));
          headers.set("Cache-Control", cacheControlForKey(key, defaultMaxAge));
          headers.set("X-Content-Type-Options", "nosniff");
          headers.set("Access-Control-Allow-Origin", "*");
          headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
          headers.set("X-FDBase-Releases-Origin", "r2");

          return new Response(partial.body, { status: 206, headers });
        }
      }
      // If-Range mismatch (or non-rangeable request): fall through and serve full 200 response.
    }

    const obj = await env.RELEASES_BUCKET.get(key, { onlyIf: conditionalHeadersOnly(request) });
    if (!obj) {
      return jsonResponse({ error: "not_found", key }, 404);
    }

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", inferContentType(key));
    }
    headers.set("ETag", obj.httpEtag);
    headers.set("Last-Modified", obj.uploaded.toUTCString());
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", cacheControlForKey(key, defaultMaxAge));
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
    headers.set("X-FDBase-Releases-Origin", "r2");

    if (!isObjectBody(obj) || etagMatches(request.headers.get("If-None-Match"), obj.httpEtag)) {
      if (isObjectBody(obj)) {
        await obj.body.cancel();
      }
      return new Response(null, { status: 304, headers });
    }

    headers.set("Content-Length", String(obj.size));
    return new Response(obj.body, { status: 200, headers });
  },
};
