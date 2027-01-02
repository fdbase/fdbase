import type {
  ApiTokenId,
  ApiTokenSummary,
  AuthResponse,
  ChatStreamEvent,
  ConversationId,
  CreateApiTokenRequest,
  CreateApiTokenResponse,
  CreateMcpServerRequest,
  CreateOidcProviderRequest,
  CreateShareLinkRequest,
  CreateShareLinkResponse,
  CreateSkillRequest,
  EditMessageAndResendRequest,
  ErrorBody,
  McpServerSummary,
  McpSyncResponse,
  MemoryConflictBody,
  MemoryEntryView,
  MemoryForgetResponse,
  MemoryIngestRequest,
  MemoryKind,
  MemoryProviderConfigView,
  MemoryRecallRequest,
  MemoryRecallResponse,
  MemoryTier,
  MemoryUpdateRequest,
  MemoryVersionView,
  MessageId,
  UpdateSpaceMemoryResult,
  OidcProviderId,
  OidcProviderSummary,
  OidcStartResponse,
  PluginListResponse,
  PluginSummary,
  PublicOidcProvider,
  PublicShareContent,
  RecordId,
  RecordMarkdownProjection,
  RegenerateMessageRequest,
  SessionId,
  SessionSummary,
  ShareLinkId,
  ShareLinkSummary,
  SkillScanReport,
  SkillSummary,
  SpaceId,
  StreamMessageRequest,
  SystemEvent,
  TableId,
  TableObsidianExportResponse,
  UpdateMcpServerRequest,
  UpdateMemoryProviderConfigRequest,
  UnifiedExtensionCatalogResponse,
  UpdatePluginStateRequest,
  UpdateSkillRequest,
  WirePluginInfo,
} from './types';
import { getLocalInstanceStatus, getWorkbenchContext, isEmbeddedDesktopMode } from './desktopBridge';
import { getActiveTransport, registerSameOriginTransportDelegates } from './transport';

const TOKEN_STORAGE_KEY = 'fdbase_token';
const DEFAULT_DESKTOP_API_BASE_URL = 'http://127.0.0.1:8080';

let desktopApiBaseUrl = DEFAULT_DESKTOP_API_BASE_URL;
let desktopApiReadyPromise: Promise<void> | null = null;

function isEmbeddedWorkbenchOrigin(): boolean {
  return isEmbeddedDesktopMode();
}

function normalizeApiBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function resolveApiUrl(path: string): string {
  if (!isEmbeddedWorkbenchOrigin()) {
    return path;
  }
  if (
    path.startsWith('/api/') ||
    path === '/api' ||
    path.startsWith('/healthz')
  ) {
    return `${desktopApiBaseUrl}${path}`;
  }
  return path;
}

export async function refreshDesktopApiBaseUrl(): Promise<string> {
  if (!isEmbeddedWorkbenchOrigin()) {
    return '';
  }
  try {
    const ctx = await getWorkbenchContext();
    let candidate = ctx?.apiBaseUrl ? normalizeApiBaseUrl(ctx.apiBaseUrl) : '';
    if (!candidate) {
      const localStatus = await getLocalInstanceStatus();
      if (localStatus?.apiBaseUrl) {
        candidate = normalizeApiBaseUrl(localStatus.apiBaseUrl);
      } else if (localStatus?.port) {
        candidate = `http://127.0.0.1:${localStatus.port}`;
      }
    }
    if (candidate) {
      desktopApiBaseUrl = candidate;
    }
  } catch {
    // Keep fallback localhost desktop API base URL when bridge query fails.
  }
  desktopApiReadyPromise = Promise.resolve();
  return desktopApiBaseUrl;
}

export function ensureDesktopApiReady(): Promise<void> {
  if (!isEmbeddedWorkbenchOrigin()) {
    return Promise.resolve();
  }
  if (!desktopApiReadyPromise) {
    desktopApiReadyPromise = refreshDesktopApiBaseUrl().then(() => undefined);
  }
  return desktopApiReadyPromise;
}

export async function initDesktopApiBaseUrl(): Promise<void> {
  await ensureDesktopApiReady();
}

if (isEmbeddedWorkbenchOrigin()) {
  void ensureDesktopApiReady();
}

type UnauthorizedListener = () => void;

const unauthorizedListeners = new Set<UnauthorizedListener>();

export function getStoredToken(): string | null {
  try {
    const raw = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    return raw && raw.trim().length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function setStoredToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function clearStoredToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyUnauthorized(): void {
  for (const listener of unauthorizedListeners) {
    listener();
  }
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof DOMException && err.name === 'AbortError'
  ) || (err instanceof Error && err.name === 'AbortError');
}

function isErrorBody(value: unknown): value is ErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.code === 'string' && typeof record.message === 'string';
}

function extractRawDetail(rawMessage: string): string {
  // Strip backend prefix like "bad request: " or "conflict: "
  return rawMessage.replace(/^[a-z_\s]+:\s*/i, '').trim();
}

