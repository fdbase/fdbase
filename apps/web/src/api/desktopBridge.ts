import type { OrgSummary, UserSummary } from './types';

/**
 * Typed Desktop Bridge Client for ADR-0001 Phase 1, Phase 2 & Wave 5 IPC methods.
 * Detects `window.fdbaseRemote`, `window.fdbaseDesktop`, or `window.fdbaseShell`
 * safely and degrades cleanly when running in a standard browser outside Electron.
 */

export interface WorkbenchContext {
  readonly embeddedWebAvailable: boolean;
  readonly activeServerId: string | null;
  readonly apiBaseUrl: string;
  readonly mode?: string;
}

export type LocalInstanceState =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'running'
  | 'error'
  | 'failed'
  | 'stopped'
  | string;

export interface LocalInstanceStatus {
  readonly state: LocalInstanceState;
  readonly apiBaseUrl?: string;
  readonly port?: number;
  readonly error?: string | null;
  readonly message?: string | null;
}

export interface LocalBootstrapSessionResult {
  readonly token: string;
  readonly user?: UserSummary;
  readonly org?: OrgSummary;
}

export interface WorkspaceServerEntry {
  readonly id: string;
  readonly name: string;
  readonly kind?: 'local' | 'remote' | string;
  readonly isLocal?: boolean;
  readonly status?: string;
}

export interface WorkspaceListResult {
  readonly activeServerId: string | null;
  readonly servers: readonly WorkspaceServerEntry[];
}

export type FolderTrustLevel = 'read_only' | 'standard' | 'full_agent';

export interface TrustedFolderEntry {
  readonly path: string;
  readonly trustLevel: FolderTrustLevel;
  readonly grantedAt?: string;
  readonly updatedAt?: string;
  readonly label?: string;
  readonly note?: string;
}

export interface GrantFolderTrustInput {
  readonly path: string;
  readonly trustLevel: FolderTrustLevel;
  readonly label?: string;
  readonly note?: string;
}

export interface PtySessionInfo {
  readonly sessionId: string;
  readonly pid?: number;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: 'running' | 'exited' | 'closed' | string;
  readonly exitCode?: number | null;
  readonly createdAt?: string;
}

export interface PtySpawnInput {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly cols?: number;
  readonly rows?: number;
  readonly sessionId?: string;
}

export interface DesktopEdgeEvent {
  readonly eventSeq?: number;
  readonly kind: string;
  readonly timestamp?: string;
  readonly payload?: unknown;
}

export interface AcpRegistryAgent {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly binary?: string;
  readonly binaryPath?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly installed?: boolean;
  readonly available?: boolean;
  readonly protocol?: string;
  readonly tier?: 'l1' | 'l2' | string;
  readonly builtin?: boolean;
  readonly source?: 'built_in' | 'user_registry' | string;
  readonly homepage?: string;
  readonly capabilities?: readonly string[];
}

export interface UpsertHarnessAgentInput {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly binary?: string;
  readonly args?: readonly string[];
  readonly homepage?: string;
  readonly description?: string;
}

export interface HarnessRegistrySnapshot {
  readonly updatedAt?: string;
  readonly source?: string;
  readonly agents: readonly AcpRegistryAgent[];
  readonly installedCount?: number;
  readonly totalCount?: number;
}

export interface LocalRunStartInput {
  readonly serverId?: string;
  readonly runId: string;
  readonly conversationId?: string;
  readonly engine: string;
  readonly prompt: string;
  readonly cwd?: string;
  readonly billingMode?: 'byos_local' | 'byok' | 'api' | string;
  readonly allowPersonalCliOptIn?: boolean;
  readonly leaseEpoch?: number;
  readonly externalMessageId?: string;
  readonly timeoutMs?: number;
  readonly args?: readonly string[];
}

export interface LocalRunStartResult {
  readonly runId: string;
  readonly engine?: string;
  readonly cwd?: string;
  readonly started?: boolean;
  readonly externalSessionId?: string;
}

