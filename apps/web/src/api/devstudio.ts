import { apiFetch } from './client';
import type { ApprovalId, OrgId, SpaceId, UserId } from './types';

export {
  createChannelBinding,
  deleteChannelBinding,
  listChannelBindings,
  listChannelCards,
  sendChannelImCard,
  submitChannelImCardCallback,
} from './endpoints';
export type {
  ChannelBindingId,
  ChannelBindingSummary,
  ChannelCardId,
  ChannelCardStatus,
  ChannelImCardCallbackRequest,
  ChannelImCardCallbackResponse,
  ChannelImCardSummary,
  ChannelProviderKind,
  CreateChannelBindingRequest,
  SendChannelImCardRequest,
} from './types';

/* ==========================================================================
   Connectors (`core.connectors`) — 1-to-1 with crates/fdbase-proto/src/dto/connectors.rs
   ========================================================================== */

export type ConnectorId = string;
export type ConnectorSyncRunId = string;

export type ConnectorStatus = 'active' | 'paused' | 'error';
export type ConnectorDirection = 'inbound' | 'outbound';
export type ConnectorSyncStatus =
  | 'succeeded'
  | 'blocked_antiloop'
  | 'rate_limited'
  | 'pending_approval'
  | 'failed';

export interface ConnectorSummary {
  id: ConnectorId;
  org_id: OrgId;
  space_id: SpaceId;
  name: string;
  connector_kind: string;
  plugin_id: string;
  status: ConnectorStatus;
  rate_limit_rpm: number;
  require_writeback_approval: boolean;
  cursor_json: unknown;
  last_sync_status: ConnectorSyncStatus | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateConnectorRequest {
  space_id: SpaceId;
  name: string;
  connector_kind: string;
  plugin_id: string;
  rate_limit_rpm?: number | null;
  require_writeback_approval?: boolean | null;
  config_json?: unknown;
}

export interface UpdateConnectorRequest {
  name?: string | null;
  status?: ConnectorStatus | null;
  rate_limit_rpm?: number | null;
  require_writeback_approval?: boolean | null;
  cursor_json?: unknown;
}

export interface ConnectorInboundSyncRequest {
  idempotency_key: string;
  origin_echo?: string | null;
  next_cursor_json?: unknown;
  records_json?: unknown[];
}

export interface ConnectorWritebackRequest {
  idempotency_key: string;
  target_external_id: string;
  payload_json: unknown;
  note?: string | null;
}

export interface ConnectorSyncRunSummary {
  id: ConnectorSyncRunId;
  connector_id: ConnectorId;
  space_id: SpaceId;
  direction: ConnectorDirection;
  status: ConnectorSyncStatus;
  idempotency_key: string;
  origin_echo: string | null;
  records_processed: number;
  cursor_after_json: unknown;
  approval_id: ApprovalId | null;
  message: string | null;
  created_at: string;
}

export interface ConnectorSyncResult {
  run: ConnectorSyncRunSummary;
  connector: ConnectorSummary;
  antiloop_blocked: boolean;
  rate_limited: boolean;
  requires_approval: boolean;
  approval_id: ApprovalId | null;
  outbound_echo_token: string | null;
}

/* Channels (`core.channels`) DTOs are unified in `./types` and re-exported above. */

/* ==========================================================================
   DevStudio (`core.devstudio`) — 1-to-1 with crates/fdbase-proto/src/dto/devstudio.rs
   ========================================================================== */

export type DevStudioProbeId = string;

export type DevStudioProbeKind =
  | 'manifest'
  | 'webhook_signature'
  | 'wire_frame'
  | 'fitout_preview';

export interface DevStudioProbeSummary {
  id: DevStudioProbeId;
  org_id: OrgId;
  space_id: SpaceId;
  probe_kind: string;
  ok: boolean;
  summary: string;
  diagnostics: string[];
  created_by: UserId | null;
  created_at: string;
}

export interface RunDevStudioProbeRequest {
  space_id: SpaceId;
  probe_kind: string;
  payload_json: unknown;
  signature_header?: string | null;
  test_secret?: string | null;
}

/* ==========================================================================
   Fitout & RFC 7396 Overlays — 1-to-1 with crates/fdbase-proto/src/dto/fitout.rs
   ========================================================================== */

export type FitoutInstallId = string;
export type OverlayRevisionId = string;

export type FitoutAssetKind = 'template' | 'theme' | 'fitout';
export type FitoutInstallStatus =
  | 'installed'
  | 'upgraded'
  | 'rolled_back'
  | 'failed';
export type OverlayLayerKind = 'l4_vendor' | 'l5_tenant';

export interface FitoutManifestSpec {
  pack_id: string;
  name: string;
  version: string;
  asset_kind: FitoutAssetKind;
  requires_plugins: string[];
  theme_tokens: Record<string, string>;
  config_json: unknown;
}

export interface FitoutInstallSummary {
  id: FitoutInstallId;
  org_id: OrgId;
  space_id: SpaceId;
  pack_id: string;
  pack_name: string;
  version: string;
  asset_kind: FitoutAssetKind;
  status: FitoutInstallStatus;
  effective_json: unknown;
  l5_custom_keys: string[];
  created_at: string;
  updated_at: string;
}

export interface ImportFitoutRequest {
  space_id: SpaceId;
  manifest: FitoutManifestSpec;
}

export interface ApplyOverlayPatchRequest {
  layer: OverlayLayerKind;
  version_tag: string;
  patch_json: unknown;
}

export interface OverlayUpgradeResult {
  install: FitoutInstallSummary;
  version_before: string;
  version_after: string;
  vendor_keys_applied: string[];
  tenant_l5_keys_preserved: string[];
}

export interface OverlayRevisionSummary {
  id: OverlayRevisionId;
  install_id: FitoutInstallId;
  layer: OverlayLayerKind;
  version_tag: string;
  patch_json: unknown;
  created_at: string;
}

/* ==========================================================================
   API Helpers (strictly via apiFetch)
   ========================================================================== */

function buildQuery(
  params: Record<string, string | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value.trim().length > 0) {
      search.set(key, value);
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listConnectors(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<ConnectorSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<ConnectorSummary[]>(`/api/v1/connectors${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createConnector(
  req: CreateConnectorRequest,
  signal?: AbortSignal,
): Promise<ConnectorSummary> {
  return apiFetch<ConnectorSummary>('/api/v1/connectors', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function runConnectorInbound(
  id: ConnectorId,
  req: ConnectorInboundSyncRequest,
  signal?: AbortSignal,
): Promise<ConnectorSyncResult> {
  return apiFetch<ConnectorSyncResult>(
    `/api/v1/connectors/${encodeURIComponent(id)}/inbound`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function runConnectorWriteback(
  id: ConnectorId,
  req: ConnectorWritebackRequest,
  signal?: AbortSignal,
): Promise<ConnectorSyncResult> {
  return apiFetch<ConnectorSyncResult>(
    `/api/v1/connectors/${encodeURIComponent(id)}/writeback`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function listConnectorRuns(
  id: ConnectorId,
  signal?: AbortSignal,
): Promise<ConnectorSyncRunSummary[]> {
  return apiFetch<ConnectorSyncRunSummary[]>(
    `/api/v1/connectors/${encodeURIComponent(id)}/runs`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function listDevStudioProbes(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<DevStudioProbeSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<DevStudioProbeSummary[]>(`/api/v1/devstudio/probes${qs}`, {
    method: 'GET',
    signal,
  });
}

export function runDevStudioProbe(
  req: RunDevStudioProbeRequest,
  signal?: AbortSignal,
): Promise<DevStudioProbeSummary> {
  return apiFetch<DevStudioProbeSummary>('/api/v1/devstudio/probes', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function listFitoutInstalls(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<FitoutInstallSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<FitoutInstallSummary[]>(`/api/v1/fitout/installs${qs}`, {
    method: 'GET',
    signal,
  });
}

export function importFitout(
  req: ImportFitoutRequest,
  signal?: AbortSignal,
): Promise<FitoutInstallSummary> {
  return apiFetch<FitoutInstallSummary>('/api/v1/fitout/import', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function applyFitoutOverlay(
  installId: FitoutInstallId,
  req: ApplyOverlayPatchRequest,
  signal?: AbortSignal,
): Promise<OverlayUpgradeResult> {
  return apiFetch<OverlayUpgradeResult>(
    `/api/v1/fitout/installs/${encodeURIComponent(installId)}/overlay`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}
