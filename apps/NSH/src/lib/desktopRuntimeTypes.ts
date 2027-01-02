/**
 * Desktop runtime, local AI probing, incremental updater, PG17 backup/sync,
 * and local intelligence discovery DTO types (re-exported from `./types`).
 */

/* ── P2-1 Local AI Tool Probing & Controlled Vault Import ────────────── */

export type LocalAiToolKind =
  | "ollama"
  | "claude_code"
  | "codex"
  | "z_code"
  | "open_ai_compatible";

export interface RedactedProviderCandidate {
  id: string;
  sourceTool: LocalAiToolKind;
  name: string;
  kind: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  hasApiKey: boolean;
  sourceHint: string;
}

export interface LocalAiProbeOptions {
  homeDir?: string;
  ollamaBaseUrl?: string;
  timeoutMs?: number;
  skipOllamaHttp?: boolean;
}

export interface ImportLocalProviderRequest {
  candidateId: string;
  serverId?: string;
  serverUrl?: string;
  bearerToken?: string;
  nameOverride?: string;
  defaultModelOverride?: string;
  isDefault?: boolean;
  probe?: LocalAiProbeOptions;
}

export interface ImportLocalProviderResult {
  candidateId: string;
  imported: boolean;
  providerId?: string | null;
  name: string;
  kind: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  hasApiKey: boolean;
}

/* ── P2-2 In-App Incremental Updater ─────────────────────────────────── */

export type DesktopUpdaterPhase =
  | "idle"
  | "checking"
  | "unconfigured"
  | "not_published"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verified"
  | "ready_to_restart"
  | "error";

export type DesktopUpdaterChannel = "stable" | "beta";

export interface DesktopUpdaterStatus {
  phase: DesktopUpdaterPhase;
  currentVersion: string;
  latestVersion?: string | null;
  updateAvailable: boolean;
  channel?: string | null;
  notesMd: string;
  publishedAt?: string | null;
  artifactUrl?: string | null;
  expectedSha256?: string | null;
  downloadedPath?: string | null;
  verifiedSha256?: string | null;
  lastCheckedAt?: string | null;
  error?: string | null;
  sourceUrl?: string | null;
  serverVersion?: string | null;
  serverUpdateAvailable?: boolean;
  message?: string | null;
  defaultSourceUrl?: string;
  customManifestUrl?: string | null;
  customManifestPublicKey?: string | null;
  effectiveSourceUrl?: string | null;
  hasPublicKey?: boolean;
}

export interface UpdaterConfigRequest {
  manifestUrl?: string | null;
  manifestPublicKey?: string | null;
  resetToDefault?: boolean;
}

export interface UpdaterCheckRequest {
  serverId?: string;
  serverUrl?: string;
  bearerToken?: string;
  manifestUrl?: string;
  manifestPublicKey?: string;
  channel?: DesktopUpdaterChannel;
}

export interface UpdaterDownloadRequest {
  serverId?: string;
  version?: string;
  artifactUrl?: string;
  expectedSha256?: string;
  bearerToken?: string;
}

export interface UpdaterRestartRequest {
  dryRun?: boolean;
}

export interface UpdaterRestartResult {
  scheduled: boolean;
  dryRun: boolean;
  targetVersion: string;
  artifactPath: string;
  verifiedSha256: string;
  handoffMarkerPath: string;
  helperScriptPath?: string | null;
  appBundlePath?: string | null;
}

/* ── P2-2 Portable PG17 + Blobs Encrypted Backup & Remote Sync ───────── */

export interface BackupCreateRequest {
  outputPath: string;
  passphrase: string;
  dataDir?: string;
  pgDumpPath?: string;
  pgDatabaseUrl?: string;
}

export interface BackupSummary {
  backupId: string;
  archivePath: string;
  archiveSizeBytes: number;
  archiveSha256: string;
  createdAt: string;
  pgDumpIncluded: boolean;
  blobCount: number;
  blobTotalBytes: number;
}

export interface BackupVerifyRequest {
  archivePath: string;
  passphrase: string;
}

export interface BackupVerifyResult {
  valid: boolean;
  backupId: string;
  createdAt: string;
  engine: string;
  pgDumpIncluded: boolean;
  blobCount: number;
  blobTotalBytes: number;
  verifiedFiles: number;
  archiveSha256: string;
}

export interface BackupRestoreRequest {
  archivePath: string;
  passphrase: string;
  targetDataDir?: string;
  pgDatabaseUrl?: string;
}

export interface RestoreSummary {
  backupId: string;
  targetDataDir: string;
  restoredBlobs: number;
  restoredBytes: number;
  pgDumpRestoredPath?: string | null;
  pgRestoreExecuted: boolean;
}

export interface BackupSyncRemoteRequest {
  archivePath: string;
  serverId?: string;
  serverUrl?: string;
  bearerToken?: string;
}

export interface RemoteBackupSyncResult {
  synced: boolean;
  serverUrl: string;
  backupId: string;
  archiveSha256: string;
  bytesUploaded: number;
  remoteStatus: number;
  remoteRef?: string | null;
}

/* ── Local Intelligence Discovery (`edge-core/src/discovery.rs`) ──────── */

export interface DiscoveredCliAgent {
  id: string;
  display_name: string;
  binary: string;
  resolved_path?: string | null;
  available: boolean;
  version?: string | null;
  protocol: string;
  auth_ready: boolean;
  capabilities: string[];
}

export interface DiscoveredLocalModelDetail {
  name: string;
  size_bytes?: number | null;
  parameter_size?: string | null;
  quantization?: string | null;
  family?: string | null;
  modified_at?: string | null;
}

export interface DiscoveredLocalModelServer {
  engine: string;
  base_url: string;
  probe_url: string;
  protocol: string;
  status: string;
  latency_ms?: number | null;
  models: string[];
  model_details?: DiscoveredLocalModelDetail[] | null;
}

export interface DiscoveredLocalAsr {
  engine: string;
  available: boolean;
  http_online: boolean;
  base_url: string;
  probe_url: string;
  latency_ms?: number | null;
  cli_available: boolean;
  cli_path?: string | null;
  cli_version?: string | null;
  models: string[];
  capabilities: string[];
}

export interface LocalIntelligenceDiscoveryResult {
  discovered_at: string;
  installed_agents: DiscoveredCliAgent[];
  cli_agents: DiscoveredCliAgent[];
  local_models: DiscoveredLocalModelServer[];
  local_asr?: DiscoveredLocalAsr | null;
}
