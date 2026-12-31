import {
  getHarnessRegistry,
  type AcpRegistryAgent,
  type DesktopEdgeEvent,
} from '../api/desktopBridge.ts';
import type { ToolTraceStep } from './chat/ThinkingRow';

/* ==========================================================================
   Local Harness Preferences (`fdbase.localHarnessPrefs.v1`)
   Compatible with Extensions Center (`fdbase:harness-prefs-changed`).
   ========================================================================== */

export const LOCAL_HARNESS_PREFS_KEY = 'fdbase.localHarnessPrefs.v1';
export const LOCAL_HARNESS_PREFS_EVENT = 'fdbase:harness-prefs-changed';

export interface LocalHarnessPrefs {
  readonly disabledIds: ReadonlySet<string>;
  readonly enabledMap: Readonly<Record<string, boolean>> | null;
  readonly enabledIds: ReadonlySet<string> | null;
  readonly defaultEngineId: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function toStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function toBoolRecord(value: unknown): Record<string, boolean> | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface LocalHarnessStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getDefaultStorage(): LocalHarnessStorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readLocalHarnessPrefs(
  storage?: LocalHarnessStorageLike | null,
): LocalHarnessPrefs {
  const empty: LocalHarnessPrefs = {
    disabledIds: new Set(),
    enabledMap: null,
    enabledIds: null,
    defaultEngineId: null,
  };
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return empty;
  try {
    const raw = store.getItem(LOCAL_HARNESS_PREFS_KEY);
    if (!raw) return empty;
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return empty;

    const disabledArr =
      toStringArray(parsed.disabledIds) ??
      toStringArray(parsed.disabled) ??
      [];
    const enabledMap =
      toBoolRecord(parsed.enabledMap) ??
      toBoolRecord(parsed.enabled) ??
      toBoolRecord(parsed.enabledById);
    const enabledArr = toStringArray(parsed.enabledIds);

    const rawDefault =
      typeof parsed.defaultEngineId === 'string'
        ? parsed.defaultEngineId
        : typeof parsed.defaultId === 'string'
          ? parsed.defaultId
          : typeof parsed.defaultEngine === 'string'
            ? parsed.defaultEngine
            : '';

    return {
      disabledIds: new Set(disabledArr),
      enabledMap,
      enabledIds: enabledArr ? new Set(enabledArr) : null,
      defaultEngineId: rawDefault.trim() || null,
    };
  } catch {
    return empty;
  }
}

export function saveLocalHarnessDefaultEngine(
  engineId: string | null,
  storage?: LocalHarnessStorageLike | null,
): void {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return;
  try {
    const raw = store.getItem(LOCAL_HARNESS_PREFS_KEY);
    const parsed = raw ? asRecord(JSON.parse(raw)) : null;
    const next: Record<string, unknown> = parsed ? { ...parsed } : {};
    const trimmed = typeof engineId === 'string' ? engineId.trim() : '';
    if (trimmed) {
      next.defaultEngineId = trimmed;
    } else {
      delete next.defaultEngineId;
    }
    store.setItem(LOCAL_HARNESS_PREFS_KEY, JSON.stringify(next));
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(LOCAL_HARNESS_PREFS_EVENT));
    }
  } catch {
    // Ignore storage quota or serialization errors.
  }
}

export function isLocalHarnessEnabled(
  agentId: string,
  prefs: LocalHarnessPrefs,
): boolean {
  if (prefs.disabledIds.has(agentId)) return false;
  if (prefs.enabledMap && agentId in prefs.enabledMap) {
    return prefs.enabledMap[agentId];
  }
  if (prefs.enabledIds !== null) {
    return prefs.enabledIds.has(agentId);
  }
  return true;
}

