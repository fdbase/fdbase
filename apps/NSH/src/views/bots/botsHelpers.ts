/**
 * Domain helpers for NSH `core.bots` alignment (`ZC-02`, `ZC-14`, `ZC-16`, `ZC-17`, `ZC-22`, `ZC-29`, `ZC-32`):
 * - Native `ResizablePanelGroup` roster width/snap-collapse persistence
 * - Bounded 20-thread scroll position cache (`ListRef.measureScrollPosition`)
 * - Live-only entrance motion tracker (zero replay on history/scroll recycle)
 * - Context token estimation & `/compact` summary builder
 * - Structured 429/Auth/Quota/Network error classification
 * - Bot duty trigger preflight (blocking silent fallback when no LLM provider is enabled)
 * - Space `MemoryHub` (`core.memory`) & dynamic PG17 MCP server binding serializers
 */
import { ApiError } from "../../lib/api";
import type {
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotThreadMessage,
  GatewayModelItem,
  McpServerSummary,
  ProviderSummary,
} from "../../lib/types";
import type { BotStreamingReply, CapabilityDraftRow } from "./botsData";

/* ── ZC-17: Native ResizablePanelGroup Layout Persistence ─────────────── */

export const BOTS_ROSTER_DEFAULT_WIDTH = 272;
export const BOTS_ROSTER_MIN_WIDTH = 200;
export const BOTS_ROSTER_DRAG_MIN_WIDTH = 120;
export const BOTS_ROSTER_SNAP_COLLAPSE_THRESHOLD = 148;
export const BOTS_ROSTER_MAX_WIDTH = 420;
export const BOTS_MAIN_MIN_WIDTH = 360;
export const BOTS_ROSTER_EXPLICIT_TRANSITION_MS = 180;

export interface BotsPaneLayoutState {
  rosterWidth: number;
  lastExpandedWidth: number;
  rosterCollapsed: boolean;
  lastThreadId?: string | null;
}

export function botsLayoutStorageKey(spaceId: string): string {
  return `fdbase.bots.layout.v1:space:${(spaceId || "default").trim() || "default"}`;
}

export function clampBotsRosterWidth(width: number): number {
  if (!Number.isFinite(width)) return BOTS_ROSTER_DEFAULT_WIDTH;
  return Math.round(
    Math.min(BOTS_ROSTER_MAX_WIDTH, Math.max(BOTS_ROSTER_MIN_WIDTH, width)),
  );
}

/**
 * Pure magnetic snap-collapse resolver for native `<ResizablePanel onResize>`.
 * Dragging narrower than `BOTS_ROSTER_SNAP_COLLAPSE_THRESHOLD` (148px) collapses
 * the roster while preserving `lastExpandedWidth` for explicit toggle restore.
 */
export function resolveBotsRosterResize(
  reportedSize: number,
  currentLastExpanded: number,
): { collapsed: boolean; width: number; lastExpandedWidth: number } {
  const safeLast = clampBotsRosterWidth(currentLastExpanded);
  if (!Number.isFinite(reportedSize)) {
    return { collapsed: false, width: safeLast, lastExpandedWidth: safeLast };
  }
  if (reportedSize < BOTS_ROSTER_SNAP_COLLAPSE_THRESHOLD) {
    return { collapsed: true, width: safeLast, lastExpandedWidth: safeLast };
  }
  const nextExpanded = clampBotsRosterWidth(reportedSize);
  return { collapsed: false, width: nextExpanded, lastExpandedWidth: nextExpanded };
}

const memoryLayoutFallback = new Map<string, BotsPaneLayoutState>();

interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getLocalStorageSafe(): LocalStorageLike | null {
  try {
    const g = globalThis as unknown as { localStorage?: LocalStorageLike };
    if (g && g.localStorage && typeof g.localStorage.getItem === "function") {
      return g.localStorage;
    }
  } catch {
    // ignore headless/restricted storage errors
  }
  return null;
}