export interface LocalRunEvent {
  readonly serverId?: string;
  readonly runId: string;
  readonly seq?: number;
  readonly kind?: string;
  readonly type?: string;
  readonly timestamp?: string;
  readonly text?: string;
  readonly delta?: string;
  readonly content?: string;
  readonly payload?: unknown;
}

export type LocalPermissionDecision =
  | 'allow'
  | 'allow_once'
  | 'allow_always'
  | 'deny';

export interface LocalPermissionResponseInput {
  readonly serverId?: string;
  readonly runId: string;
  readonly requestId: string;
  readonly decision: LocalPermissionDecision;
  readonly nonce?: string;
  readonly reason?: string;
}

export interface WorktreeThreadInfo {
  readonly threadId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly headCommit?: string;
  readonly createdAt?: string;
  readonly dirty?: boolean;
  readonly status?: string;
}

export interface WorktreeDiffFile {
  readonly path: string;
  readonly status?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface WorktreeDiffSummary {
  readonly threadId: string;
  readonly repoRoot: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly files?: readonly WorktreeDiffFile[];
  readonly patch?: string;
}

export interface FallbackProfile {
  readonly id: string;
  readonly engine: string;
  readonly label: string;
  readonly model?: string;
  readonly billingMode?: string;
  readonly priority: number;
  readonly enabled: boolean;
}

export interface ProfileHealthSnapshot {
  readonly profile: FallbackProfile;
  readonly health: string | Readonly<Record<string, unknown>>;
  readonly isAvailable: boolean;
  readonly cooldownRemainingSecs?: number | null;
}

export interface FallbackStatus {
  readonly profiles: readonly ProfileHealthSnapshot[];
  readonly activeProfileId?: string | null;
  readonly updatedAt?: string;
}

export interface UsageWindow {
  readonly windowName: string;
  readonly windowSeconds: number;
  readonly usedTokens: number;
  readonly limitTokens?: number | null;
  readonly usedRequests: number;
  readonly limitRequests?: number | null;
  readonly utilizationPct?: number | null;
  readonly resetAt?: string | null;
}

export interface ProviderUsageSnapshot {
  readonly provider: string;
  readonly profileId?: string | null;
  readonly available: boolean;
  readonly source: string;
  readonly windows: readonly UsageWindow[];
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCostUsd?: number | null;
  readonly collectedAt: string;
  readonly stale: boolean;
}

export interface UsageLimitsResponse {
  readonly providers: readonly ProviderUsageSnapshot[];
  readonly collectedAt?: string;
}

export interface SshNodeTarget {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port?: number;
  readonly user?: string;
  readonly identityFile?: string;
  readonly remoteSocketPath: string;
  readonly strictHostKey?: 'strict' | 'accept_new';
  readonly tags?: readonly string[];
}

export interface VoiceDictationStatus {
  readonly active: boolean;
  readonly available: boolean;
  readonly language?: string;
  readonly engine?: string;
  readonly lastDispatchedAt?: string | null;
  readonly error?: string | null;
}

interface RawDesktopBridge {
  readonly invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
  readonly getWorkbenchContext?: () => Promise<WorkbenchContext | null>;
  readonly getLocalInstanceStatus?: () => Promise<unknown>;
  readonly getLocalStatus?: () => Promise<unknown>;
  readonly startLocalInstance?: () => Promise<unknown>;
  readonly exchangeLocalSession?: () => Promise<unknown>;
  readonly bootstrapLocalSession?: () => Promise<unknown>;
  readonly listWorkspaces?: () => Promise<unknown>;
  readonly listWorkbenchServers?: () => Promise<unknown>;
  readonly switchWorkspace?: (serverId: string) => Promise<unknown>;
  readonly switchWorkbenchServer?: (serverId: string) => Promise<unknown>;
  readonly openEmbeddedWorkbench?: (serverId?: string) => Promise<unknown>;
  readonly openWorkspaceLauncher?: () => Promise<boolean>;
  readonly openLauncher?: () => Promise<boolean>;
  readonly openServerLauncher?: () => Promise<boolean>;
  readonly showServerSwitcher?: () => Promise<boolean>;
  readonly getHarnessRegistry?: () => Promise<unknown>;
  readonly upsertHarnessAgent?: (
    entry: UpsertHarnessAgentInput,
  ) => Promise<AcpRegistryAgent | null>;
  readonly removeHarnessAgent?: (id: string) => Promise<boolean>;
  readonly pickLocalDirectory?: () => Promise<unknown>;
  readonly startLocalRun?: (
    input: LocalRunStartInput,
  ) => Promise<LocalRunStartResult>;
  readonly cancelLocalRun?: (
    runId: string,
    reason?: string,
  ) => Promise<boolean>;
  readonly respondLocalPermission?: (
    input: LocalPermissionResponseInput,
  ) => Promise<boolean>;
  readonly onLocalRunEvent?: (
    listener: (ev: LocalRunEvent) => void,
  ) => (() => void) | void;
  readonly listTrustedFolders?: () => Promise<readonly TrustedFolderEntry[]>;
  readonly grantFolderTrust?: (
    input: GrantFolderTrustInput,
  ) => Promise<TrustedFolderEntry>;
  readonly revokeFolderTrust?: (path: string) => Promise<boolean>;
  readonly listWorktrees?: (
    repoRoot: string,
  ) => Promise<readonly WorktreeThreadInfo[]>;
  readonly diffWorktree?: (
    repoRoot: string,
    threadId: string,
  ) => Promise<WorktreeDiffSummary>;
  readonly listPtySessions?: () => Promise<readonly PtySessionInfo[]>;
  readonly spawnPty?: (input: PtySpawnInput) => Promise<PtySessionInfo>;
  readonly writePtyInput?: (sessionId: string, input: string) => Promise<boolean>;
  readonly resizePty?: (
    sessionId: string,
    cols: number,
    rows: number,
  ) => Promise<boolean>;
  readonly closePty?: (sessionId: string) => Promise<boolean>;
  readonly onEdgeEvent?: (
    listener: (ev: DesktopEdgeEvent) => void,
  ) => (() => void) | void;
  readonly getFallbackStatus?: () => Promise<FallbackStatus>;
  readonly clearFallbackHealth?: (profileId: string) => Promise<boolean>;
  readonly getUsageLimits?: () => Promise<UsageLimitsResponse>;
  readonly listSshNodes?: () => Promise<readonly SshNodeTarget[]>;
  readonly getVoiceDictationStatus?: () => Promise<VoiceDictationStatus>;
}

interface DesktopWindowGlobals {
  fdbaseRemote?: RawDesktopBridge;
  fdbaseDesktop?: RawDesktopBridge;
  fdbaseShell?: RawDesktopBridge;
}

function listCandidateBridges(): readonly RawDesktopBridge[] {
  if (typeof window === 'undefined') return [];
  const g = window as unknown as DesktopWindowGlobals;
  const bridges: RawDesktopBridge[] = [];
  for (const candidate of [g.fdbaseRemote, g.fdbaseDesktop, g.fdbaseShell]) {
    if (candidate && typeof candidate === 'object') {
      bridges.push(candidate);
    }
  }
  return bridges;
}

function resolveBridge(): RawDesktopBridge | null {
  return listCandidateBridges()[0] ?? null;
}

function resolveBridgeMethod<K extends keyof RawDesktopBridge>(
  key: K,
): RawDesktopBridge[K] | undefined {
  for (const bridge of listCandidateBridges()) {
    const fn = bridge[key];
    if (typeof fn === 'function') {
      return fn;
    }
  }
  return undefined;
}

export function isDesktopRuntime(): boolean {
  return resolveBridge() !== null;
}

export function isEmbeddedDesktopMode(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.location?.protocol === 'fdb-app:'
  );
}