export function subscribeLocalHarnessPrefsChanged(
  listener: () => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = () => listener();
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === null || ev.key === LOCAL_HARNESS_PREFS_KEY) {
      listener();
    }
  };
  window.addEventListener(LOCAL_HARNESS_PREFS_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(LOCAL_HARNESS_PREFS_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

/* ==========================================================================
   Available Local Harness Catalog Helpers
   ========================================================================== */

export interface EnabledLocalHarness {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly isFlagship: boolean;
}

export const BUILTIN_ZEROCLAW_ID = 'zeroclaw';

export const FLAGSHIP_IDS: ReadonlySet<string> = new Set([
  BUILTIN_ZEROCLAW_ID,
  'claude',
  'codex',
  'pi',
]);

const FRIENDLY_NAMES: Readonly<Record<string, string>> = {
  [BUILTIN_ZEROCLAW_ID]: 'FDBase 内置',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi Agent',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  goose: 'Goose',
  cline: 'Cline',
  'cursor-agent': 'Cursor Agent',
};

export function isBuiltinZeroClawAgent(
  agent: Pick<AcpRegistryAgent, 'id' | 'protocol'>,
): boolean {
  return (
    agent.id.trim().toLowerCase() === BUILTIN_ZEROCLAW_ID ||
    agent.protocol === 'zeroclaw-builtin'
  );
}

export function formatHarnessDisplayName(agent: AcpRegistryAgent): string {
  const known = FRIENDLY_NAMES[agent.id.toLowerCase()];
  if (known) return known;
  return agent.name?.trim() || agent.id;
}

export function resolveEnabledLocalHarnesses(
  agents: readonly AcpRegistryAgent[],
  prefs: LocalHarnessPrefs,
): {
  readonly agents: readonly EnabledLocalHarness[];
  readonly defaultEngineId: string | null;
} {
  const ready = agents.filter(
    (a) => (a.available === true || a.installed === true) && isLocalHarnessEnabled(a.id, prefs),
  );

  const hasExternalReady = ready.some((a) => !isBuiltinZeroClawAgent(a));
  const builtinZeroClaw = ready.find((a) => isBuiltinZeroClawAgent(a)) ?? null;

  const resolvedDefault =
    prefs.defaultEngineId && ready.some((a) => a.id === prefs.defaultEngineId)
      ? prefs.defaultEngineId
      : !hasExternalReady && builtinZeroClaw
        ? builtinZeroClaw.id
        : null;

  const normalized: EnabledLocalHarness[] = ready.map((agent) => {
    const ext = agent as AcpRegistryAgent & { tier?: string };
    const isFlagship =
      FLAGSHIP_IDS.has(agent.id.toLowerCase()) ||
      ext.tier === 'l1' ||
      agent.protocol === 'native-l1' ||
      agent.protocol === 'zeroclaw-builtin';
    return {
      id: agent.id,
      label: formatHarnessDisplayName(agent),
      isDefault: resolvedDefault === agent.id,
      isFlagship,
    };
  });

  normalized.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (a.isFlagship !== b.isFlagship) return a.isFlagship ? -1 : 1;
    return a.label.localeCompare(b.label);
  });

  return { agents: normalized, defaultEngineId: resolvedDefault };
}

export async function loadEnabledLocalHarnesses(): Promise<{
  readonly agents: readonly EnabledLocalHarness[];
  readonly defaultEngineId: string | null;
}> {
  const prefs = readLocalHarnessPrefs();
  const snapshot = await getHarnessRegistry();
  if (!snapshot || !Array.isArray(snapshot.agents)) {
    return { agents: [], defaultEngineId: prefs.defaultEngineId };
  }
  return resolveEnabledLocalHarnesses(snapshot.agents, prefs);
}

export function basenamePath(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '');
  if (!trimmed) return rawPath || '/';
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/* ==========================================================================
   Safe `window.fdbaseDesktop` IPC Wrappers (Standalone-Safe)
   ========================================================================== */

export interface LocalRunStartPayload {
  readonly runId: string;
  readonly conversationId?: string;
  readonly engine: string;
  readonly prompt: string;
  readonly cwd?: string;
  readonly allowPersonalCliOptIn?: boolean;
}

export interface LocalPermissionReplyPayload {
  readonly runId: string;
  readonly requestId: string;
  readonly decision: 'allow' | 'allow_once' | 'allow_always' | 'deny';
  readonly nonce?: string;
  readonly reason?: string;
}

export interface RawLocalRunEvent {
  readonly runId?: string;
  readonly seq?: number;
  readonly type?: string;
  readonly kind?: string;
  readonly timestamp?: string;
  readonly text?: string;
  readonly delta?: string;
  readonly content?: string;
  readonly payload?: unknown;
  readonly [key: string]: unknown;
}

