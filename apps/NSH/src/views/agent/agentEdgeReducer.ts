/**
 * Pure reducers, ZeroClaw engine sorting/resolution, transcript & scroll persistence,
 * and EdgeEvent envelope reducer extracted from `agentState.ts` to keep every module <= 900 lines.
 */
import { Storage } from "nsh";
import { t } from "../../lib/i18n";
import type {
  ChatMessage,
  ChatToolCall,
  EdgeEventEnvelope,
  EffectiveRuntimeSnapshot,
  HarnessAgentInfo,
} from "../../lib/types";
import type { AskUserQuestionItem, AskUserQuestionRequest } from "./AskUserQuestionCard";
import type {
  EdgeEventApplyResult,
  PendingPermissionRequest,
  SavedScrollPosition,
} from "./agentTypes";
import { classifyStreamError } from "./zcodeChatModel";

/** Extracts `@slug` and `@all` mentions from a prompt string. */
export function extractMentions(text: string): string[] {
  const matches = text.match(/@([a-zA-Z0-9_-]+)/g) ?? [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const m of matches) {
    const slug = m.slice(1).toLowerCase();
    if (!seen.has(slug)) {
      seen.add(slug);
      result.push(slug);
    }
  }
  return result;
}

/** Appends `@slug ` or `@all ` cleanly to an existing composer string. */
export function appendMentionToken(current: string, handle: string): string {
  const token = `@${handle} `;
  if (!current.trim()) return token;
  if (current.endsWith("@")) return `${current.slice(0, -1)}${token}`;
  if (current.endsWith(" ")) return `${current}${token}`;
  return `${current} ${token}`;
}

export const LOCAL_TRANSCRIPT_PREFIX = "fdbase.agent.transcript.";
export const MAX_PERSISTED_LOCAL_MESSAGES = 200;
export const BUILTIN_ZEROCLAW_ID = "zeroclaw";
export const BUILTIN_ZEROCLAW_ENGINE_ID = `harness:${BUILTIN_ZEROCLAW_ID}`;
export const PREFERRED_ENGINE_STORAGE_KEY = "fdbase.agent.preferredEngine.v1";
export const PINNED_THREADS_STORAGE_KEY = "fdbase.agent.pinnedThreads.v1";
export const SCROLL_POSITIONS_STORAGE_KEY = "fdbase.agent.scrollPositions.v1";
export const MAX_CACHED_SCROLL_POSITIONS = 20;

const FLAGSHIP_HARNESS_IDS = new Set([BUILTIN_ZEROCLAW_ID, "claude", "codex", "pi"]);

export function isBuiltinZeroClawHarness(agent: Pick<HarnessAgentInfo, "id">): boolean {
  return agent.id.trim().toLowerCase() === BUILTIN_ZEROCLAW_ID;
}

export function formatHarnessAgentName(agent: Pick<HarnessAgentInfo, "id" | "name">): string {
  if (isBuiltinZeroClawHarness(agent)) {
    return "FDBase 内置";
  }
  return agent.name?.trim() || agent.id;
}

/**
 * Normalizes engine identifiers for `<EngineIcon>` so built-in `zeroclaw` / `harness:zeroclaw`
 * reuses `apps/NSH/assets/icons/agents/fdbase.svg` without extra icon wrappers.
 */
export function resolveAgentEngineIconId(engineId: string | null | undefined): string {
  if (!engineId) return "space:default";
  const trimmed = engineId.trim();
  if (!trimmed) return "space:default";
  const norm = trimmed.toLowerCase();
  const bare = norm.startsWith("harness:") ? norm.slice("harness:".length) : norm;
  if (
    bare === BUILTIN_ZEROCLAW_ID ||
    bare.startsWith(`${BUILTIN_ZEROCLAW_ID}-`) ||
    bare.startsWith(`${BUILTIN_ZEROCLAW_ID}_`) ||
    bare === "builtin"
  ) {
    return "fdbase";
  }
  return trimmed;
}