async function invokeChannel(
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  const inv = resolveBridgeMethod('invoke');
  if (!inv) return null;
  return inv(channel, ...args);
}

function normalizeLocalInstanceStatus(raw: unknown): LocalInstanceStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const state =
    typeof rec.state === 'string'
      ? rec.state
      : typeof rec.status === 'string'
        ? rec.status
        : '';
  if (!state) return null;
  const port =
    typeof rec.port === 'number' && Number.isFinite(rec.port)
      ? rec.port
      : undefined;
  const apiBaseUrl =
    typeof rec.apiBaseUrl === 'string' && rec.apiBaseUrl.trim().length > 0
      ? rec.apiBaseUrl.trim()
      : typeof rec.url === 'string' && rec.url.trim().length > 0
        ? rec.url.trim()
        : port
          ? `http://127.0.0.1:${port}`
          : undefined;
  return {
    state,
    apiBaseUrl,
    port,
    error: typeof rec.error === 'string' ? rec.error : null,
    message: typeof rec.message === 'string' ? rec.message : null,
  };
}

export async function getWorkbenchContext(): Promise<WorkbenchContext | null> {
  const fn = resolveBridgeMethod('getWorkbenchContext');
  try {
    const ctx = fn
      ? await fn()
      : ((await invokeChannel('fdb:workbench:context')) as WorkbenchContext | null);
    if (!ctx || typeof ctx !== 'object') return null;
    return {
      embeddedWebAvailable: Boolean(ctx.embeddedWebAvailable),
      activeServerId:
        typeof ctx.activeServerId === 'string' ? ctx.activeServerId : null,
      apiBaseUrl: typeof ctx.apiBaseUrl === 'string' ? ctx.apiBaseUrl : '',
      mode: typeof ctx.mode === 'string' ? ctx.mode : undefined,
    };
  } catch {
    return null;
  }
}