interface LocalHarnessDesktopBridge {
  readonly invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
  readonly startLocalRun?: (input: LocalRunStartPayload) => Promise<unknown>;
  readonly cancelLocalRun?: (runId: string, reason?: string) => Promise<boolean>;
  readonly respondLocalPermission?: (
    input: LocalPermissionReplyPayload,
  ) => Promise<boolean>;
  readonly onLocalRunEvent?: (
    listener: (ev: RawLocalRunEvent) => void,
  ) => (() => void) | void;
  readonly pickLocalDirectory?: () => Promise<string | null>;
  readonly selectAllowedRoot?: () => Promise<{
    readonly canceled?: boolean;
    readonly selectedPath?: string;
  }>;
}

function getCandidateBridges(): readonly LocalHarnessDesktopBridge[] {
  if (typeof window === 'undefined') return [];
  const g = window as unknown as {
    fdbaseDesktop?: LocalHarnessDesktopBridge;
    fdbaseRemote?: LocalHarnessDesktopBridge;
    fdbaseShell?: LocalHarnessDesktopBridge;
  };
  const out: LocalHarnessDesktopBridge[] = [];
  for (const b of [g.fdbaseDesktop, g.fdbaseRemote, g.fdbaseShell]) {
    if (b && typeof b === 'object') out.push(b);
  }
  return out;
}

function findBridgeMethod<K extends keyof LocalHarnessDesktopBridge>(
  key: K,
): LocalHarnessDesktopBridge[K] | undefined {
  for (const b of getCandidateBridges()) {
    const fn = b[key];
    if (typeof fn === 'function') return fn;
  }
  return undefined;
}

export async function startLocalHarnessRun(
  input: LocalRunStartPayload,
): Promise<boolean> {
  const fn = findBridgeMethod('startLocalRun');
  if (fn) {
    await fn(input);
    return true;
  }
  const inv = findBridgeMethod('invoke');
  if (inv) {
    await inv('fdbase:local-run:start', input);
    return true;
  }
  return false;
}

export async function cancelLocalHarnessRun(
  runId: string,
  reason?: string,
): Promise<boolean> {
  const fn = findBridgeMethod('cancelLocalRun');
  try {
    if (fn) return Boolean(await fn(runId, reason));
    const inv = findBridgeMethod('invoke');
    if (inv) return Boolean(await inv('fdbase:local-run:cancel', runId, reason));
  } catch {
    // Ignore cancel race if run already completed.
  }
  return false;
}

export async function respondLocalHarnessPermission(
  input: LocalPermissionReplyPayload,
): Promise<boolean> {
  const fn = findBridgeMethod('respondLocalPermission');
  if (fn) {
    return Boolean(await fn(input));
  }
  const inv = findBridgeMethod('invoke');
  if (inv) {
    return Boolean(await inv('fdbase:local-run:permission', input));
  }
  return false;
}

export function subscribeLocalHarnessRunEvents(
  listener: (ev: RawLocalRunEvent) => void,
): () => void {
  const fn = findBridgeMethod('onLocalRunEvent');
  if (!fn) return () => {};
  try {
    const unsub = fn((ev) => {
      if (ev && typeof ev === 'object') {
        listener(ev);
      }
    });
    return typeof unsub === 'function' ? unsub : () => {};
  } catch {
    return () => {};
  }
}

export async function pickLocalDirectory(): Promise<string | null> {
  const direct = findBridgeMethod('pickLocalDirectory');
  if (direct) {
    try {
      const picked = await direct();
      return typeof picked === 'string' && picked.trim() ? picked.trim() : null;
    } catch {
      return null;
    }
  }
  const inv = findBridgeMethod('invoke');
  if (inv) {
    try {
      const picked = await inv('fdb:trust:pick-directory');
      if (typeof picked === 'string' && picked.trim()) {
        return picked.trim();
      }
    } catch {
      // Fall through to legacy allowed-root picker.
    }
  }
  const legacyPick = findBridgeMethod('selectAllowedRoot');
  if (legacyPick) {
    try {
      const res = await legacyPick();
      if (res && !res.canceled && typeof res.selectedPath === 'string' && res.selectedPath.trim()) {
        return res.selectedPath.trim();
      }
    } catch {
      return null;
    }
  }
  return null;
}

/* ==========================================================================
   Local Run Transcript Turn State & Pure Event Reducer
   ========================================================================== */

export interface LocalRunDiffPatch {
  readonly id: string;
  readonly path: string;
  readonly diff: string;
  readonly worktreeId?: string;
  readonly language?: string;
}

