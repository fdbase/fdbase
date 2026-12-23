import { broadcastAuthRevoked } from "./sse-leader.ts";

export class ApiError extends Error {
  status: number;
  code?: string;
  params?: Record<string, unknown>;
  detail?: string;

  constructor(
    status: number,
    message: string,
    detail?: string,
    code?: string,
    params?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.params = params;
    this.detail = detail;
  }
}

export function extractErrorMessage(
  status: number,
  rawText: string,
): { message: string; detail?: string; code?: string; params?: Record<string, unknown> } {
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
      errors?: Array<{ message?: string; location?: string }>;
    };
    const firstErr = parsed.errors?.[0]?.message;
    const detail = parsed.detail || firstErr || parsed.message || parsed.error;
    const message = parsed.message || detail || parsed.title || `HTTP ${status}`;
    const code =
      typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : undefined;
    const params =
      parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
        ? parsed.params
        : undefined;
    return { message, detail, code, params };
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
const etagCache = new Map<string, ETagCacheEntry>();

export function clearEtagCache(prefix?: string): void {
  if (!prefix) {
    etagCache.clear();
    return;
  }
  for (const key of etagCache.keys()) {
    if (key.startsWith(prefix)) {
      etagCache.delete(key);
    }
  }
}

function setEtagCacheEntry(key: string, entry: ETagCacheEntry): void {
  if (etagCache.has(key)) {
    etagCache.delete(key);
  } else if (etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
    const oldest = etagCache.keys().next().value;
    if (oldest !== undefined) etagCache.delete(oldest);
  }
  etagCache.set(key, entry);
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

export async function requestJSON<T>(
  url: string,
  init?: RequestInit,
  options?: ApiRequestOptions,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const useEtag = Boolean(options?.etag) && method === "GET";
  const cached = useEtag ? etagCache.get(url) : undefined;

  const mergedHeaders: Record<string, string> = {};
  if (init?.body) {
    mergedHeaders["Content-Type"] = "application/json";
  }
  if (cached?.etag) {
    mergedHeaders["If-None-Match"] = cached.etag;
  }
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        mergedHeaders[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) {
        mergedHeaders[k] = v;
      }
    } else {
      Object.assign(mergedHeaders, init.headers);
    }
  }

  const res = await fetch(url, {
    credentials: "include",
    ...init,
    ...(options?.signal && !init?.signal ? { signal: options.signal } : {}),
    headers: mergedHeaders,
  });

  if (res.status === 304 && cached !== undefined) {
    return cached.value as T;
  }

  if (!res.ok) {
    if (res.status === 401 && shouldBroadcast401(url, options?.broadcastUnauthorized)) {
      broadcastAuthRevoked();
    }
    const text = await res.text().catch(() => "");
    const { message, detail, code, params } = extractErrorMessage(res.status, text);
    throw new ApiError(res.status, message, detail, code, params);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text.trim()) {
    return undefined as T;
  }
  const parsed = JSON.parse(text) as T;

  if (useEtag) {
    const etag = res.headers?.get?.("etag") || res.headers?.get?.("ETag");
    if (etag) {
      setEtagCacheEntry(url, { etag, value: parsed });
    }
  }

  return parsed;
}

export function unwrapItems<T>(payload: { items?: T[] } | T[] | null | undefined): T[] {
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