export async function getLocalInstanceStatus(): Promise<LocalInstanceStatus | null> {
  const fn =
    resolveBridgeMethod('getLocalInstanceStatus') ??
    resolveBridgeMethod('getLocalStatus');
  try {
    const raw = fn ? await fn() : await invokeChannel('fdb:local:status');
    return normalizeLocalInstanceStatus(raw);
  } catch {
    return null;
  }
}

export async function startLocalInstance(): Promise<LocalInstanceStatus | null> {
  const fn = resolveBridgeMethod('startLocalInstance');
  try {
    const raw = fn ? await fn() : await invokeChannel('fdb:local:start');
    if (typeof raw === 'boolean') {
      return raw ? { state: 'starting' } : null;
    }
    return normalizeLocalInstanceStatus(raw);
  } catch {
    return null;
  }
}

export async function exchangeLocalSession(): Promise<LocalBootstrapSessionResult | null> {
  const fn =
    resolveBridgeMethod('exchangeLocalSession') ??
    resolveBridgeMethod('bootstrapLocalSession');
  try {
    const raw = fn
      ? await fn()
      : await invokeChannel('fdb:local:bootstrap-session');
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const token = typeof rec.token === 'string' ? rec.token.trim() : '';
    if (!token) return null;
    return {
      token,
      user:
        rec.user && typeof rec.user === 'object'
          ? (rec.user as UserSummary)
          : undefined,
      org:
        rec.org && typeof rec.org === 'object'
          ? (rec.org as OrgSummary)
          : undefined,
    };
  } catch {
    return null;
  }
}

export async function listWorkspaces(): Promise<WorkspaceListResult | null> {
  const fn =
    resolveBridgeMethod('listWorkspaces') ??
    resolveBridgeMethod('listWorkbenchServers');
  try {
    const raw = fn ? await fn() : await invokeChannel('fdb:workbench:servers');
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const activeServerId =
      typeof rec.activeServerId === 'string' ? rec.activeServerId : null;
    const rawServers = Array.isArray(rec.servers) ? rec.servers : [];
    const servers: WorkspaceServerEntry[] = [];
    for (const item of rawServers) {
      if (!item || typeof item !== 'object') continue;
      const s = item as Record<string, unknown>;
      const id = typeof s.id === 'string' ? s.id.trim() : '';
      if (!id) continue;
      const rawName =
        typeof s.name === 'string' && s.name.trim().length > 0
          ? s.name.trim()
          : typeof s.label === 'string' && s.label.trim().length > 0
            ? s.label.trim()
            : id === 'local'
              ? '我的本机'
              : '团队空间';
      servers.push({
        id,
        name: rawName,
        kind: typeof s.kind === 'string' ? s.kind : undefined,
        isLocal: Boolean(s.isLocal) || s.kind === 'local' || id === 'local',
        status: typeof s.status === 'string' ? s.status : undefined,
      });
    }
    return { activeServerId, servers };
  } catch {
    return null;
  }
}