export function humanizeApiError(err: unknown): string {
  if (isAbortError(err)) {
    return '请求已取消。';
  }

  if (err instanceof ApiRequestError) {
    const raw = extractRawDetail(err.message);
    const lower = raw.toLowerCase();

    if (lower.includes('invalid email or password') || lower.includes('invalid credentials')) {
      return '邮箱或密码不正确，请核对后重试。';
    }
    if (lower.includes('account is disabled') || lower.includes('user disabled')) {
      return '该账号已被停用，请联系管理员。';
    }
    if (lower.includes('already initialized')) {
      return '当前实例已完成初始化，请直接登录。';
    }
    if (lower.includes('email already') || lower.includes('duplicate email')) {
      return '该邮箱已存在，请更换其他邮箱。';
    }
    if (lower.includes('default space')) {
      return '默认空间受保护，无法删除。';
    }
    if (lower.includes('already decided')) {
      return '该审批单已处理，无需重复操作。';
    }
    if (lower.includes('password') && (lower.includes('8') || lower.includes('short') || lower.includes('length'))) {
      return '密码长度至少需要 8 位字符。';
    }
    if (lower.includes('slug') && (lower.includes('exists') || lower.includes('duplicate'))) {
      return '空间标识已被占用，请更换其他名称或标识。';
    }
    if (lower.includes('ssrf') || lower.includes('private') || lower.includes('loopback')) {
      return '目标地址被安全策略拦截，请检查服务地址配置。';
    }

    switch (err.code) {
      case 'unauthorized':
        return '登录状态已失效或凭证无效，请重新登录。';
      case 'forbidden':
        return '当前账号无权执行此操作。';
      case 'not_found':
        return '请求的资源不存在或已被移除。';
      case 'conflict':
        return raw ? `操作冲突：${raw}` : '操作与当前状态冲突，请刷新后重试。';
      case 'bad_request':
        return raw ? `参数校验未通过：${raw}` : '提交的信息格式有误，请检查后重试。';
      case 'rate_limited':
        return '请求过于频繁，请稍后再试。';
      case 'config_error':
        return raw ? `系统配置异常：${raw}` : '系统配置异常，请检查后端设置。';
      case 'internal_error':
        return '服务内部处理失败，请稍后重试。';
      default:
        break;
    }

    if (err.status === 401) return '登录状态已失效，请重新登录。';
    if (err.status === 403) return '当前账号无权执行此操作。';
    if (err.status === 404) return '请求的资源不存在。';
    if (err.status === 409) return '数据状态已变更，请刷新后重试。';
    if (err.status === 429) return '请求过于频繁，请稍后再试。';
    if (err.status === 502 || err.status === 503 || err.status === 504) {
      return '后端服务暂不可用，请确认服务已启动后重试。';
    }
    if (err.status >= 500) {
      return '服务器响应异常，请稍后重试。';
    }

    return raw || '请求未能完成，请稍后重试。';
  }

  if (err instanceof TypeError) {
    return '无法连接到 FDBase 服务，请检查网络连接或确认服务运行正常。';
  }

  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }

  return '发生未知错误，请稍后重试。';
}

export interface ApiFetchOptions extends RequestInit {
  /** Skip attaching Bearer token header. */
  skipAuth?: boolean;
  /** Skip firing global 401 unauthorized listeners. */
  skipUnauthorizedHandler?: boolean;
}

function shouldSuppressUnauthorized(path: string, opts?: ApiFetchOptions): boolean {
  if (opts?.skipUnauthorizedHandler) return true;
  return (
    path.startsWith('/api/v1/auth/login') ||
    path.startsWith('/api/v1/auth/oidc/') ||
    path.startsWith('/api/v1/public/shares/') || /^\/api\/v1\/shares\/[^/]+\/form(?:$|\?)/.test(path) ||
    path.startsWith('/api/v1/setup/')
  );
}

async function parseErrorResponse(res: Response): Promise<ApiRequestError> {
  const fallbackMessage = res.statusText || `HTTP ${res.status}`;
  try {
    const text = await res.text();
    if (!text) {
      return new ApiRequestError(res.status, `http_${res.status}`, fallbackMessage);
    }
    const parsed: unknown = JSON.parse(text);
    if (isErrorBody(parsed)) {
      return new ApiRequestError(res.status, parsed.code, parsed.message);
    }
    return new ApiRequestError(res.status, `http_${res.status}`, text);
  } catch {
    return new ApiRequestError(res.status, `http_${res.status}`, fallbackMessage);
  }
}