export function loadBotsLayout(spaceId: string): BotsPaneLayoutState {
  const key = botsLayoutStorageKey(spaceId);
  const storage = getLocalStorageSafe();
  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<BotsPaneLayoutState>;
        const lastExpanded = clampBotsRosterWidth(
          typeof parsed.lastExpandedWidth === "number"
            ? parsed.lastExpandedWidth
            : BOTS_ROSTER_DEFAULT_WIDTH,
        );
        const rosterWidth = clampBotsRosterWidth(
          typeof parsed.rosterWidth === "number" ? parsed.rosterWidth : lastExpanded,
        );
        return {
          rosterWidth,
          lastExpandedWidth: lastExpanded,
          rosterCollapsed: Boolean(parsed.rosterCollapsed),
          lastThreadId: typeof parsed.lastThreadId === "string" ? parsed.lastThreadId : null,
        };
      }
    } catch {
      // ignore corrupted entry
    }
  }
  return (
    memoryLayoutFallback.get(key) ?? {
      rosterWidth: BOTS_ROSTER_DEFAULT_WIDTH,
      lastExpandedWidth: BOTS_ROSTER_DEFAULT_WIDTH,
      rosterCollapsed: false,
      lastThreadId: null,
    }
  );
}

export function saveBotsLayout(spaceId: string, state: BotsPaneLayoutState): void {
  const key = botsLayoutStorageKey(spaceId);
  memoryLayoutFallback.set(key, state);
  const storage = getLocalStorageSafe();
  if (storage) {
    try {
      storage.setItem(key, JSON.stringify(state));
    } catch {
      // ignore quota/headless errors
    }
  }
}

/* ── ZC-17: Bounded Scroll-Position Cache (LRU 20 threads) ────────────── */

export interface ThreadScrollSnapshot {
  index: number;
  offset: number;
  atBottom: boolean;
}

export interface ThreadScrollCache {
  get: (threadId: string) => ThreadScrollSnapshot | undefined;
  set: (threadId: string, snap: ThreadScrollSnapshot) => void;
  delete: (threadId: string) => void;
}

export function createThreadScrollCache(maxEntries = 20): ThreadScrollCache {
  const map = new Map<string, ThreadScrollSnapshot>();
  return {
    get(threadId: string) {
      const value = map.get(threadId);
      if (!value) return undefined;
      map.delete(threadId);
      map.set(threadId, value);
      return value;
    },
    set(threadId: string, snap: ThreadScrollSnapshot) {
      if (map.has(threadId)) map.delete(threadId);
      map.set(threadId, snap);
      if (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    },
    delete(threadId: string) {
      map.delete(threadId);
    },
  };
}

/* ── ZC-14: Live-Only Entrance Motion Tracker ─────────────────────────── */

export interface LiveMessageTracker {
  seedHistorical: (ids: readonly string[]) => void;
  markLive: (id: string) => void;
  isLive: (id: string) => boolean;
  settle: (id: string) => void;
  reset: () => void;
}

export function createLiveMessageTracker(): LiveMessageTracker {
  const seen = new Set<string>();
  const live = new Set<string>();
  return {
    seedHistorical(ids) {
      for (const id of ids) {
        seen.add(id);
        live.delete(id);
      }
    },
    markLive(id) {
      if (!seen.has(id)) {
        seen.add(id);
        live.add(id);
      }
    },
    isLive(id) {
      return live.has(id);
    },
    settle(id) {
      seen.add(id);
      live.delete(id);
    },
    reset() {
      seen.clear();
      live.clear();
    },
  };
}

/* ── ZC-16: Context Token Estimation & Compact Summary ────────────────── */

function estimateCharsTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjkCount += 1;
  }
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 0.9 + otherCount / 3.8);
}

export function estimateBotThreadTokens(
  messages: readonly BotThreadMessage[],
  streamingReplies: readonly BotStreamingReply[],
): number {
  let total = 0;
  for (const msg of messages) {
    total += 12 + estimateCharsTokens(msg.content);
  }
  for (const s of streamingReplies) {
    total += estimateCharsTokens(s.content) + estimateCharsTokens(s.thinking ?? "");
  }
  return total;
}

