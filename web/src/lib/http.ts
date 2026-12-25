import { broadcastAuthRevoked, subscribeAuthRevoked } from "./sse-leader.ts";

export interface ValidationErrorItem {
  location?: string;
  message?: string;
  value?: unknown;
}

export class ApiError extends Error {
  status: number;
  readonly code?: string;
  params?: Record<string, unknown>;
  detail?: string;
  readonly validationErrors?: ReadonlyArray<ValidationErrorItem>;

  constructor(
    status: number,
    message: string,
    detail?: string,
    code?: string,
    params?: Record<string, unknown>,
    validationErrors?: ReadonlyArray<ValidationErrorItem>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.params = params;
    this.detail = detail;
    if (validationErrors && validationErrors.length > 0) {
      this.validationErrors = validationErrors;
    }
  }
}

export interface ApprovalRequiredInfo {
  code: "APPROVAL_REQUIRED";
  status?: string;
  approval_id?: string;
  batch_id?: string;
  locked_fields: string[];
  message: string;
}

export class ApprovalRequiredError extends ApiError {
  readonly approvalId?: string;
  readonly batchId?: string;
  readonly lockedFields: ReadonlyArray<string>;
  readonly approvalStatus?: string;

  constructor(info: ApprovalRequiredInfo) {
    super(202, info.message, info.message, "APPROVAL_REQUIRED");
    this.name = "ApprovalRequiredError";
    this.approvalId = info.approval_id;
    this.batchId = info.batch_id;
    this.lockedFields = info.locked_fields;
    this.approvalStatus = info.status;
  }
}

export function parseApprovalRequiredPayload(
  raw: unknown,
  _httpStatus?: number,
): ApprovalRequiredInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const code = typeof obj.code === "string" ? obj.code.trim() : "";
  const status = typeof obj.status === "string" ? obj.status.trim() : "";
  if (code !== "APPROVAL_REQUIRED") return null;
  const lockedFields = Array.isArray(obj.locked_fields)
    ? obj.locked_fields.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  const approvalId =
    typeof obj.approval_id === "string" && obj.approval_id.trim()
      ? obj.approval_id.trim()
      : undefined;
  const batchId =
    typeof obj.batch_id === "string" && obj.batch_id.trim() ? obj.batch_id.trim() : undefined;
  const message =
    (typeof obj.message === "string" && obj.message.trim()) ||
    (typeof obj.detail === "string" && obj.detail.trim()) ||
    "Approval required before changes are applied";
  return {
    code: "APPROVAL_REQUIRED",
    ...(status ? { status } : {}),
    ...(approvalId ? { approval_id: approvalId } : {}),
    ...(batchId ? { batch_id: batchId } : {}),
    locked_fields: lockedFields,
    message,
  };
}

export function isApprovalRequiredError(err: unknown): err is ApprovalRequiredError {
  return (
    err instanceof ApprovalRequiredError ||
    (err instanceof ApiError && (err.status === 202 || err.code === "APPROVAL_REQUIRED"))
  );
}

