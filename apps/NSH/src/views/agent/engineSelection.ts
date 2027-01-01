/**
 * Pure engine/model/mention selection helpers, per-conversation draft persistence
 * (40-entry LRU), and pinned thread persistence for the FDBase NSH Agent Workbench.
 */
import { Storage } from "nsh";
import type { HarnessAgentInfo } from "../../lib/types";

export const BUILTIN_ZEROCLAW_ID = "zeroclaw";
export const BUILTIN_ZEROCLAW_ENGINE_ID = `harness:${BUILTIN_ZEROCLAW_ID}`;
export const PREFERRED_ENGINE_STORAGE_KEY = "fdbase.agent.preferredEngine.v1";
export const THREAD_DRAFTS_STORAGE_KEY = "fdbase.agent.threadDrafts.v1";
export const PINNED_THREADS_STORAGE_KEY = "fdbase.agent.pinnedThreads.v1";
export const MAX_PERSISTED_THREAD_DRAFTS = 40;

const FLAGSHIP_HARNESS_IDS = new Set([BUILTIN_ZEROCLAW_ID, "claude", "codex", "pi"]);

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

/* ── Per-Conversation Draft Persistence (40-entry LRU) ────────────────── */

interface ThreadDraftEntry {
  id: string;
  draft: string;
  updatedAt: number;
}

let draftMutationQueue: Promise<void> = Promise.resolve();

function parseStoredDraftEntries(raw: string | null): ThreadDraftEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const seen = new Set<string>();
      const entries: ThreadDraftEntry[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        const draft = typeof rec.draft === "string" ? rec.draft : "";
        const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
        if (!id || !draft.trim() || seen.has(id)) continue;
        seen.add(id);
        entries.push({ id, draft, updatedAt });
      }
      return entries.slice(-MAX_PERSISTED_THREAD_DRAFTS);
    }
    if (parsed && typeof parsed === "object") {
      const entries: ThreadDraftEntry[] = [];
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        const id = key.trim();
        if (!id || typeof val !== "string" || !val.trim()) continue;
        entries.push({ id, draft: val, updatedAt: 0 });
      }
      return entries.slice(-MAX_PERSISTED_THREAD_DRAFTS);
    }
    return [];
  } catch {
    return [];
  }
}

async function loadDraftEntries(): Promise<ThreadDraftEntry[]> {
  try {
    const raw = await Storage.getItem(THREAD_DRAFTS_STORAGE_KEY);
    return parseStoredDraftEntries(typeof raw === "string" ? raw : null);
  } catch {
    return [];
  }
}

function enqueueDraftMutation(mutator: (entries: ThreadDraftEntry[]) => ThreadDraftEntry[]): Promise<void> {
  const next = draftMutationQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        const current = await loadDraftEntries();
        const updated = mutator(current).slice(-MAX_PERSISTED_THREAD_DRAFTS);
        await Storage.setItem(THREAD_DRAFTS_STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // ignore storage unavailable in headless mode
      }
    });
  draftMutationQueue = next;
  return next;
}

/** Reads the persisted draft text for a conversation (or empty string if absent). */
export async function readThreadDraft(conversationId: string): Promise<string> {
  const id = conversationId.trim();
  if (!id) return "";
  await draftMutationQueue.catch(() => undefined);
  const entries = await loadDraftEntries();
  return entries.find((e) => e.id === id)?.draft ?? "";
}

/** Persists a conversation draft with 40-entry LRU eviction; empty drafts remove the entry. */
export function writeThreadDraft(conversationId: string, draft: string): Promise<void> {
  const id = conversationId.trim();
  if (!id) return Promise.resolve();
  return enqueueDraftMutation((entries) => {
    const without = entries.filter((e) => e.id !== id);
    if (!draft.trim()) {
      return without;
    }
    return [...without, { id, draft, updatedAt: Date.now() }];
  });
}

/** Removes the persisted draft for a conversation. */
export function clearThreadDraft(conversationId: string): Promise<void> {
  const id = conversationId.trim();
  if (!id) return Promise.resolve();
  return enqueueDraftMutation((entries) => entries.filter((e) => e.id !== id));
}

/* ── Pinned Threads Persistence ───────────────────────────────────────── */

function normalizePinnedThreadIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Reads the persisted list of pinned conversation IDs. */
export async function readPinnedThreadIds(): Promise<string[]> {
  try {
    const raw = await Storage.getItem(PINNED_THREADS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizePinnedThreadIds(parsed);
  } catch {
    return [];
  }
}

/** Persists the normalized, deduplicated list of pinned conversation IDs. */
export async function writePinnedThreadIds(ids: readonly string[]): Promise<void> {
  const clean = normalizePinnedThreadIds(ids);
  try {
    await Storage.setItem(PINNED_THREADS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // ignore storage unavailable in headless mode
  }
}

/** Pure toggle reducer for pinned thread IDs: unpins if present, otherwise pins to the top. */
export function togglePinnedThreadId(pinnedIds: readonly string[], threadId: string): string[] {
  const id = threadId.trim();
  const normalized = normalizePinnedThreadIds(pinnedIds);
  if (!id) return normalized;
  if (normalized.includes(id)) {
    return normalized.filter((item) => item !== id);
  }
  return [id, ...normalized];
}