export function buildCompactedThreadPrompt(messages: readonly BotThreadMessage[]): string {
  const recent = messages.slice(-8);
  const bullets = recent
    .map((m) => {
      const cleaned = m.content
        .replace(/```tool_trace[\s\S]*?```/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const excerpt = cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
      return `- [${m.sender_type}] ${excerpt}`;
    })
    .filter((line) => line.length > 10);
  return `请将以上历史对话压缩为简洁的上下文摘要（保留关键决策、代码路径与待办）：\n${bullets.join("\n")}`;
}

/* ── ZC-29: Structured Stream / Send Error Classification ─────────────── */

export type BotsRecoveryErrorKind =
  | "rate_limited"
  | "auth_failed"
  | "quota_exhausted"
  | "model_not_found"
  | "network"
  | "unknown";

export interface BotsStreamErrorState {
  kind: BotsRecoveryErrorKind;
  title: string;
  detail: string;
  httpStatus?: number;
  errorCode?: string;
  retryAfterSec?: number;
  providerId?: string;
  rawDetail?: string;
  canRetry: boolean;
  canSwitchModel: boolean;
  canOpenProviders: boolean;
}

export function classifyBotsError(err: unknown): BotsStreamErrorState {
  let status = 0;
  let code = "";
  let message = err instanceof Error ? err.message : String(err ?? "");
  let retryAfterSec: number | undefined;
  let providerId: string | undefined;
  let rawDetail = message;

  if (err instanceof ApiError) {
    status = err.status;
    code = (err.code ?? "").toLowerCase();
    const data = err.data as Record<string, unknown> | undefined;
    if (data && typeof data === "object") {
      if (typeof data.retry_after_sec === "number") retryAfterSec = data.retry_after_sec;
      else if (typeof data.retry_after_secs === "number") retryAfterSec = data.retry_after_secs;
      if (typeof data.provider_id === "string") providerId = data.provider_id;
      if (typeof data.error_code === "string" && !code) code = data.error_code.toLowerCase();
      rawDetail = JSON.stringify(data, null, 2);
    }
  } else if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.status === "number") status = rec.status;
    if (typeof rec.code === "string") code = rec.code.toLowerCase();
    if (typeof rec.retry_after_sec === "number") retryAfterSec = rec.retry_after_sec;
    if (typeof rec.retry_after_secs === "number") retryAfterSec = rec.retry_after_secs;
    if (typeof rec.provider_id === "string") providerId = rec.provider_id;
  }

  const lower = `${code} ${message}`.toLowerCase();

  if (
    status === 402 ||
    code.includes("quota") ||
    lower.includes("insufficient_quota") ||
    lower.includes("quota_exhausted") ||
    lower.includes("billing") ||
    lower.includes("额度")
  ) {
    return {
      kind: "quota_exhausted",
      title: "当前供应商额度已耗尽",
      detail: message || "上游返回配额不足，请切换健康备用模型或检查供应商账单额度。",
      httpStatus: status || 402,
      errorCode: code || "quota_exhausted",
      providerId,
      rawDetail,
      canRetry: false,
      canSwitchModel: true,
      canOpenProviders: true,
    };
  }

  if (
    status === 429 ||
    code.includes("rate_limit") ||
    lower.includes("rate_limited") ||
    lower.includes("too many requests") ||
    lower.includes("429")
  ) {
    return {
      kind: "rate_limited",
      title: "请求触发上游限流 (429)",
      detail: message || "上游模型服务繁忙，请稍后重试或切换备用模型。",
      httpStatus: 429,
      errorCode: code || "rate_limited",
      retryAfterSec: retryAfterSec && retryAfterSec > 0 ? Math.ceil(retryAfterSec) : 15,
      providerId,
      rawDetail,
      canRetry: true,
      canSwitchModel: true,
      canOpenProviders: false,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    code.includes("auth") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid_api_key") ||
    lower.includes("authentication")
  ) {
    return {
      kind: "auth_failed",
      title: "供应商凭据无效或已过期",
      detail: message || "请检查 API Key 与协议配置后重新测试连通性。",
      httpStatus: status || 401,
      errorCode: code || "auth_failed",
      providerId,
      rawDetail,
      canRetry: true,
      canSwitchModel: true,
      canOpenProviders: true,
    };
  }

  if (
    status === 404 ||
    code.includes("model_not_found") ||
    lower.includes("model_not_found") ||
    lower.includes("no enabled provider") ||
    lower.includes("does not exist")
  ) {
    return {
      kind: "model_not_found",
      title: "当前所选模型不可用",
      detail: message || "请切换其他已启用模型，或前往供应商设置刷新模型目录。",
      httpStatus: status || 404,
      errorCode: code || "model_not_found",
      providerId,
      rawDetail,
      canRetry: false,
      canSwitchModel: true,
      canOpenProviders: true,
    };
  }

  if (
    lower.includes("network") ||
    lower.includes("fetch") ||
    lower.includes("econn") ||
    lower.includes("timeout")
  ) {
    return {
      kind: "network",
      title: "网络连接异常",
      detail: message || "无法连接到服务端，请稍后重试。",
      httpStatus: status || undefined,
      errorCode: code || "network_error",
      rawDetail,
      canRetry: true,
      canSwitchModel: false,
      canOpenProviders: false,
    };
  }

  return {
    kind: "unknown",
    title: "本轮发送失败",
    detail: message || "请求未能完成，请重试或查看诊断详情。",
    httpStatus: status || undefined,
    errorCode: code || undefined,
    providerId,
    rawDetail,
    canRetry: true,
    canSwitchModel: true,
    canOpenProviders: status >= 500 || lower.includes("provider"),
  };
}