export function extractErrorMessage(
  status: number,
  rawText: string,
): {
  message: string;
  detail?: string;
  code?: string;
  params?: Record<string, unknown>;
  validationErrors?: ValidationErrorItem[];
} {
  const trimmed = rawText.trim();
  if (!trimmed) return { message: `HTTP ${status}` };
  try {
    const parsed = JSON.parse(trimmed) as {
      ok?: boolean;
      code?: string;
      params?: Record<string, unknown>;
      detail?: string;
      title?: string;
      message?: string;
      error?: string;
      errors?: Array<{ message?: string; location?: string; value?: unknown }>;
    };
    let validationErrors: ValidationErrorItem[] | undefined;
    if (Array.isArray(parsed.errors)) {
      for (const item of parsed.errors) {
        if (!item || typeof item !== "object") continue;
        const loc = typeof item.location === "string" ? item.location.trim() : "";
        const msg = typeof item.message === "string" ? item.message.trim() : "";
        if (!loc && !msg) continue;
        validationErrors ??= [];
        validationErrors.push({
          ...(loc ? { location: loc } : {}),
          ...(msg ? { message: msg } : {}),
          ...(item.value !== undefined ? { value: item.value } : {}),
        });
      }
    }
    const firstErr = validationErrors?.[0]?.message;
    const detail = parsed.detail || firstErr || parsed.message || parsed.error;
    const message = parsed.message || detail || parsed.title || `HTTP ${status}`;
    const code =
      typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : undefined;
    const params =
      parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
        ? parsed.params
        : undefined;
    return {
      message,
      detail,
      code,
      params,
      ...(validationErrors && validationErrors.length > 0 ? { validationErrors } : {}),
    };
  } catch {
    return { message: trimmed };
  }
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
  /** Enable ETag / If-None-Match 304 in-memory caching for GET requests. */
  etag?: boolean;
  /** Broadcast global auth revocation on HTTP 401 (defaults to true for non-auth endpoints). */
  broadcastUnauthorized?: boolean;
  /** Throw structured ApiError on non-2xx responses (defaults to true). */
  throwOnError?: boolean;
}

export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      err instanceof DOMException &&
      err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

export function signalInit(options?: ApiRequestOptions): RequestInit | undefined {
  return options?.signal ? { signal: options.signal } : undefined;
}

interface ETagCacheEntry {
  etag: string;
  value: unknown;
}

const MAX_ETAG_CACHE_ENTRIES = 64;
const MAX_PERSISTENT_ETAG_BYTES = 256 * 1024;
const SESSION_ETAG_STORAGE_PREFIX = "fdbase:etag:v1:";
const PERSISTENT_ETAG_PATHS = new Set<string>([
  "/api/v1/shell/bootstrap",
  "/api/v1/extensions/ui-manifest",
]);
const etagCache = new Map<string, ETagCacheEntry>();
let authRevokedCacheSyncBound = false;
let sharedTextEncoder: TextEncoder | undefined;

function isPersistableEtagUrl(url: string): boolean {
  return PERSISTENT_ETAG_PATHS.has(url);
}

function getSessionStorageSafe(): Storage | null {
  try {
    if (typeof globalThis !== "undefined" && "sessionStorage" in globalThis) {
      return globalThis.sessionStorage ?? null;
    }
  } catch {
    // Ignore restricted storage environments (e.g. sandboxed iframes).
  }
  return null;
}

const LOCALE_STORAGE_KEY = "fdbase-locale";

function getStoredUILocale(): string | undefined {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      const raw = globalThis.localStorage?.getItem(LOCALE_STORAGE_KEY);
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed) return trimmed;
      }
    }
  } catch {
    // Ignore restricted storage environments (e.g. SSR, sandboxed iframes).
  }
  return undefined;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return true;
  }
  return false;
}

function ensureAuthRevokedCacheSync(): void {
  if (authRevokedCacheSyncBound) return;
  authRevokedCacheSyncBound = true;
  subscribeAuthRevoked(() => {
    clearEtagCache();
  });
}

function readSessionEtagEntry(url: string): ETagCacheEntry | undefined {
  if (!isPersistableEtagUrl(url)) return undefined;
  const storage = getSessionStorageSafe();
  if (!storage) return undefined;
  const key = `${SESSION_ETAG_STORAGE_PREFIX}${url}`;
  try {
    const raw = storage.getItem(key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<ETagCacheEntry> | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.etag === "string" &&
      parsed.etag.length > 0 &&
      "value" in parsed
    ) {
      const entry: ETagCacheEntry = { etag: parsed.etag, value: parsed.value };
      setMemoryEtagEntry(url, entry);
      ensureAuthRevokedCacheSync();
      return entry;
    }
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore cleanup errors.
    }
  }
  return undefined;
}