export interface LocalRunPermissionItem {
  readonly requestId: string;
  readonly toolName: string;
  readonly title: string;
  readonly description?: string;
  readonly inputPreview?: string;
  readonly nonce?: string;
  readonly status: 'pending' | 'submitting' | 'allowed' | 'denied';
  readonly error?: string;
}

export interface LocalRunTurn {
  readonly runId: string;
  readonly conversationId: string;
  readonly engineId: string;
  readonly engineLabel: string;
  readonly cwd?: string;
  readonly prompt: string;
  readonly createdAt: string;
  readonly status: 'streaming' | 'completed' | 'failed' | 'cancelled';
  readonly content: string;
  readonly thinking: string;
  readonly toolSteps: readonly ToolTraceStep[];
  readonly diffPatches: readonly LocalRunDiffPatch[];
  readonly permissions: readonly LocalRunPermissionItem[];
  readonly fallbackNotice?: string;
  readonly errorMessage?: string;
}

function normalizeEventType(ev: RawLocalRunEvent): string {
  const raw =
    typeof ev.type === 'string' && ev.type
      ? ev.type
      : typeof ev.kind === 'string' && ev.kind
        ? ev.kind
        : '';
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .trim()
    .toLowerCase();
}

function formatInputPreview(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'string') return input.trim() || undefined;
  try {
    const json = JSON.stringify(input, null, 2);
    return json.length > 600 ? `${json.slice(0, 600)}…` : json;
  } catch {
    return String(input);
  }
}