async function sameOriginApiFetchRaw(
  path: string,
  init?: ApiFetchOptions,
): Promise<Response> {
  await ensureDesktopApiReady();
  const { skipAuth, skipUnauthorizedHandler, headers: rawHeaders, ...rest } =
    init ?? {};
  const headers = new Headers(rawHeaders);

  if (!skipAuth && !headers.has('Authorization')) {
    const token = getStoredToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(resolveApiUrl(path), { ...rest, headers });

  if (!res.ok) {
    const apiErr = await parseErrorResponse(res);
    if (res.status === 401 && !shouldSuppressUnauthorized(path, { skipUnauthorizedHandler })) {
      notifyUnauthorized();
    }
    throw apiErr;
  }

  return res;
}

export function apiFetchRaw(path: string, init?: ApiFetchOptions): Promise<Response> { return getActiveTransport().request(path, init); }

export async function apiFetch<T>(
  path: string,
  init?: ApiFetchOptions,
): Promise<T> {
  const { headers: rawHeaders, ...rest } = init ?? {};
  const headers = new Headers(rawHeaders);

  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  if (
    rest.body !== undefined &&
    !(rest.body instanceof FormData) &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await apiFetchRaw(path, {
    ...rest,
    headers,
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    const text = await res.text();
    if (!text) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  return (await res.json()) as T;
}

function dispatchSseFrame(
  rawFrame: string,
  onEvent: (ev: ChatStreamEvent) => void,
): void {
  const trimmed = rawFrame.trim();
  if (!trimmed) return;

  const dataLines: string[] = [];
  let eventName = '';
  for (const line of rawFrame.split('\n')) {
    if (line.startsWith(':')) {
      // SSE comment / keep-alive line
      continue;
    }
    if (line.startsWith('event:')) {
      const value = line.slice(6);
      eventName = (value.startsWith(' ') ? value.slice(1) : value).trim();
    } else if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }

  if (dataLines.length === 0) return;

  const payload = dataLines.join('\n').trim();
  if (!payload) return;

  try {
    const rawParsed = JSON.parse(payload) as Record<string, unknown> | null;
    if (rawParsed && typeof rawParsed === 'object') {
      if (typeof rawParsed.type === 'string') {
        onEvent(rawParsed as ChatStreamEvent);
      } else if (eventName) {
        onEvent({ type: eventName, ...rawParsed } as ChatStreamEvent);
      }
    }
  } catch {
    // Ignore malformed non-JSON SSE frames gracefully.
  }
}

async function streamChatSsePost(
  path: string,
  body: unknown,
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  await ensureDesktopApiReady();
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  });

  const token = getStoredToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(resolveApiUrl(path), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const apiErr = await parseErrorResponse(res);
    if (res.status === 401) {
      notifyUnauthorized();
    }
    throw apiErr;
  }

  if (!res.body) {
    throw new ApiRequestError(
      500,
      'stream_unavailable',
      '服务器未返回有效的流式响应体。',
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pendingCarriageReturn = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }

      let chunk = decoder.decode(value, { stream: true });
      if (pendingCarriageReturn) {
        if (chunk.startsWith('\n')) {
          chunk = chunk.slice(1);
        }
        pendingCarriageReturn = false;
      }
      if (chunk.endsWith('\r')) {
        pendingCarriageReturn = true;
        chunk = chunk.slice(0, -1) + '\n';
      }

      buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

      let boundaryIdx = buffer.indexOf('\n\n');
      while (boundaryIdx !== -1) {
        const frame = buffer.slice(0, boundaryIdx);
        buffer = buffer.slice(boundaryIdx + 2);
        dispatchSseFrame(frame, onEvent);
        boundaryIdx = buffer.indexOf('\n\n');
      }
    }

    if (buffer.trim().length > 0) {
      dispatchSseFrame(buffer, onEvent);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function streamChatMessage(
  conversationId: ConversationId,
  body: StreamMessageRequest,
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const path = `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/stream`;
  return streamChatSsePost(path, body, onEvent, signal);
}

export async function editMessageAndResend(
  conversationId: ConversationId,
  messageId: MessageId,
  body: EditMessageAndResendRequest,
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const path = `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/edit`;
  return streamChatSsePost(path, body, onEvent, signal);
}

export async function regenerateMessage(
  conversationId: ConversationId,
  messageId: MessageId,
  body: RegenerateMessageRequest,
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const path = `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/regenerate`;
  return streamChatSsePost(path, body, onEvent, signal);
}

const SSE_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000] as const;

export const SSE_DROP_GRACE_MS = 5000;
export const SSE_INITIAL_GRACE_MS = 1000;

export type SseConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  | 'unauthorized';

const activeEventStreams = new Set<() => void>();

export function closeAllActiveEventStreams(): void {
  const cleanups = Array.from(activeEventStreams);
  activeEventStreams.clear();
  for (const cleanup of cleanups) {
    cleanup();
  }
}

export interface SubscribeSystemEventsOptions {
  spaceId?: string | null;
  initialRev?: number;
  initialBootId?: string | null;
  /** Grace window before surfacing a transient drop as offline/error (default 5000ms). */
  dropGraceMs?: number;
  /** Grace window on initial connect before surfacing offline/error (default 1000ms). */
  initialGraceMs?: number;
  onRev?: (rev: number) => void;
  onBootId?: (bootId: string) => void;
  onConnectionStateChange?: (state: SseConnectionState) => void;
  onError?: () => void;
}

function parseSystemSseFrame(
  rawFrame: string,
): { data: string; lastEventId: string; eventName: string } | null {
  const trimmed = rawFrame.trim();
  if (!trimmed) return null;

  const dataLines: string[] = [];
  let lastEventId = '';
  let eventName = '';

  for (const line of rawFrame.split('\n')) {
    if (line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('event:')) {
      const value = line.slice(6);
      eventName = (value.startsWith(' ') ? value.slice(1) : value).trim();
    } else if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    } else if (line.startsWith('id:')) {
      const value = line.slice(3);
      const normalized = value.startsWith(' ') ? value.slice(1) : value;
      if (!normalized.includes('\0')) {
        lastEventId = normalized.trim();
      }
    }
  }

  if (dataLines.length === 0) return null;
  const data = dataLines.join('\n').trim();
  if (!data) return null;
  return { data, lastEventId, eventName };
}

function sameOriginSubscribeSystemEvents(
  token: string,
  onEvent: (ev: SystemEvent) => void,
  options?: SubscribeSystemEventsOptions | (() => void),
): () => void {
  const opts: SubscribeSystemEventsOptions =
    typeof options === 'function' ? { onError: options } : (options ?? {});

  let lastRev =
    typeof opts.initialRev === 'number' &&
    Number.isFinite(opts.initialRev) &&
    opts.initialRev > 0
      ? Math.floor(opts.initialRev)
      : 0;
  let lastBootId: string | null =
    typeof opts.initialBootId === 'string' && opts.initialBootId.trim().length > 0
      ? opts.initialBootId.trim()
      : null;
  const dropGraceMs =
    typeof opts.dropGraceMs === 'number' &&
    Number.isFinite(opts.dropGraceMs) &&
    opts.dropGraceMs >= 0
      ? opts.dropGraceMs
      : SSE_DROP_GRACE_MS;
  const initialGraceMs =
    typeof opts.initialGraceMs === 'number' &&
    Number.isFinite(opts.initialGraceMs) &&
    opts.initialGraceMs >= 0
      ? opts.initialGraceMs
      : SSE_INITIAL_GRACE_MS;

  let hasConnectedOnce = false;
  let connectionState: SseConnectionState = 'connecting';
  let dropGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let currentController: AbortController | null = null;
  let pausedByPagehide = false;
  let disposed = false;

  const setConnectionState = (next: SseConnectionState): void => {
    if (connectionState === next) return;
    connectionState = next;
    opts.onConnectionStateChange?.(next);
  };

  const clearDropGraceTimer = (): void => {
    if (dropGraceTimer !== null) {
      clearTimeout(dropGraceTimer);
      dropGraceTimer = null;
    }
  };

  const scheduleDropGrace = (): void => {
    if (disposed || pausedByPagehide) return;
    if (connectionState !== 'offline') {
      setConnectionState('reconnecting');
    }
    if (dropGraceTimer !== null || connectionState === 'offline') {
      return;
    }
    const graceMs = hasConnectedOnce ? dropGraceMs : initialGraceMs;
    if (graceMs === 0) {
      setConnectionState('offline');
      opts.onError?.();
      return;
    }
    dropGraceTimer = setTimeout(() => {
      dropGraceTimer = null;
      if (disposed || pausedByPagehide) return;
      setConnectionState('offline');
      opts.onError?.();
    }, graceMs);
  };

  const advanceRev = (candidate: number): void => {
    if (
      typeof candidate === 'number' &&
      Number.isFinite(candidate) &&
      candidate > lastRev
    ) {
      lastRev = Math.floor(candidate);
      opts.onRev?.(lastRev);
    }
  };

  const resetRev = (target: number): void => {
    if (
      typeof target === 'number' &&
      Number.isFinite(target) &&
      target >= 0
    ) {
      lastRev = Math.floor(target);
      opts.onRev?.(lastRev);
    }
  };

  const updateBootId = (candidate: unknown): void => {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      const normalized = candidate.trim();
      if (normalized !== lastBootId) {
        lastBootId = normalized;
        opts.onBootId?.(lastBootId);
      }
    }
  };

  const buildUrl = (): string => {
    const params = new URLSearchParams();
    if (lastRev > 0) {
      params.set('since', String(lastRev));
    }
    if (lastBootId) {
      params.set('boot_id', lastBootId);
    }
    if (opts.spaceId && opts.spaceId.trim().length > 0) {
      params.set('space_id', opts.spaceId.trim());
    }
    const qs = params.toString();
    return qs ? `/api/v1/events/stream?${qs}` : '/api/v1/events/stream';
  };

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const abortCurrentConnection = (): void => {
    if (!currentController) return;
    const controller = currentController;
    currentController = null;
    controller.abort();
  };

  const handleRawFrame = (rawFrame: string): void => {
    if (disposed) return;
    const frame = parseSystemSseFrame(rawFrame);
    if (!frame) return;

    try {
      const rawParsed = JSON.parse(frame.data) as Record<string, unknown> | null;
      if (!rawParsed || typeof rawParsed !== 'object') {
        return;
      }
      const eventType =
        typeof rawParsed.type === 'string' ? rawParsed.type : frame.eventName;
      if (!eventType) {
        return;
      }

      if (eventType === 'hello') {
        updateBootId(rawParsed.boot_id);
        if (
          lastRev === 0 &&
          rawParsed.catch_up_count === 0 &&
          typeof rawParsed.current_rev === 'number'
        ) {
          advanceRev(rawParsed.current_rev);
        }
        return;
      }

      const parsed = (
        typeof rawParsed.type === 'string'
          ? rawParsed
          : { type: eventType, ...rawParsed }
      ) as SystemEvent;

      if (eventType === 'resync_required') {
        updateBootId(rawParsed.boot_id);
        if (typeof rawParsed.current_rev === 'number') {
          resetRev(rawParsed.current_rev);
        } else if (typeof rawParsed.rev === 'number') {
          resetRev(rawParsed.rev);
        } else {
          resetRev(0);
        }
      } else if (eventType !== 'heartbeat') {
        if (typeof rawParsed.rev === 'number') {
          advanceRev(rawParsed.rev);
        } else if (frame.lastEventId) {
          const parsedId = Number(frame.lastEventId);
          if (Number.isFinite(parsedId) && parsedId > 0) {
            advanceRev(parsedId);
          }
        }
      }

      onEvent(parsed);
    } catch {
      // Ignore malformed SSE payloads.
    }
  };

  const scheduleReconnect = (): void => {
    if (disposed || pausedByPagehide || reconnectTimer !== null) {
      return;
    }
    const delay =
      SSE_RECONNECT_DELAYS_MS[
        Math.min(reconnectAttempt, SSE_RECONNECT_DELAYS_MS.length - 1)
      ];
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = (): void => {
    if (disposed || pausedByPagehide) return;
    clearReconnectTimer();
    abortCurrentConnection();

    const controller = new AbortController();
    currentController = controller;

    const headers = new Headers({
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    void (async () => {
      try {
        await ensureDesktopApiReady();
        if (currentController !== controller || disposed) {
          return;
        }
        const res = await fetch(resolveApiUrl(buildUrl()), {
          method: 'GET',
          headers,
          signal: controller.signal,
          cache: 'no-store',
        });

        if (currentController !== controller || disposed) {
          return;
        }

        if (res.status === 401) {
          clearDropGraceTimer();
          setConnectionState('unauthorized');
          dispose();
          notifyUnauthorized();
          return;
        }

        if (!res.ok || !res.body) {
          throw new Error(`SSE stream HTTP ${res.status}`);
        }

        hasConnectedOnce = true;
        reconnectAttempt = 0;
        clearDropGraceTimer();
        setConnectionState('connected');

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let pendingCarriageReturn = false;

        try {
          while (!disposed && currentController === controller) {
            const { value, done } = await reader.read();
            if (done) {
              buffer += decoder.decode();
              break;
            }

            let chunk = decoder.decode(value, { stream: true });
            if (pendingCarriageReturn) {
              if (chunk.startsWith('\n')) {
                chunk = chunk.slice(1);
              }
              pendingCarriageReturn = false;
            }
            if (chunk.endsWith('\r')) {
              pendingCarriageReturn = true;
              chunk = chunk.slice(0, -1) + '\n';
            }

            buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

            let boundaryIdx = buffer.indexOf('\n\n');
            while (boundaryIdx !== -1) {
              const frame = buffer.slice(0, boundaryIdx);
              buffer = buffer.slice(boundaryIdx + 2);
              handleRawFrame(frame);
              boundaryIdx = buffer.indexOf('\n\n');
            }
          }

          if (
            !disposed &&
            currentController === controller &&
            buffer.trim().length > 0
          ) {
            handleRawFrame(buffer);
          }
        } finally {
          reader.releaseLock();
        }

        if (currentController === controller) {
          currentController = null;
          if (!disposed && !pausedByPagehide) {
            scheduleDropGrace();
            scheduleReconnect();
          }
        }
      } catch (err) {
        if (currentController !== controller) {
          return;
        }
        currentController = null;
        if (disposed || pausedByPagehide || isAbortError(err)) {
          return;
        }
        scheduleDropGrace();
        scheduleReconnect();
      }
    })();
  };

  const reconnectNow = (): void => {
    if (disposed) return;
    pausedByPagehide = false;
    reconnectAttempt = 0;
    clearReconnectTimer();
    connect();
  };

  const handleVisibilityChange = (): void => {
    if (disposed) return;
    if (document.visibilityState === 'visible') {
      reconnectNow();
    }
  };

  const handleOnline = (): void => {
    reconnectNow();
  };

  const handlePageShow = (): void => {
    reconnectNow();
  };

  const handlePageHide = (): void => {
    if (disposed) return;
    pausedByPagehide = true;
    clearDropGraceTimer();
    clearReconnectTimer();
    abortCurrentConnection();
  };

  const hasWindow =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const hasDocument =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function';

  if (hasDocument) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  if (hasWindow) {
    window.addEventListener('online', handleOnline);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('pagehide', handlePageHide);
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pausedByPagehide = false;
    clearDropGraceTimer();
    clearReconnectTimer();
    abortCurrentConnection();
    if (hasDocument) {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (hasWindow) {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('pagehide', handlePageHide);
    }
    activeEventStreams.delete(dispose);
  };

  activeEventStreams.add(dispose);
  connect();
  return dispose;
}

registerSameOriginTransportDelegates({ request: sameOriginApiFetchRaw, subscribeEvents: sameOriginSubscribeSystemEvents });

export function subscribeSystemEvents(
  token: string,
  onEvent: (ev: SystemEvent) => void,
  options?: SubscribeSystemEventsOptions | (() => void),
): () => void { return getActiveTransport().subscribeEvents(token, onEvent, options); }

export function listPlugins(
  spaceId?: string,
  signal?: AbortSignal,
): Promise<PluginListResponse> {
  const qs =
    spaceId && spaceId.trim().length > 0
      ? `?space_id=${encodeURIComponent(spaceId)}`
      : '';
  return apiFetch<PluginListResponse>(`/api/v1/plugins${qs}`, {
    method: 'GET',
    signal,
  });
}

export function updatePluginState(
  req: UpdatePluginStateRequest,
  signal?: AbortSignal,
): Promise<PluginSummary> {
  return apiFetch<PluginSummary>('/api/v1/plugins', {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

/* ==========================================================================
   OIDC SSO (Public & Admin)
   ========================================================================== */

export function listPublicOidcProviders(
  signal?: AbortSignal,
): Promise<PublicOidcProvider[]> {
  return apiFetch<PublicOidcProvider[]>('/api/v1/auth/oidc/providers', {
    method: 'GET',
    skipAuth: true,
    skipUnauthorizedHandler: true,
    signal,
  });
}

export function startOidcLogin(
  slug: string,
  redirectUri: string,
  signal?: AbortSignal,
): Promise<OidcStartResponse> {
  return apiFetch<OidcStartResponse>(
    `/api/v1/auth/oidc/${encodeURIComponent(slug)}/start`,
    {
      method: 'POST',
      body: JSON.stringify({ redirect_uri: redirectUri }),
      skipAuth: true,
      skipUnauthorizedHandler: true,
      signal,
    },
  );
}

export function completeOidcCallback(
  slug: string,
  code: string,
  state: string,
  signal?: AbortSignal,
): Promise<AuthResponse> {
  return apiFetch<AuthResponse>(
    `/api/v1/auth/oidc/${encodeURIComponent(slug)}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ code, state }),
      skipAuth: true,
      skipUnauthorizedHandler: true,
      signal,
    },
  );
}

export function listOidcProviders(
  signal?: AbortSignal,
): Promise<OidcProviderSummary[]> {
  return apiFetch<OidcProviderSummary[]>('/api/v1/oidc/providers', {
    method: 'GET',
    signal,
  });
}

export function createOidcProvider(
  req: CreateOidcProviderRequest,
  signal?: AbortSignal,
): Promise<OidcProviderSummary> {
  return apiFetch<OidcProviderSummary>('/api/v1/oidc/providers', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteOidcProvider(
  id: OidcProviderId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/oidc/providers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

/* ==========================================================================
   Sessions & Scoped API Tokens
   ========================================================================== */

export function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  return apiFetch<SessionSummary[]>('/api/v1/auth/sessions', {
    method: 'GET',
    signal,
  });
}

export function revokeSession(
  id: SessionId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function listApiTokens(
  signal?: AbortSignal,
): Promise<ApiTokenSummary[]> {
  return apiFetch<ApiTokenSummary[]>('/api/v1/auth/tokens', {
    method: 'GET',
    signal,
  });
}

export function createApiToken(
  req: CreateApiTokenRequest,
  signal?: AbortSignal,
): Promise<CreateApiTokenResponse> {
  return apiFetch<CreateApiTokenResponse>('/api/v1/auth/tokens', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function rotateApiToken(
  id: ApiTokenId,
  signal?: AbortSignal,
): Promise<CreateApiTokenResponse> {
  return apiFetch<CreateApiTokenResponse>(
    `/api/v1/auth/tokens/${encodeURIComponent(id)}/rotate`,
    {
      method: 'POST',
      signal,
    },
  );
}

export function revokeApiToken(
  id: ApiTokenId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/auth/tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

/* ==========================================================================
   Share Links (Authenticated & Public Read-Only)
   ========================================================================== */

export function listShareLinks(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<ShareLinkSummary[]> {
  const qs =
    spaceId && spaceId.trim().length > 0
      ? `?space_id=${encodeURIComponent(spaceId)}`
      : '';
  return apiFetch<ShareLinkSummary[]>(`/api/v1/shares${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createShareLink(
  req: CreateShareLinkRequest,
  signal?: AbortSignal,
): Promise<CreateShareLinkResponse> {
  return apiFetch<CreateShareLinkResponse>('/api/v1/shares', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function revokeShareLink(
  id: ShareLinkId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/shares/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function accessPublicShare(
  token: string,
  passcode?: string,
  signal?: AbortSignal,
): Promise<PublicShareContent> {
  const payload =
    passcode !== undefined && passcode.length > 0 ? { passcode } : {};
  return apiFetch<PublicShareContent>(
    `/api/v1/public/shares/${encodeURIComponent(token)}`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      skipAuth: true,
      skipUnauthorizedHandler: true,
      signal,
    },
  );
}

/* ==========================================================================
   Extensions Center: MCP Connectors, Space SKILL.md & Wire v2 Plugins
   ========================================================================== */

export function listMcpServers(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<McpServerSummary[]> {
  const qs =
    spaceId && spaceId.trim().length > 0
      ? `?space_id=${encodeURIComponent(spaceId)}`
      : '';
  return apiFetch<McpServerSummary[]>(`/api/v1/mcp/servers${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createMcpServer(
  req: CreateMcpServerRequest,
  signal?: AbortSignal,
): Promise<McpServerSummary> {
  return apiFetch<McpServerSummary>('/api/v1/mcp/servers', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateMcpServer(
  id: string,
  req: UpdateMcpServerRequest,
  signal?: AbortSignal,
): Promise<McpServerSummary> {
  return apiFetch<McpServerSummary>(`/api/v1/mcp/servers/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteMcpServer(
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/mcp/servers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function syncMcpServer(
  id: string,
  signal?: AbortSignal,
): Promise<McpSyncResponse> {
  return apiFetch<McpSyncResponse>(`/api/v1/mcp/servers/${encodeURIComponent(id)}/sync`, {
    method: 'POST',
    signal,
  });
}

export function listWirePlugins(
  signal?: AbortSignal,
): Promise<WirePluginInfo[]> {
  return apiFetch<WirePluginInfo[]>('/api/v1/ext/plugins', {
    method: 'GET',
    signal,
  });
}

export function getUnifiedExtensionCatalog(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<UnifiedExtensionCatalogResponse> {
  const qs =
    spaceId && spaceId.trim().length > 0
      ? `?space_id=${encodeURIComponent(spaceId)}`
      : '';
  return apiFetch<UnifiedExtensionCatalogResponse>(
    `/api/v1/extensions/catalog${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function listSkills(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<SkillSummary[]> {
  const qs =
    spaceId && spaceId.trim().length > 0
      ? `?space_id=${encodeURIComponent(spaceId)}`
      : '';
  return apiFetch<SkillSummary[]>(`/api/v1/skills${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createSkill(
  req: CreateSkillRequest,
  signal?: AbortSignal,
): Promise<SkillSummary> {
  return apiFetch<SkillSummary>('/api/v1/skills', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateSkill(
  id: string,
  req: UpdateSkillRequest,
  signal?: AbortSignal,
): Promise<SkillSummary> {
  return apiFetch<SkillSummary>(`/api/v1/skills/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteSkill(
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/skills/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function scanSkill(
  contentMd: string,
  signal?: AbortSignal,
): Promise<SkillScanReport> {
  return apiFetch<SkillScanReport>('/api/v1/skills/scan', {
    method: 'POST',
    body: JSON.stringify({ content_md: contentMd }),
    signal,
  });
}

/* ==========================================================================
   Tables Obsidian Lossless Markdown Projection (ADR-0002)
   ========================================================================== */

export function exportTableObsidianMarkdown(
  tableId: TableId,
  signal?: AbortSignal,
): Promise<TableObsidianExportResponse> {
  return apiFetch<TableObsidianExportResponse>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/export/obsidian`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function getRecordMarkdown(
  tableId: TableId,
  recordId: RecordId,
  signal?: AbortSignal,
): Promise<RecordMarkdownProjection> {
  return apiFetch<RecordMarkdownProjection>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/markdown`,
    {
      method: 'GET',
      signal,
    },
  );
}

/* ==========================================================================
   MemoryHub: Space Memory Ingest / Recall / Edit / Forget & Driver Config
   ========================================================================== */

export interface ListSpaceMemoriesOptions {
  kind?: MemoryKind;
  tier?: MemoryTier;
  limit?: number;
  signal?: AbortSignal;
}

function isMemoryConflictBody(value: unknown): value is MemoryConflictBody {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.expected_rev === 'number' &&
    typeof record.current_rev === 'number' &&
    typeof record.latest === 'object' &&
    record.latest !== null
  );
}

export function listSpaceMemories(
  spaceId: SpaceId,
  kindOrOptions?: MemoryKind | ListSpaceMemoriesOptions,
  signal?: AbortSignal,
): Promise<MemoryEntryView[]> {
  const opts: ListSpaceMemoriesOptions =
    typeof kindOrOptions === 'string'
      ? { kind: kindOrOptions, signal }
      : { ...kindOrOptions, signal: kindOrOptions?.signal ?? signal };
  const params = new URLSearchParams();
  if (opts.kind) params.set('kind', opts.kind);
  if (opts.tier) params.set('tier', opts.tier);
  if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) {
    params.set('limit', String(opts.limit));
  }
  const qs = params.toString();
  return apiFetch<MemoryEntryView[]>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      signal: opts.signal,
    },
  );
}

export function ingestSpaceMemory(
  spaceId: SpaceId,
  req: MemoryIngestRequest,
  signal?: AbortSignal,
): Promise<MemoryEntryView> {
  return apiFetch<MemoryEntryView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/ingest`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function recallSpaceMemory(
  spaceId: SpaceId,
  req: MemoryRecallRequest,
  signal?: AbortSignal,
): Promise<MemoryRecallResponse> {
  return apiFetch<MemoryRecallResponse>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/recall`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export async function updateSpaceMemory(
  spaceId: SpaceId,
  entryId: string,
  req: MemoryUpdateRequest,
  signal?: AbortSignal,
): Promise<UpdateSpaceMemoryResult> {
  await ensureDesktopApiReady();
  const path = `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}`;
  const headers = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
  });
  const token = getStoredToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(resolveApiUrl(path), {
    method: 'PATCH',
    headers,
    body: JSON.stringify(req),
    signal,
  });

  if (res.status === 409) {
    try {
      const parsed: unknown = await res.clone().json();
      if (isMemoryConflictBody(parsed)) {
        return { ok: false, conflict: parsed };
      }
    } catch {
      // Fall through to standard error handling if body is not MemoryConflictBody.
    }
  }

  if (!res.ok) {
    const apiErr = await parseErrorResponse(res);
    if (res.status === 401) {
      notifyUnauthorized();
    }
    throw apiErr;
  }

  const entry = (await res.json()) as MemoryEntryView;
  return { ok: true, entry };
}

export function listMemoryVersions(
  spaceId: SpaceId,
  entryId: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<MemoryVersionView[]> {
  const qs =
    typeof limit === 'number' && Number.isFinite(limit)
      ? `?limit=${encodeURIComponent(String(limit))}`
      : '';
  return apiFetch<MemoryVersionView[]>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}/versions${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function restoreMemoryVersion(
  spaceId: SpaceId,
  entryId: string,
  versionRev: number,
  signal?: AbortSignal,
): Promise<MemoryEntryView> {
  return apiFetch<MemoryEntryView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}/restore`,
    {
      method: 'POST',
      body: JSON.stringify({ version_rev: versionRev }),
      signal,
    },
  );
}

export function forgetSpaceMemory(
  spaceId: SpaceId,
  entryId: string,
  signal?: AbortSignal,
): Promise<MemoryForgetResponse> {
  return apiFetch<MemoryForgetResponse>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function getMemoryProviderConfig(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<MemoryProviderConfigView> {
  return apiFetch<MemoryProviderConfigView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/config`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function updateMemoryProviderConfig(
  spaceId: SpaceId,
  req: UpdateMemoryProviderConfigRequest,
  signal?: AbortSignal,
): Promise<MemoryProviderConfigView> {
  return apiFetch<MemoryProviderConfigView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/config`,
    {
      method: 'PUT',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export const apiClient = {
  listPlugins,
  updatePluginState,
  listPublicOidcProviders,
  startOidcLogin,
  completeOidcCallback,
  listOidcProviders,
  createOidcProvider,
  deleteOidcProvider,
  listSessions,
  revokeSession,
  listApiTokens,
  createApiToken,
  rotateApiToken,
  revokeApiToken,
  listShareLinks,
  createShareLink,
  revokeShareLink,
  accessPublicShare,
  listMcpServers,
  createMcpServer,
  updateMcpServer,
  deleteMcpServer,
  syncMcpServer,
  listWirePlugins,
  getUnifiedExtensionCatalog,
  listSkills,
  createSkill,
  updateSkill,
  deleteSkill,
  scanSkill,
  exportTableObsidianMarkdown,
  getRecordMarkdown,
  listSpaceMemories,
  ingestSpaceMemory,
  recallSpaceMemory,
  updateSpaceMemory,
  listMemoryVersions,
  restoreMemoryVersion,
  forgetSpaceMemory,
  getMemoryProviderConfig,
  updateMemoryProviderConfig,
};