function writeSessionEtagEntry(url: string, entry: ETagCacheEntry): void {
  if (!isPersistableEtagUrl(url)) return;
  const storage = getSessionStorageSafe();
  if (!storage) return;
  const key = `${SESSION_ETAG_STORAGE_PREFIX}${url}`;
  try {
    const serialized = JSON.stringify({ etag: entry.etag, value: entry.value });
    const byteLength =
      typeof TextEncoder !== "undefined"
        ? (sharedTextEncoder ??= new TextEncoder()).encode(serialized).byteLength
        : serialized.length * 2;
    if (byteLength > MAX_PERSISTENT_ETAG_BYTES) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, serialized);
    ensureAuthRevokedCacheSync();
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clearSessionEtagEntries(prefix?: string): void {
  const storage = getSessionStorageSafe();
  if (!storage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k || !k.startsWith(SESSION_ETAG_STORAGE_PREFIX)) continue;
      const urlKey = k.slice(SESSION_ETAG_STORAGE_PREFIX.length);
      if (!prefix || urlKey.startsWith(prefix)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export function clearEtagCache(prefix?: string): void {
  if (!prefix) {
    etagCache.clear();
    clearSessionEtagEntries();
    return;
  }
  for (const key of etagCache.keys()) {
    if (key.startsWith(prefix)) {
      etagCache.delete(key);
    }
  }
  clearSessionEtagEntries(prefix);
}

function setMemoryEtagEntry(key: string, entry: ETagCacheEntry): void {
  if (etagCache.has(key)) {
    etagCache.delete(key);
  } else if (etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
    const oldest = etagCache.keys().next().value;
    if (oldest !== undefined) etagCache.delete(oldest);
  }
  etagCache.set(key, entry);
}

function getEtagCacheEntry(url: string): ETagCacheEntry | undefined {
  const mem = etagCache.get(url);
  if (mem !== undefined) return mem;
  return readSessionEtagEntry(url);
}

function setEtagCacheEntry(key: string, entry: ETagCacheEntry): void {
  setMemoryEtagEntry(key, entry);
  writeSessionEtagEntry(key, entry);
}

function shouldBroadcast401(url: string, explicit?: boolean): boolean {
  if (typeof explicit === "boolean") return explicit;
  if (
    url.startsWith("/api/v1/auth/") ||
    url.startsWith("/api/v1/setup/") ||
    url.startsWith("/api/v1/shell/bootstrap")
  ) {
    return false;
  }
  return true;
}

export function notifyUnauthorizedResponse(
  url: string,
  status: number,
  options?: ApiRequestOptions,
): void {
  if (status !== 401) return;
  clearEtagCache();
  if (shouldBroadcast401(url, options?.broadcastUnauthorized)) {
    broadcastAuthRevoked();
  }
}

export async function throwResponseError(
  url: string,
  res: Response,
  options?: ApiRequestOptions,
): Promise<never> {
  notifyUnauthorizedResponse(url, res.status, options);
  const text = await res.text().catch(() => "");
  const { message, detail, code, params, validationErrors } = extractErrorMessage(res.status, text);
  throw new ApiError(res.status, message, detail, code, params, validationErrors);
}

export async function requestResponse(
  url: string,
  init?: RequestInit,
  options?: ApiRequestOptions,
): Promise<Response> {
  const uiLocale = getStoredUILocale();
  let headers = init?.headers;
  if (uiLocale) {
    const merged: Record<string, string> = {};
    if (headers) {
      if (headers instanceof Headers) {
        headers.forEach((v, k) => {
          merged[k] = v;
        });
      } else if (Array.isArray(headers)) {
        for (const [k, v] of headers) {
          merged[k] = v;
        }
      } else {
        Object.assign(merged, headers);
      }
    }
    if (!hasHeaderCaseInsensitive(merged, "X-FDBase-Locale")) {
      merged["X-FDBase-Locale"] = uiLocale;
    }
    headers = merged;
  }
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    ...(options?.signal && !init?.signal ? { signal: options.signal } : {}),
    ...(headers !== undefined ? { headers } : {}),
  });
  if (!res.ok && options?.throwOnError !== false) {
    return throwResponseError(url, res, options);
  }
  return res;
}

export interface BlobResponseResult {
  blob: Blob;
  filename: string | null;
  headers: Headers;
}

export function extractFilenameFromDisposition(disposition: string | null): string | null {
  if (!disposition) return null;
  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const match = disposition.match(/filename="?([^";]+)"?/i);
  return match?.[1]?.trim() || null;
}