export function applyLocalRunEventToTurn(
  turn: LocalRunTurn,
  ev: RawLocalRunEvent,
): LocalRunTurn {
  const payload = asRecord(ev.payload) ?? ev;
  const kind = normalizeEventType(ev) || normalizeEventType(payload as RawLocalRunEvent);

  switch (kind) {
    case 'text_delta':
    case 'delta': {
      const chunk =
        typeof payload.text === 'string'
          ? payload.text
          : typeof payload.delta === 'string'
            ? payload.delta
            : typeof payload.content === 'string'
              ? payload.content
              : '';
      if (!chunk) return turn;
      return {
        ...turn,
        status: 'streaming',
        content: turn.content + chunk,
      };
    }

    case 'thinking_delta': {
      const chunk =
        typeof payload.text === 'string'
          ? payload.text
          : typeof payload.delta === 'string'
            ? payload.delta
            : '';
      if (!chunk) return turn;
      return {
        ...turn,
        status: 'streaming',
        thinking: turn.thinking + chunk,
      };
    }

    case 'tool_call': {
      const callId =
        typeof payload.toolCallId === 'string'
          ? payload.toolCallId
          : typeof payload.tool_call_id === 'string'
            ? payload.tool_call_id
            : `tool-${turn.toolSteps.length + 1}`;
      const toolName =
        typeof payload.toolName === 'string'
          ? payload.toolName
          : typeof payload.tool_name === 'string'
            ? payload.tool_name
            : 'local_tool';
      const existingIdx = turn.toolSteps.findIndex((s) => s.id === callId);
      const nextStep: ToolTraceStep = {
        id: callId,
        tool_name: toolName,
        status: 'running',
        arguments: payload.input,
        summary: '正在执行…',
      };
      const nextSteps =
        existingIdx >= 0
          ? turn.toolSteps.map((s, idx) => (idx === existingIdx ? nextStep : s))
          : [...turn.toolSteps, nextStep];
      return { ...turn, toolSteps: nextSteps };
    }

    case 'tool_result': {
      const callId =
        typeof payload.toolCallId === 'string'
          ? payload.toolCallId
          : typeof payload.tool_call_id === 'string'
            ? payload.tool_call_id
            : '';
      const toolName =
        typeof payload.toolName === 'string'
          ? payload.toolName
          : typeof payload.tool_name === 'string'
            ? payload.tool_name
            : 'local_tool';
      const isErr = payload.isError === true || payload.is_error === true;
      const nextStatus: ToolTraceStep['status'] = isErr ? 'failed' : 'completed';
      const idx = callId
        ? turn.toolSteps.findIndex((s) => s.id === callId)
        : turn.toolSteps.length - 1;
      if (idx >= 0) {
        const nextSteps = turn.toolSteps.map((s, i) =>
          i === idx
            ? {
                ...s,
                status: nextStatus,
                summary: isErr ? '执行失败' : '已完成',
                output: payload.output,
              }
            : s,
        );
        return { ...turn, toolSteps: nextSteps };
      }
      return {
        ...turn,
        toolSteps: [
          ...turn.toolSteps,
          {
            id: callId || `tool-${turn.toolSteps.length + 1}`,
            tool_name: toolName,
            status: nextStatus,
            summary: isErr ? '执行失败' : '已完成',
            output: payload.output,
          },
        ],
      };
    }

    case 'diff_patch': {
      const diff =
        typeof payload.diff === 'string'
          ? payload.diff
          : typeof payload.patch === 'string'
            ? payload.patch
            : '';
      if (!diff.trim()) return turn;
      const path =
        typeof payload.path === 'string' && payload.path.trim()
          ? payload.path.trim()
          : '代码变更';
      const worktreeId =
        typeof payload.worktreeId === 'string'
          ? payload.worktreeId
          : typeof payload.worktree_id === 'string'
            ? payload.worktree_id
            : undefined;
      const language =
        typeof payload.language === 'string' ? payload.language : undefined;
      const patchId = `${ev.seq ?? turn.diffPatches.length + 1}-${path}`;
      if (turn.diffPatches.some((p) => p.id === patchId)) {
        return turn;
      }
      return {
        ...turn,
        diffPatches: [
          ...turn.diffPatches,
          { id: patchId, path, diff, worktreeId, language },
        ],
      };
    }

    case 'permission_request':
    case 'approval_request': {
      const requestId =
        typeof payload.requestId === 'string'
          ? payload.requestId
          : typeof payload.request_id === 'string'
            ? payload.request_id
            : '';
      if (!requestId) return turn;
      if (turn.permissions.some((p) => p.requestId === requestId)) {
        return turn;
      }
      const toolName =
        typeof payload.toolName === 'string'
          ? payload.toolName
          : typeof payload.tool_name === 'string'
            ? payload.tool_name
            : '本机操作';
      const title =
        typeof payload.title === 'string' && payload.title.trim()
          ? payload.title.trim()
          : `允许执行 ${toolName}`;
      const description =
        typeof payload.description === 'string' && payload.description.trim()
          ? payload.description.trim()
          : undefined;
      const nonce =
        typeof payload.nonce === 'string' ? payload.nonce : undefined;

      return {
        ...turn,
        permissions: [
          ...turn.permissions,
          {
            requestId,
            toolName,
            title,
            description,
            inputPreview: formatInputPreview(payload.input),
            nonce,
            status: 'pending',
          },
        ],
      };
    }

    case 'done':
    case 'completed': {
      const finalContent =
        !turn.content && typeof payload.content === 'string' && payload.content
          ? payload.content
          : turn.content;
      const settledSteps = turn.toolSteps.map((s) =>
        s.status === 'running' ? { ...s, status: 'completed' as const } : s,
      );
      return {
        ...turn,
        status: 'completed',
        content: finalContent,
        toolSteps: settledSteps,
      };
    }

    case 'cancelled': {
      return {
        ...turn,
        status: 'cancelled',
      };
    }

    case 'error':
    case 'failed': {
      const msg =
        typeof payload.message === 'string' && payload.message.trim()
          ? payload.message.trim()
          : '本机引擎执行失败，请稍后重试。';
      return {
        ...turn,
        status: 'failed',
        errorMessage: msg,
      };
    }

    default:
      return turn;
  }
}

export function extractFallbackNotice(ev: DesktopEdgeEvent): {
  readonly runId?: string;
  readonly message: string;
} | null {
  if (ev.kind !== 'local_run_fallback') return null;
  const payload = asRecord(ev.payload);
  const runId = typeof payload?.runId === 'string' ? payload.runId : undefined;
  const target =
    typeof payload?.toProfileId === 'string'
      ? payload.toProfileId
      : typeof payload?.profileId === 'string'
        ? payload.profileId
        : typeof payload?.engine === 'string'
          ? payload.engine
          : '';
  const reason =
    typeof payload?.reason === 'string' && payload.reason.trim()
      ? `（${payload.reason.trim()}）`
      : '';
  return {
    runId,
    message: target
      ? `已自动切换至备用本机引擎 ${target}${reason}`
      : `已自动切换至备用本机引擎${reason}`,
  };
}
