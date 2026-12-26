export interface DesktopAppInfo {
  version: string;
  platform: string;
  arch: string;
  shellMode?: string;
  hostname?: string;
  deviceId?: string;
  serverId?: string | null;
  serverAlias?: string | null;
  serverOrigin?: string | null;
  trustLevel?: string;
  hasTopChrome?: boolean;
  isFullScreen?: boolean;
}

export interface DesktopServerMeta {
  serverId: string;
  serverOrigin: string;
  serverAlias: string;
  envColor?: string;
  trustLevel: string;
  hasPinnedCert: boolean;
}

export interface DesktopServerSummary {
  id: string;
  name: string;
  alias?: string;
  url: string;
  envColor?: string;
  trustLevel?: string;
  hasToken?: boolean;
  brandName?: string;
  serverVersion?: string;
  lastCheckedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DesktopLocalCapabilities {
  localFiles: boolean;
  browserAutomation?: boolean;
  localCliAgents: boolean;
  localModelBridge: boolean;
}

export type DesktopLocalCapabilitiesPatch = Partial<DesktopLocalCapabilities>;

export interface DesktopAllowedRootsSnapshot {
  allowedRoots: readonly string[];
  count: number;
  failClosed: boolean;
}

export interface DesktopSelectAllowedRootResult {
  canceled: boolean;
  selectedPath?: string;
  snapshot: DesktopAllowedRootsSnapshot;
}

export interface DesktopDiscoveredCliAgent {
  id: string;
  display_name: string;
  binary: string;
  available: boolean;
  version?: string;
  protocol: string;
  auth_ready: boolean;
  capabilities: readonly string[];
}

export interface DesktopDiscoveredLocalModelServer {
  engine: string;
  base_url: string;
  probe_url?: string;
  protocol: string;
  status: string;
  latency_ms?: number;
  models: readonly string[];
}

export interface DesktopLocalIntelligenceDiscoveryResult {
  discovered_at: string;
  installed_agents: readonly DesktopDiscoveredCliAgent[];
  cli_agents: readonly DesktopDiscoveredCliAgent[];
  local_models: readonly DesktopDiscoveredLocalModelServer[];
}

export interface DesktopNodeCredentialsInput {
  slug: string;
  nodeToken: string;
}

export interface DesktopNodeBindingStatus {
  bound: boolean;
  serverId: string | null;
  nodeSlug?: string;
  slug?: string;
  wsState?: string;
}

export interface DesktopComputeNodeSnapshot {
  state: string;
  enabled: boolean;
  slug?: string;
  status?: string;
  maxSlots?: number;
  activeSlots?: number;
  lastError?: string;
}

export interface DesktopLocalRunStartInput {
  runId: string;
  conversationId?: string;
  engine: string;
  prompt: string;
  cwd?: string;
  billingMode?: "byos_local" | "byok" | "api";
  allowPersonalCliOptIn?: boolean;
  leaseEpoch?: number;
  externalMessageId?: string;
  timeoutMs?: number;
  args?: readonly string[];
}

export interface DesktopLocalRunStartResult {
  runId: string;
  engine?: string;
  cwd?: string;
  started?: boolean;
  externalSessionId?: string;
}

export type DesktopLocalRunEventKind = string;

export interface DesktopLocalRunEvent {
  runId: string;
  seq?: number;
  kind?: string;
  type?: string;
  timestamp?: string;
  text?: string;
  delta?: string;
  content?: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  output?: unknown;
  isError?: boolean;
  requestId?: string;
  permissionTitle?: string;
  permissionDetail?: string;
  nonce?: string;
  permissionNonce?: string;
  externalSessionId?: string;
  error?: string;
  payload?: unknown;
}

export type DesktopPermissionDecision = "allow" | "allow_once" | "allow_always" | "deny";

export interface DesktopPermissionResponseInput {
  runId: string;
  requestId: string;
  decision: DesktopPermissionDecision;
  nonce?: string;
  reason?: string;
}

export interface DesktopLocalRunSyncStatus {
  runId: string;
  conversationId?: string;
  status: string;
  error?: string;
}

export interface DesktopAuthResult {
  ok: boolean;
  error?: string;
  errorCode?: string;
}

export interface DesktopCompanionTargetStatus {
  id: string;
  displayName?: string;
  name?: string;
  detected?: boolean;
  synced: boolean;
  configPath?: string;
  serverUrl?: string;
  hasBackup?: boolean;
  error?: string;
}

export interface DesktopCompanionStatus {
  activeServerUrl: string | null;
  activeServerName: string | null;
  targets: readonly DesktopCompanionTargetStatus[];
}

export interface DesktopCompanionSyncResult {
  ok: boolean;
  targets: readonly DesktopCompanionTargetStatus[];
  errors?: readonly string[];
}

export interface DesktopDeepLinkPayload {
  raw?: string;
  routePath?: string;
  uri?: string;
}

export type DesktopAudioMode = "mic" | "system_and_mic";

export interface DesktopRecordingLevelFrame {
  sessionId: string;
  rmsLinear: number;
  rmsDbfs: number;
  peakLinear: number;
  speechDetected: boolean;
  tccPermissionSuspected: boolean;
}

export interface DesktopSpooledAudioEntry {
  id: string;
  serverId: string;
  title: string;
  spaceSlug?: string;
  mimeType: string;
  filename: string;
  sizeBytes: number;
  durationMs?: number;
  captureMode: DesktopAudioMode;
  createdAt: string;
}

export interface DesktopTopChromeState {
  hasTopChrome?: boolean;
  showTopChrome?: boolean;
  isFullScreen?: boolean;
}