export async function switchWorkspace(serverId: string): Promise<boolean> {
  const trimmed = serverId.trim();
  if (!trimmed) return false;
  const fn =
    resolveBridgeMethod('switchWorkspace') ??
    resolveBridgeMethod('switchWorkbenchServer') ??
    resolveBridgeMethod('openEmbeddedWorkbench');
  try {
    const raw = fn
      ? await fn(trimmed)
      : await invokeChannel('fdb:workbench:switch-server', trimmed);
    if (typeof raw === 'boolean') return raw;
    return raw !== null && raw !== undefined;
  } catch {
    return false;
  }
}

export async function openWorkspaceLauncher(): Promise<boolean> {
  const fn =
    resolveBridgeMethod('openWorkspaceLauncher') ??
    resolveBridgeMethod('openLauncher') ??
    resolveBridgeMethod('openServerLauncher') ??
    resolveBridgeMethod('showServerSwitcher');
  try {
    const raw = fn ? await fn() : await invokeChannel('fdb:shell:open-launcher');
    if (typeof raw === 'boolean') return raw;
    return raw !== null && raw !== undefined;
  } catch {
    return false;
  }
}

const L1_DISPLAY_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi Agent',
};

function normalizeHarnessAgent(raw: unknown): AcpRegistryAgent | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  if (!id) return null;
  const binary =
    typeof rec.binary === 'string' && rec.binary.trim().length > 0
      ? rec.binary.trim()
      : undefined;
  const command =
    typeof rec.command === 'string' && rec.command.trim().length > 0
      ? rec.command.trim()
      : binary;
  const binaryPath =
    typeof rec.binaryPath === 'string' && rec.binaryPath.trim().length > 0
      ? rec.binaryPath.trim()
      : typeof rec.binary_path === 'string' && rec.binary_path.trim().length > 0
        ? rec.binary_path.trim()
        : undefined;
  const available =
    typeof rec.available === 'boolean'
      ? rec.available
      : typeof rec.installed === 'boolean'
        ? rec.installed
        : undefined;
  const installed =
    typeof rec.installed === 'boolean' ? rec.installed : available;
  const source = typeof rec.source === 'string' ? rec.source : undefined;
  const builtin =
    typeof rec.builtin === 'boolean'
      ? rec.builtin
      : source === 'user_registry'
        ? false
        : source === 'built_in'
          ? true
          : undefined;
  const name =
    typeof rec.name === 'string' && rec.name.trim().length > 0
      ? rec.name.trim()
      : L1_DISPLAY_NAMES[id] ?? id;
  return {
    id,
    name,
    version: typeof rec.version === 'string' ? rec.version : undefined,
    description:
      typeof rec.description === 'string' ? rec.description : undefined,
    binary,
    binaryPath,
    command,
    args: Array.isArray(rec.args)
      ? rec.args.filter((item): item is string => typeof item === 'string')
      : undefined,
    installed,
    available,
    protocol: typeof rec.protocol === 'string' ? rec.protocol : undefined,
    tier: typeof rec.tier === 'string' ? rec.tier : undefined,
    builtin,
    source,
    homepage: typeof rec.homepage === 'string' ? rec.homepage : undefined,
    capabilities: Array.isArray(rec.capabilities)
      ? rec.capabilities.filter(
          (item): item is string => typeof item === 'string',
        )
      : undefined,
  };
}