/* ── ZC-22: Space MemoryHub & Dynamic PG17 MCP Binding Helpers ────────── */

export const MEMORY_HUB_PLUGIN_ID = "core.memory";

export function mcpServerPluginId(serverId: string): string {
  return `mcp:${serverId}`;
}

export function isMcpServerCircuitOpen(server: McpServerSummary, nowMs = Date.now()): boolean {
  if (!server.circuit_open_until) return false;
  const ts = Date.parse(server.circuit_open_until);
  return Number.isFinite(ts) && ts > nowMs;
}

export interface MemoryHubDraftState {
  enabled: boolean;
  hitlRequired: boolean;
}

export function extractMemoryHubBinding(
  bindings: readonly BotPluginBinding[],
): MemoryHubDraftState {
  const existing = bindings.find((b) => b.plugin_id === MEMORY_HUB_PLUGIN_ID);
  return {
    enabled: existing ? existing.enabled : false,
    hitlRequired: existing ? existing.hitl_required : false,
  };
}

export interface BotMcpBindingDraftRow {
  serverId: string;
  pluginId: string;
  name: string;
  transport: string;
  serverEnabled: boolean;
  circuitOpen: boolean;
  totalTools: number;
  enabledTools: number;
  enabled: boolean;
  hitlRequired: boolean;
}

export function buildMcpServerDraftRows(
  mcpServers: readonly McpServerSummary[],
  bindings: readonly BotPluginBinding[],
  nowMs = Date.now(),
): BotMcpBindingDraftRow[] {
  const byPlugin = new Map<string, BotPluginBinding>();
  for (const b of bindings) {
    byPlugin.set(b.plugin_id, b);
  }
  return mcpServers.map((srv) => {
    const pluginId = mcpServerPluginId(srv.id);
    const existing = byPlugin.get(pluginId);
    const totalTools = srv.discovered_tools?.length ?? 0;
    const disabledSet = new Set(srv.disabled_tools ?? []);
    const enabledTools = (srv.discovered_tools ?? []).filter(
      (tool) => !disabledSet.has(tool.name),
    ).length;
    return {
      serverId: srv.id,
      pluginId,
      name: srv.name,
      transport: srv.transport,
      serverEnabled: srv.enabled,
      circuitOpen: isMcpServerCircuitOpen(srv, nowMs),
      totalTools,
      enabledTools,
      enabled: existing ? existing.enabled : false,
      hitlRequired: existing ? existing.hitl_required : false,
    };
  });
}