/**
 * ZC-11: Always pins built-in `zeroclaw` at the top of L1 local engines unless the user
 * explicitly chose a preferred external CLI engine (which then surfaces first for quick switching).
 */
export function sortAvailableHarnesses(
  list: HarnessAgentInfo[],
  preferredEngineId?: string | null,
): HarnessAgentInfo[] {
  const preferredAgentId =
    preferredEngineId && preferredEngineId.startsWith("harness:")
      ? preferredEngineId.slice("harness:".length).toLowerCase()
      : null;
  const ready = list
    .filter((h) => h.available)
    .map((h) => ({
      ...h,
      name: formatHarnessAgentName(h),
    }));

  return [...ready].sort((a, b) => {
    const aId = a.id.toLowerCase();
    const bId = b.id.toLowerCase();
    const aPref = preferredAgentId !== null && aId === preferredAgentId;
    const bPref = preferredAgentId !== null && bId === preferredAgentId;
    if (aPref !== bPref) return aPref ? -1 : 1;

    // Built-in ZeroClaw always pinned at top of default local engine ordering (ZC-11)
    const aBuiltin = isBuiltinZeroClawHarness(a);
    const bBuiltin = isBuiltinZeroClawHarness(b);
    if (aBuiltin !== bBuiltin) return aBuiltin ? -1 : 1;

    const aFlagship = FLAGSHIP_HARNESS_IDS.has(aId) || a.tier === "L1";
    const bFlagship = FLAGSHIP_HARNESS_IDS.has(bId) || b.tier === "L1";
    if (aFlagship !== bFlagship) return aFlagship ? -1 : 1;

    return 0;
  });
}

export function resolveDefaultEngineSelection(params: {
  harnesses: HarnessAgentInfo[];
  hasLocalWorkspace: boolean;
  preferredEngineId: string | null;
  currentEngineId: string;
  userTouched: boolean;
}): string {
  const available = params.harnesses.filter((h) => h.available);
  const hasBuiltin = available.some((h) => isBuiltinZeroClawHarness(h));
  const isSelectable = (engineId: string): boolean => {
    if (!engineId || engineId === "space:default") return true;
    if (engineId.startsWith("harness:")) {
      const target = engineId.slice("harness:".length).toLowerCase();
      return available.some((h) => h.id.toLowerCase() === target);
    }
    return true;
  };

  if (params.userTouched && isSelectable(params.currentEngineId)) {
    return params.currentEngineId;
  }
  if (params.preferredEngineId && isSelectable(params.preferredEngineId)) {
    return params.preferredEngineId;
  }
  // ZC-11: Pin built-in ZeroClaw as default local engine whenever a local workspace & ZeroClaw are available
  if (params.hasLocalWorkspace && hasBuiltin) {
    return BUILTIN_ZEROCLAW_ENGINE_ID;
  }
  if (params.currentEngineId.startsWith("harness:") && !isSelectable(params.currentEngineId)) {
    return params.hasLocalWorkspace && hasBuiltin
      ? BUILTIN_ZEROCLAW_ENGINE_ID
      : "space:default";
  }
  return params.currentEngineId;
}

export async function readPreferredEngine(): Promise<string | null> {
  try {
    const raw = await Storage.getItem(PREFERRED_ENGINE_STORAGE_KEY);
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed || null;
  } catch {
    return null;
  }
}

export function writePreferredEngine(engineId: string): void {
  try {
    void Storage.setItem(PREFERRED_ENGINE_STORAGE_KEY, engineId.trim()).catch(() => undefined);
  } catch {
    // ignore storage unavailable in headless mode
  }
}