export async function requestBlob(
  url: string,
  init?: RequestInit,
  options?: ApiRequestOptions,
): Promise<BlobResponseResult> {
  const res = await requestResponse(url, init, options);
  const filename = extractFilenameFromDisposition(
    res.headers?.get?.("Content-Disposition") ?? null,
  );
  const blob = await res.blob();
  return { blob, filename, headers: res.headers };
}

export async function requestFormData<T>(
  url: string,
  formData: FormData,
  init?: Omit<RequestInit, "body">,
  options?: ApiRequestOptions,
): Promise<T> {
  const res = await requestResponse(
    url,
    {
      method: "POST",
      ...init,
      body: formData,
    },
    options,
  );
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  if (!text.trim()) {
    return undefined as T;
  }
  const parsed = JSON.parse(text) as T;
  const approvalInfo = parseApprovalRequiredPayload(parsed, res.status);
  if (approvalInfo && options?.throwOnError !== false) {
    throw new ApprovalRequiredError(approvalInfo);
  }
  return parsed;
}

export async function requestJSON<T>(
  url: string,
  init?: RequestInit,
  options?: ApiRequestOptions,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const useEtag = Boolean(options?.etag) && method === "GET";
  const cached = useEtag ? getEtagCacheEntry(url) : undefined;
  const hasStringBody = typeof init?.body === "string" && init.body.length > 0;
  const uiLocale = getStoredUILocale();

  let mergedHeaders: Record<string, string> | undefined;
  if (hasStringBody || cached?.etag || uiLocale || init?.headers) {
    mergedHeaders = {};
    if (hasStringBody) mergedHeaders["Content-Type"] = "application/json";
    if (cached?.etag) mergedHeaders["If-None-Match"] = cached.etag;
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          mergedHeaders![k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          mergedHeaders[k] = v;
        }
      } else {
        Object.assign(mergedHeaders, init.headers);
      }
    }
    if (uiLocale && !hasHeaderCaseInsensitive(mergedHeaders, "X-FDBase-Locale")) {
      mergedHeaders["X-FDBase-Locale"] = uiLocale;
    }
  }

  const res = await fetch(url, {
    credentials: "include",
    ...init,
    ...(options?.signal && !init?.signal ? { signal: options.signal } : {}),
    headers: mergedHeaders ?? {},
  });

  if (res.status === 304 && cached !== undefined) {
    return cached.value as T;
  }

  if (!res.ok) {
    return throwResponseError(url, res, options);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text.trim()) {
    return undefined as T;
  }
  const parsed = JSON.parse(text) as T;
  const approvalInfo = parseApprovalRequiredPayload(parsed, res.status);
  if (approvalInfo && options?.throwOnError !== false) {
    throw new ApprovalRequiredError(approvalInfo);
  }

  if (useEtag) {
    const etag = res.headers?.get?.("etag") || res.headers?.get?.("ETag");
    if (etag) {
      setEtagCacheEntry(url, { etag, value: parsed });
    }
  }

  return parsed;
}

export function unwrapItems<T>(payload: { items?: T[] | null } | T[] | null | undefined): T[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

export interface AbortRegistry {
  next(key: string): AbortSignal;
  abort(key: string): void;
  abortAll(): void;
}

/**
 * Manages keyed AbortControllers so superseded requests on the same key are automatically cancelled.
 */
export function createAbortRegistry(): AbortRegistry {
  const controllers = new Map<string, AbortController>();
  return {
    next(key: string): AbortSignal {
      controllers.get(key)?.abort();
      const ctrl = new AbortController();
      controllers.set(key, ctrl);
      return ctrl.signal;
    },
    abort(key: string): void {
      controllers.get(key)?.abort();
      controllers.delete(key);
    },
    abortAll(): void {
      for (const ctrl of controllers.values()) {
        ctrl.abort();
      }
      controllers.clear();
    },
  };
}