export function mergeAllBotBindingInputs(
  baseRows: readonly CapabilityDraftRow[],
  memoryHub: MemoryHubDraftState,
  mcpRows: readonly BotMcpBindingDraftRow[],
): BotPluginBindingInput[] {
  const result: BotPluginBindingInput[] = [];

  if (memoryHub.enabled) {
    result.push({
      plugin_id: MEMORY_HUB_PLUGIN_ID,
      plugin_driver: "builtin",
      allowed_capabilities: ["read"],
      required_role: "member",
      hitl_required: memoryHub.hitlRequired,
      enabled: true,
    });
  }

  for (const row of baseRows) {
    if (!row.enabled) continue;
    result.push({
      plugin_id: row.pluginId,
      plugin_driver: row.pluginDriver,
      allowed_capabilities: row.allowedCapabilities,
      required_role: row.requiredRole,
      hitl_required: row.hitlRequired,
      enabled: true,
    });
  }

  for (const mcp of mcpRows) {
    if (!mcp.enabled) continue;
    result.push({
      plugin_id: mcp.pluginId,
      plugin_driver: "mcp",
      allowed_capabilities: ["invoke"],
      required_role: "member",
      hitl_required: mcp.hitlRequired,
      enabled: true,
    });
  }

  return result;
}

/* ── ZC-32: Bot Duty Trigger Provider / Model / MCP Preflight ─────────── */

export interface BotTriggerPreflightIssue {
  code: "no_enabled_provider" | "bot_model_missing" | "mcp_circuit_open";
  blocking: boolean;
  message: string;
  action: "providers" | "mcp";
}

export interface BotTriggerPreflightResult {
  ready: boolean;
  blocked: boolean;
  issues: BotTriggerPreflightIssue[];
  blockingReason: string | null;
}

function isProviderEffective(provider: ProviderSummary): boolean {
  if (!provider.enabled) return false;
  if (provider.has_api_key) return true;
  if (provider.kind === "ollama") return true;
  const url = (provider.base_url ?? "").toLowerCase();
  return url.includes("127.0.0.1") || url.includes("localhost");
}

export function evaluateBotTriggerPreflight(input: {
  providers: readonly ProviderSummary[];
  providersLoaded: boolean;
  selectedBot: BotSummary | null;
  gatewayModels: readonly GatewayModelItem[];
  mcpServers: readonly McpServerSummary[];
  bindings: readonly BotPluginBinding[];
  nowMs?: number;
}): BotTriggerPreflightResult {
  const issues: BotTriggerPreflightIssue[] = [];
  const nowMs = input.nowMs ?? Date.now();

  const effectiveProviders = input.providers.filter(isProviderEffective);
  const hasEffectiveProvider = input.providersLoaded
    ? effectiveProviders.length > 0
    : input.gatewayModels.length > 0;

  if (!hasEffectiveProvider) {
    issues.push({
      code: "no_enabled_provider",
      blocking: true,
      message:
        "当前实例未配置已启用的有效模型供应商，已阻止启用值班触发器以避免静默降级为占位回复。",
      action: "providers",
    });
  }

  const botModel = input.selectedBot?.model?.trim();
  if (
    hasEffectiveProvider &&
    botModel &&
    input.gatewayModels.length > 0 &&
    !input.gatewayModels.some((m) => m.id === botModel)
  ) {
    issues.push({
      code: "bot_model_missing",
      blocking: false,
      message: `该同事绑定的模型「${botModel}」不在当前可用目录中，值班执行时将自动回退至全局默认模型。`,
      action: "providers",
    });
  }

  const boundPluginIds = new Set(
    input.bindings.filter((b) => b.enabled).map((b) => b.plugin_id),
  );
  const openCircuitServers = input.mcpServers.filter((srv) => {
    const isBound = boundPluginIds.has(mcpServerPluginId(srv.id)) || boundPluginIds.has("mcp");
    return isBound && (!srv.enabled || isMcpServerCircuitOpen(srv, nowMs));
  });
  if (openCircuitServers.length > 0) {
    const names = openCircuitServers.map((s) => s.name).join("、");
    issues.push({
      code: "mcp_circuit_open",
      blocking: false,
      message: `绑定的 MCP 服务（${names}）当前处于停用或熔断状态，可能影响值班工具调用。`,
      action: "mcp",
    });
  }

  const blocking = issues.find((i) => i.blocking);
  return {
    ready: issues.length === 0,
    blocked: Boolean(blocking),
    issues,
    blockingReason: blocking?.message ?? null,
  };
}