function normalizeHarnessRegistry(raw: unknown): HarnessRegistrySnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const agents: AcpRegistryAgent[] = [];
  const seen = new Set<string>();

  const pushRaw = (item: unknown) => {
    const normalized = normalizeHarnessAgent(item);
    if (!normalized || seen.has(normalized.id)) return;
    seen.add(normalized.id);
    agents.push(normalized);
  };

  if (Array.isArray(rec.agents)) {
    for (const item of rec.agents) pushRaw(item);
  }
  if (Array.isArray(rec.acpAgents)) {
    for (const item of rec.acpAgents) pushRaw(item);
  }
  if (Array.isArray(rec.l1Engines)) {
    for (const engine of rec.l1Engines) {
      if (typeof engine === 'string') {
        const id = engine.trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          agents.unshift({
            id,
            name: L1_DISPLAY_NAMES[id] ?? id,
            binary: id,
            command: id,
            protocol: 'native-l1',
            tier: 'l1',
            builtin: true,
            source: 'built_in',
            available: false,
            installed: false,
          });
        }
      } else {
        pushRaw(engine);
      }
    }
  }

  const installedCount =
    typeof rec.installedCount === 'number'
      ? rec.installedCount
      : agents.filter((a) => Boolean(a.available ?? a.installed)).length;
  const totalCount =
    typeof rec.totalCount === 'number' ? rec.totalCount : agents.length;

  return {
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined,
    source: typeof rec.source === 'string' ? rec.source : undefined,
    agents,
    installedCount,
    totalCount,
  };
}

export async function getHarnessRegistry(): Promise<HarnessRegistrySnapshot | null> {
  const fn = resolveBridgeMethod('getHarnessRegistry');
  try {
    const raw = fn
      ? await fn()
      : await invokeChannel('fdb:harness:registry:get');
    return normalizeHarnessRegistry(raw);
  } catch {
    return null;
  }
}

export async function upsertHarnessAgent(
  entry: UpsertHarnessAgentInput,
): Promise<AcpRegistryAgent | null> {
  const trimmedId = entry.id.trim();
  const trimmedCommand = entry.command.trim() || entry.binary?.trim() || '';
  if (!trimmedId || !trimmedCommand) return null;
  const payload: UpsertHarnessAgentInput = {
    id: trimmedId,
    name: entry.name.trim() || trimmedId,
    command: trimmedCommand,
    binary: entry.binary?.trim() || trimmedCommand,
    args: Array.isArray(entry.args)
      ? entry.args.map((arg) => arg.trim()).filter(Boolean)
      : [],
    homepage: entry.homepage?.trim() || undefined,
    description: entry.description?.trim() || undefined,
  };
  const fn = resolveBridgeMethod('upsertHarnessAgent');
  try {
    const raw = fn
      ? await fn(payload)
      : await invokeChannel('fdb:harness:upsert-agent', payload);
    return normalizeHarnessAgent(raw);
  } catch {
    return null;
  }
}

export async function removeHarnessAgent(id: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!trimmed) return false;
  const fn = resolveBridgeMethod('removeHarnessAgent');
  try {
    const raw = fn
      ? await fn(trimmed)
      : await invokeChannel('fdb:harness:remove-agent', trimmed);
    if (typeof raw === 'boolean') return raw;
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      if (typeof rec.removed === 'boolean') return rec.removed;
      if (typeof rec.deleted === 'boolean') return rec.deleted;
      if (typeof rec.ok === 'boolean') return rec.ok;
    }
    return false;
  } catch {
    return false;
  }
}

export async function pickLocalDirectory(): Promise<string | null> {
  const fn = resolveBridgeMethod('pickLocalDirectory');
  try {
    const raw = fn
      ? await fn()
      : await invokeChannel('fdb:trust:pick-directory');
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      if (rec.canceled === true) return null;
      const candidate =
        typeof rec.path === 'string'
          ? rec.path
          : typeof rec.selectedPath === 'string'
            ? rec.selectedPath
            : '';
      const trimmed = candidate.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  } catch {
    return null;
  }
}

export async function startLocalRun(
  input: LocalRunStartInput,
): Promise<LocalRunStartResult | null> {
  const runId = input.runId.trim();
  const engine = input.engine.trim();
  const prompt = input.prompt.trim();
  if (!runId || !engine || !prompt) return null;
  const payload: LocalRunStartInput = {
    ...input,
    runId,
    engine,
    prompt,
    cwd: input.cwd?.trim() || undefined,
  };
  const fn = resolveBridgeMethod('startLocalRun');
  try {
    const raw = fn
      ? await fn(payload)
      : await invokeChannel('fdbase:local-run:start', payload);
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    return {
      runId: typeof rec.runId === 'string' ? rec.runId : runId,
      engine: typeof rec.engine === 'string' ? rec.engine : engine,
      cwd: typeof rec.cwd === 'string' ? rec.cwd : payload.cwd,
      started: typeof rec.started === 'boolean' ? rec.started : true,
      externalSessionId:
        typeof rec.externalSessionId === 'string'
          ? rec.externalSessionId
          : undefined,
    };
  } catch {
    return null;
  }
}