export async function readPinnedThreadIds(): Promise<string[]> {
  try {
    const raw = await Storage.getItem(PINNED_THREADS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function writePinnedThreadIds(ids: string[]): void {
  try {
    void Storage.setItem(PINNED_THREADS_STORAGE_KEY, JSON.stringify(ids)).catch(() => undefined);
  } catch {
    // ignore
  }
}

export async function readSavedScrollPositions(): Promise<Record<string, SavedScrollPosition>> {
  try {
    const raw = await Storage.getItem(SCROLL_POSITIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Record<string, SavedScrollPosition>;
  } catch {
    return {};
  }
}

export function writeSavedScrollPositions(map: Map<string, SavedScrollPosition>): void {
  try {
    const entries = Array.from(map.entries()).slice(-MAX_CACHED_SCROLL_POSITIONS);
    const obj = Object.fromEntries(entries);
    void Storage.setItem(SCROLL_POSITIONS_STORAGE_KEY, JSON.stringify(obj)).catch(() => undefined);
  } catch {
    // ignore
  }
}

export function formatPayloadValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

/** Merges server-fetched messages with persisted local harness messages without duplicates. */
export function mergeConversationMessages(
  serverMsgs: ChatMessage[],
  localMsgs: ChatMessage[],
): ChatMessage[] {
  if (localMsgs.length === 0) return serverMsgs;
  if (serverMsgs.length === 0) return localMsgs;
  const seen = new Set(serverMsgs.map((m) => m.id));
  const merged = [...serverMsgs];
  for (const lm of localMsgs) {
    if (!seen.has(lm.id)) {
      seen.add(lm.id);
      merged.push(lm);
    }
  }
  return merged.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function readPersistedTranscript(convId: string): Promise<ChatMessage[]> {
  if (!convId) return [];
  try {
    const raw = await Storage.getItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as ChatMessage[];
  } catch {
    return [];
  }
}

export function writePersistedTranscript(convId: string, list: ChatMessage[]): void {
  if (!convId) return;
  try {
    const trimmed = list.slice(-MAX_PERSISTED_LOCAL_MESSAGES).map((m) => ({
      ...m,
      streaming: false,
    }));
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, JSON.stringify(trimmed)).catch(
      () => undefined,
    );
  } catch {
    // ignore storage unavailable in headless mode
  }
}

export function clearPersistedTranscript(convId: string): void {
  if (!convId) return;
  try {
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, "[]").catch(() => undefined);
  } catch {
    // ignore
  }
}

function parseQuestionItems(raw: unknown): AskUserQuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: AskUserQuestionItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const prompt = String(rec.prompt ?? rec.question ?? "").trim();
    if (!prompt) continue;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOpts
      .map((opt, idx) => {
        if (typeof opt === "string") return { id: `opt-${idx}`, label: opt };
        if (opt && typeof opt === "object") {
          const o = opt as Record<string, unknown>;
          return {
            id: String(o.id ?? o.value ?? `opt-${idx}`),
            label: String(o.label ?? o.title ?? o.value ?? `Option ${idx + 1}`),
            description: typeof o.description === "string" ? o.description : undefined,
          };
        }
        return null;
      })
      .filter((x): x is { id: string; label: string; description?: string } => x !== null);
    out.push({
      id: String(rec.id ?? `q-${i}`),
      prompt,
      multiSelect: Boolean(rec.multiSelect ?? rec.multi_select),
      options,
      defaultOptionId: typeof rec.defaultOptionId === "string" ? rec.defaultOptionId : undefined,
      allowCustom: rec.allowCustom !== false,
    });
  }
  return out;
}

/** Applies a single EdgeEvent envelope to workbench message / permission / runtime state. */
export function applyEdgeEventToMessages(
  messages: ChatMessage[],
  permissions: PendingPermissionRequest[],
  ev: EdgeEventEnvelope,
  conversationId: string,
): EdgeEventApplyResult {
  const payload = ev.payload ?? {};
  const runId = String(payload.runId ?? payload.run_id ?? "");
  const rawEvType = ev.event_type.toLowerCase();

  if (rawEvType === "local_run_runtime_snapshot") {
    const snap = payload.snapshot as EffectiveRuntimeSnapshot | undefined;
    return {
      messages,
      permissions,
      finished: false,
      runtimeSnapshot: snap,
    };
  }

  if (rawEvType === "runtime_config_changed") {
    const epoch = typeof payload.configEpoch === "number" ? payload.configEpoch : undefined;
    return {
      messages,
      permissions,
      finished: false,
      configChangedEpoch: epoch,
    };
  }

  if (rawEvType === "local_run_fallback") {
    const fromEngine = String(payload.fromEngine ?? payload.fromProfileId ?? "");
    const toEngine = String(payload.toEngine ?? payload.toProfileId ?? "");
    const reason = String(payload.reason ?? "");
    return {
      messages,
      permissions,
      finished: false,
      fallbackNotice: { fromEngine, toEngine, reason },
    };
  }

  let evType = rawEvType;
  if (rawEvType === "local_run_event") {
    const innerType =
      typeof payload.type === "string"
        ? payload.type.toLowerCase()
        : typeof payload.kind === "string"
          ? payload.kind.toLowerCase()
          : "";
    if (innerType) {
      evType = innerType;
    } else if (
      typeof payload.text === "string" ||
      typeof payload.delta === "string" ||
      typeof payload.content === "string"
    ) {
      evType = "text_delta";
    }
  }

  const ensureAssistantMsg = (list: ChatMessage[]): ChatMessage[] => {
    const last = list[list.length - 1];
    if (
      last &&
      last.role === "assistant" &&
      (last.streaming || (runId && last.id === `run-${runId}`))
    ) {
      return list;
    }
    return [
      ...list,
      {
        id: runId ? `run-${runId}` : `msg-${Date.now()}`,
        conversation_id: conversationId,
        role: "assistant",
        content: "",
        streaming: true,
        tool_calls: [],
        created_at: new Date().toISOString(),
      },
    ];
  };

  if (
    evType === "run.delta" ||
    evType === "local_run_delta" ||
    evType === "text_delta" ||
    evType === "delta" ||
    evType === "output_delta" ||
    evType === "stdout" ||
    evType === "assistant_delta"
  ) {
    const chunk = String(payload.text ?? payload.delta ?? payload.content ?? "");
    if (!chunk) return { messages, permissions, finished: false };
    const base = ensureAssistantMsg(messages);
    const updated = base.map((m, idx) =>
      idx === base.length - 1
        ? {
            ...m,
            content: `${m.content}${chunk}`,
            thinking_done: m.thinking ? true : m.thinking_done,
            streaming: true,
          }
        : m,
    );
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.thinking" || evType === "thinking_delta") {
    const chunk = String(payload.text ?? payload.delta ?? "");
    const elapsedMs = typeof payload.elapsed_ms === "number" ? payload.elapsed_ms : undefined;
    if (!chunk && elapsedMs === undefined) return { messages, permissions, finished: false };
    const base = ensureAssistantMsg(messages);
    const updated = base.map((m, idx) =>
      idx === base.length - 1
        ? {
            ...m,
            thinking: `${m.thinking ?? ""}${chunk}`,
            thinking_done: Boolean(payload.done),
            thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
            streaming: true,
          }
        : m,
    );
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.tool_call" || evType === "tool_call") {
    const toolId = String(payload.toolCallId ?? payload.tool_call_id ?? `tool-${Date.now()}`);
    const toolName = String(payload.toolName ?? payload.tool_name ?? "tool");
    const statusRaw = typeof payload.status === "string" ? payload.status.toLowerCase() : "";
    const status: ChatToolCall["status"] =
      statusRaw === "failed" || statusRaw === "error"
        ? "failed"
        : statusRaw === "completed" || statusRaw === "done"
          ? "completed"
          : "running";
    const summary =
      typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim()
        : status === "failed"
          ? t("agent.status.failed")
          : status === "completed"
            ? t("agent.status.done")
            : t("agent.status.running");
    const rawArgs = payload.args ?? payload.input ?? payload.arguments;
    const args =
      rawArgs !== undefined && rawArgs !== null ? formatPayloadValue(rawArgs) : undefined;
    const base = ensureAssistantMsg(messages);
    const nextTool = {
      id: toolId,
      name: toolName,
      status,
      summary,
      args,
      started_at: ev.ts_ms || Date.now(),
      parent_tool_call_id:
        typeof (payload.parentToolCallId ?? payload.parent_tool_call_id) === "string"
          ? String(payload.parentToolCallId ?? payload.parent_tool_call_id)
          : undefined,
      subagent_type:
        typeof (payload.subagentType ?? payload.subagent_type) === "string"
          ? String(payload.subagentType ?? payload.subagent_type)
          : undefined,
      background_task_id:
        typeof (payload.backgroundTaskId ?? payload.background_task_id) === "string"
          ? String(payload.backgroundTaskId ?? payload.background_task_id)
          : undefined,
    } as ChatToolCall;
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1) return m;
      const existing = m.tool_calls ?? [];
      const found = existing.some((tc) => tc.id === toolId);
      return {
        ...m,
        tool_calls: found
          ? existing.map((tc) => (tc.id === toolId ? { ...tc, ...nextTool } : tc))
          : [...existing, nextTool],
      };
    });
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.tool_result" || evType === "tool_result") {
    const toolId = String(payload.toolCallId ?? payload.tool_call_id ?? "");
    const toolName = String(payload.toolName ?? payload.tool_name ?? "tool");
    const isErr = Boolean(payload.isError ?? payload.is_error);
    const output =
      payload.output !== undefined && payload.output !== null
        ? formatPayloadValue(payload.output)
        : undefined;
    const durationRaw = payload.duration_ms ?? payload.durationMs;
    const explicitDuration = typeof durationRaw === "number" ? durationRaw : undefined;
    const base = ensureAssistantMsg(messages);
    const nextStatus: ChatToolCall["status"] = isErr ? "failed" : "completed";
    const nextSummary = isErr ? t("agent.status.failed") : t("agent.status.done");
    const resultSummary =
      typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim()
        : undefined;
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1) return m;
      const calls = m.tool_calls ?? [];
      let matched = false;
      const mapped = calls.map((tc) => {
        if (tc.id === toolId || (!toolId && !matched && tc.status === "running")) {
          matched = true;
          const computedDur =
            explicitDuration ??
            (tc.started_at && ev.ts_ms >= tc.started_at ? ev.ts_ms - tc.started_at : tc.duration_ms);
          const hasDescriptiveSummary =
            Boolean(tc.summary) &&
            tc.summary !== t("agent.status.running") &&
            tc.summary !== t("agent.status.done") &&
            tc.summary !== t("agent.status.failed");
          return {
            ...tc,
            status: nextStatus,
            summary: resultSummary ?? (hasDescriptiveSummary ? tc.summary : nextSummary),
            output,
            error: isErr ? output ?? t("agent.status.failed") : undefined,
            duration_ms: computedDur,
          };
        }
        return tc;
      });
      if (!matched && toolId) {
        mapped.push({
          id: toolId,
          name: toolName,
          status: nextStatus,
          summary: nextSummary,
          output,
          error: isErr ? output ?? t("agent.status.failed") : undefined,
          duration_ms: explicitDuration,
        });
      }
      return {
        ...m,
        tool_calls: mapped,
      };
    });
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "permission.requested" || evType === "permission_request") {
    const requestId = String(payload.requestId ?? payload.request_id ?? `perm-${Date.now()}`);
    if (permissions.some((p) => p.requestId === requestId)) {
      return { messages, permissions, finished: false };
    }
    const riskRaw = String(
      payload.riskLevel ?? payload.risk_level ?? payload.rawKind ?? "medium",
    ).toLowerCase();
    const riskLevel: "low" | "medium" | "high" =
      riskRaw === "low" || riskRaw === "high" ? riskRaw : "medium";
    const previewSource =
      payload.payloadPreview ?? payload.command ?? payload.input ?? payload.description ?? "";
    const nextPerm: PendingPermissionRequest = {
      requestId,
      runId,
      toolName: String(payload.toolName ?? payload.tool_name ?? "workspace.exec"),
      title: String(payload.title ?? payload.description ?? t("agent.err.execCmd")),
      payloadPreview: formatPayloadValue(previewSource),
      riskLevel,
      status: "pending",
      isLive: true,
    };
    return { messages, permissions: [...permissions, nextPerm], finished: false };
  }

  if (evType === "ask_user_question" || evType === "question_request" || evType === "elicitation") {
    const requestId = String(payload.requestId ?? payload.request_id ?? `ask-${Date.now()}`);
    const questions = parseQuestionItems(payload.questions);
    if (questions.length > 0) {
      const req: AskUserQuestionRequest = {
        requestId,
        conversationId,
        title: typeof payload.title === "string" ? payload.title : undefined,
        questions,
        status: "pending",
        autoContinueEnabled: payload.autoContinueEnabled !== false,
      };
      return { messages, permissions, finished: false, questionRequest: req };
    }
  }

  if (evType === "run.diff_patch" || evType === "diff_patch") {
    const patch = String(payload.diff ?? payload.patch ?? "");
    return { messages, permissions, finished: false, diffPatch: patch || undefined };
  }

  if (evType === "usage" || evType === "run.usage") {
    return { messages, permissions, finished: false, usageUpdated: true };
  }

  if (
    evType === "done" ||
    evType === "run.completed" ||
    evType === "run_completed" ||
    evType === "run.cancelled" ||
    evType === "run_cancelled"
  ) {
    const finalContent = typeof payload.content === "string" ? payload.content : "";
    const base = finalContent && messages.length === 0 ? ensureAssistantMsg(messages) : messages;
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1 || m.role !== "assistant") return m;
      return {
        ...m,
        content: m.content || finalContent,
        thinking_done: m.thinking ? true : m.thinking_done,
        streaming: false,
        tool_calls: (m.tool_calls ?? []).map((tc) =>
          tc.status === "running"
            ? { ...tc, status: "completed" as const, summary: t("agent.status.done") }
            : tc,
        ),
      };
    });
    return {
      messages: updated,
      permissions,
      finished: true,
      usageUpdated: Boolean(payload.usage),
    };
  }

  if (evType === "error" || evType === "run.failed" || evType === "run_failed") {
    const errMsg = String(
      payload.message ?? payload.error ?? payload.code ?? t("agent.err.execFailed"),
    );
    const recoverable = payload.recoverable === true;
    const base = ensureAssistantMsg(messages);
    const targetLast = base[base.length - 1];
    const hasPartial = Boolean(targetLast?.content && targetLast.content.trim().length > 0);
    const streamError = classifyStreamError({
      message: errMsg,
      code: typeof payload.code === "string" ? payload.code : undefined,
      status: typeof payload.http_status === "number" ? payload.http_status : undefined,
      retryAfterSecs:
        typeof payload.retry_after_secs === "number" ? payload.retry_after_secs : undefined,
      data: payload,
      partialPreserved: hasPartial,
      messageId: targetLast?.id,
    });
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1 || m.role !== "assistant") return m;
      // ZC-29: NEVER corrupt partial reply content; only keep empty-body fallback for unit compatibility
      const nextContent = hasPartial
        ? m.content
        : errMsg
          ? t("agent.err.inlinePrefix", { msg: errMsg })
          : m.content;
      return {
        ...m,
        content: nextContent,
        thinking_done: m.thinking && !recoverable ? true : m.thinking_done,
        streaming: recoverable,
        tool_calls: recoverable
          ? m.tool_calls
          : (m.tool_calls ?? []).map((tc) =>
              tc.status === "running"
                ? { ...tc, status: "failed" as const, summary: t("agent.status.failed") }
                : tc,
            ),
      };
    });
    return {
      messages: updated,
      permissions,
      finished: !recoverable,
      streamError,
    };
  }

  return { messages, permissions, finished: false };
}
