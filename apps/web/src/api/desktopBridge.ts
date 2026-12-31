/**
 * Typed Desktop Bridge Client for ADR-0001 Phase 1 & Phase 2 IPC methods.
 * Detects `window.fdbaseRemote`, `window.fdbaseDesktop`, or `window.fdbaseShell`
 * safely and degrades cleanly when running in a standard browser outside Electron.
 */

export interface AcpRegistryAgent {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly installed?: boolean;
  readonly available?: boolean;
  readonly protocol?: string;
  readonly homepage?: string;
  readonly capabilities?: readonly string[];
}

export interface HarnessRegistrySnapshot {
  readonly updatedAt?: string;
  readonly source?: string;
  readonly agents: readonly AcpRegistryAgent[];
  readonly installedCount?: number;
  readonly totalCount?: number;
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
  readonly getHarnessRegistry?: () => Promise<HarnessRegistrySnapshot>;
  readonly listWorktrees?: (repoRoot: string) => Promise<readonly WorktreeThreadInfo[]>;
  readonly diffWorktree?: (repoRoot: string, threadId: string) => Promise<WorktreeDiffSummary>;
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

function resolveBridge(): RawDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const g = window as unknown as DesktopWindowGlobals;
  const candidate = g.fdbaseRemote ?? g.fdbaseDesktop ?? g.fdbaseShell;
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }
  return candidate;
}

export function isDesktopRuntime(): boolean {
  return resolveBridge() !== null;
}

export async function getHarnessRegistry(): Promise<HarnessRegistrySnapshot | null> {
  const bridge = resolveBridge();
  if (!bridge?.getHarnessRegistry) return null;
  try {
    return (await bridge.getHarnessRegistry()) ?? null;
  } catch {
    return null;
  }
}

export async function listWorktrees(
  repoRoot: string,
): Promise<readonly WorktreeThreadInfo[]> {
  const bridge = resolveBridge();
  const trimmed = repoRoot.trim();
  if (!bridge?.listWorktrees || !trimmed) return [];
  try {
    const res = await bridge.listWorktrees(trimmed);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function diffWorktree(
  repoRoot: string,
  threadId: string,
): Promise<WorktreeDiffSummary | null> {
  const bridge = resolveBridge();
  const trimmedRoot = repoRoot.trim();
  const trimmedId = threadId.trim();
  if (!bridge?.diffWorktree || !trimmedRoot || !trimmedId) return null;
  try {
    return (await bridge.diffWorktree(trimmedRoot, trimmedId)) ?? null;
  } catch {
    return null;
  }
}

export async function getFallbackStatus(): Promise<FallbackStatus | null> {
  const bridge = resolveBridge();
  if (!bridge?.getFallbackStatus) return null;
  try {
    return (await bridge.getFallbackStatus()) ?? null;
  } catch {
    return null;
  }
}

export async function clearFallbackHealth(profileId: string): Promise<boolean> {
  const bridge = resolveBridge();
  const trimmed = profileId.trim();
  if (!bridge?.clearFallbackHealth || !trimmed) return false;
  try {
    return Boolean(await bridge.clearFallbackHealth(trimmed));
  } catch {
    return false;
  }
}

export async function getUsageLimits(): Promise<UsageLimitsResponse | null> {
  const bridge = resolveBridge();
  if (!bridge?.getUsageLimits) return null;
  try {
    return (await bridge.getUsageLimits()) ?? null;
  } catch {
    return null;
  }
}

export async function listSshNodes(): Promise<readonly SshNodeTarget[]> {
  const bridge = resolveBridge();
  if (!bridge?.listSshNodes) return [];
  try {
    const res = await bridge.listSshNodes();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function getVoiceDictationStatus(): Promise<VoiceDictationStatus | null> {
  const bridge = resolveBridge();
  if (!bridge?.getVoiceDictationStatus) return null;
  try {
    return (await bridge.getVoiceDictationStatus()) ?? null;
  } catch {
    return null;
  }
}

export const desktopBridge = {
  isDesktopRuntime,
  getHarnessRegistry,
  listWorktrees,
  diffWorktree,
  getFallbackStatus,
  clearFallbackHealth,
  getUsageLimits,
  listSshNodes,
  getVoiceDictationStatus,
};