export async function cancelLocalRun(
  runId: string,
  reason?: string,
): Promise<boolean> {
  const trimmed = runId.trim();
  if (!trimmed) return false;
  const fn = resolveBridgeMethod('cancelLocalRun');
  try {
    const raw = fn
      ? await fn(trimmed, reason)
      : await invokeChannel('fdbase:local-run:cancel', trimmed, reason);
    return Boolean(raw);
  } catch {
    return false;
  }
}

export async function respondLocalPermission(
  input: LocalPermissionResponseInput,
): Promise<boolean> {
  const runId = input.runId.trim();
  const requestId = input.requestId.trim();
  if (!runId || !requestId) return false;
  const payload: LocalPermissionResponseInput = {
    ...input,
    runId,
    requestId,
  };
  const fn = resolveBridgeMethod('respondLocalPermission');
  try {
    const raw = fn
      ? await fn(payload)
      : await invokeChannel('fdbase:local-run:permission', payload);
    return Boolean(raw);
  } catch {
    return false;
  }
}

export function onLocalRunEvent(
  listener: (ev: LocalRunEvent) => void,
): () => void {
  const fn = resolveBridgeMethod('onLocalRunEvent');
  if (!fn || typeof listener !== 'function') {
    return () => {};
  }
  try {
    const unsubscribe = fn((ev) => {
      if (!ev || typeof ev !== 'object' || typeof ev.runId !== 'string') {
        return;
      }
      listener(ev);
    });
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}

export async function listTrustedFolders(): Promise<
  readonly TrustedFolderEntry[]
> {
  const fn = resolveBridgeMethod('listTrustedFolders');
  if (!fn) return [];
  try {
    const res = await fn();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function grantFolderTrust(
  input: GrantFolderTrustInput,
): Promise<TrustedFolderEntry | null> {
  const fn = resolveBridgeMethod('grantFolderTrust');
  const trimmedPath = input.path.trim();
  if (!fn || !trimmedPath) return null;
  try {
    return (
      (await fn({
        ...input,
        path: trimmedPath,
      })) ?? null
    );
  } catch {
    return null;
  }
}

export async function revokeFolderTrust(path: string): Promise<boolean> {
  const fn = resolveBridgeMethod('revokeFolderTrust');
  const trimmed = path.trim();
  if (!fn || !trimmed) return false;
  try {
    return Boolean(await fn(trimmed));
  } catch {
    return false;
  }
}

export async function listWorktrees(
  repoRoot: string,
): Promise<readonly WorktreeThreadInfo[]> {
  const fn = resolveBridgeMethod('listWorktrees');
  const trimmed = repoRoot.trim();
  if (!fn || !trimmed) return [];
  try {
    const res = await fn(trimmed);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function diffWorktree(
  repoRoot: string,
  threadId: string,
): Promise<WorktreeDiffSummary | null> {
  const fn = resolveBridgeMethod('diffWorktree');
  const trimmedRoot = repoRoot.trim();
  const trimmedId = threadId.trim();
  if (!fn || !trimmedRoot || !trimmedId) return null;
  try {
    return (await fn(trimmedRoot, trimmedId)) ?? null;
  } catch {
    return null;
  }
}

export async function listPtySessions(): Promise<readonly PtySessionInfo[]> {
  const fn = resolveBridgeMethod('listPtySessions');
  if (!fn) return [];
  try {
    const res = await fn();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function spawnPty(
  input: PtySpawnInput,
): Promise<PtySessionInfo | null> {
  const fn = resolveBridgeMethod('spawnPty');
  const trimmedCmd = input.command.trim();
  if (!fn || !trimmedCmd) return null;
  try {
    return (
      (await fn({
        ...input,
        command: trimmedCmd,
        cwd: input.cwd?.trim() || undefined,
      })) ?? null
    );
  } catch {
    return null;
  }
}

export async function writePtyInput(
  sessionId: string,
  input: string,
): Promise<boolean> {
  const fn = resolveBridgeMethod('writePtyInput');
  const trimmedId = sessionId.trim();
  if (!fn || !trimmedId) return false;
  try {
    return Boolean(await fn(trimmedId, input));
  } catch {
    return false;
  }
}

export async function resizePty(
  sessionId: string,
  cols: number,
  rows: number,
): Promise<boolean> {
  const fn = resolveBridgeMethod('resizePty');
  const trimmedId = sessionId.trim();
  if (
    !fn ||
    !trimmedId ||
    !Number.isFinite(cols) ||
    !Number.isFinite(rows) ||
    cols <= 0 ||
    rows <= 0
  ) {
    return false;
  }
  try {
    return Boolean(await fn(trimmedId, Math.floor(cols), Math.floor(rows)));
  } catch {
    return false;
  }
}

export async function closePty(sessionId: string): Promise<boolean> {
  const fn = resolveBridgeMethod('closePty');
  const trimmedId = sessionId.trim();
  if (!fn || !trimmedId) return false;
  try {
    return Boolean(await fn(trimmedId));
  } catch {
    return false;
  }
}

export function subscribeEdgeEvents(
  listener: (ev: DesktopEdgeEvent) => void,
): () => void {
  const fn = resolveBridgeMethod('onEdgeEvent');
  if (!fn || typeof listener !== 'function') {
    return () => {};
  }
  try {
    const unsubscribe = fn((ev) => {
      if (!ev || typeof ev !== 'object' || typeof ev.kind !== 'string') {
        return;
      }
      listener(ev);
    });
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}

export async function getFallbackStatus(): Promise<FallbackStatus | null> {
  const fn = resolveBridgeMethod('getFallbackStatus');
  if (!fn) return null;
  try {
    return (await fn()) ?? null;
  } catch {
    return null;
  }
}

export async function clearFallbackHealth(profileId: string): Promise<boolean> {
  const fn = resolveBridgeMethod('clearFallbackHealth');
  const trimmed = profileId.trim();
  if (!fn || !trimmed) return false;
  try {
    return Boolean(await fn(trimmed));
  } catch {
    return false;
  }
}

export async function getUsageLimits(): Promise<UsageLimitsResponse | null> {
  const fn = resolveBridgeMethod('getUsageLimits');
  if (!fn) return null;
  try {
    return (await fn()) ?? null;
  } catch {
    return null;
  }
}

export async function listSshNodes(): Promise<readonly SshNodeTarget[]> {
  const fn = resolveBridgeMethod('listSshNodes');
  if (!fn) return [];
  try {
    const res = await fn();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function getVoiceDictationStatus(): Promise<VoiceDictationStatus | null> {
  const fn = resolveBridgeMethod('getVoiceDictationStatus');
  if (!fn) return null;
  try {
    return (await fn()) ?? null;
  } catch {
    return null;
  }
}

export const desktopBridge = {
  isDesktopRuntime,
  isEmbeddedDesktopMode,
  getWorkbenchContext,
  getLocalInstanceStatus,
  startLocalInstance,
  exchangeLocalSession,
  listWorkspaces,
  switchWorkspace,
  openWorkspaceLauncher,
  getHarnessRegistry,
  upsertHarnessAgent,
  removeHarnessAgent,
  pickLocalDirectory,
  startLocalRun,
  cancelLocalRun,
  respondLocalPermission,
  onLocalRunEvent,
  listTrustedFolders,
  grantFolderTrust,
  revokeFolderTrust,
  listWorktrees,
  diffWorktree,
  listPtySessions,
  spawnPty,
  writePtyInput,
  resizePty,
  closePty,
  subscribeEdgeEvents,
  getFallbackStatus,
  clearFallbackHealth,
  getUsageLimits,
  listSshNodes,
  getVoiceDictationStatus,
};

export type DesktopBridge = typeof desktopBridge;
