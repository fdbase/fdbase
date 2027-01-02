/* ==========================================================================
   ADR-0002 / ADR-0013 Unified Extension Identity, 9 Canonical UI Slots,
   G1 Declarative UI & G2 @fdbase/ui-bridge JSON-RPC 2.0 Types
   ========================================================================== */

export type PluginGrade = 'G0' | 'G1' | 'G2' | 'G3';

export type PluginDriver =
  | 'skill'
  | 'mcp'
  | 'harness'
  | 'sidecar'
  | 'wasm'
  | 'builtin';

export type PluginCapabilitySlot =
  | 'data'
  | 'tools'
  | 'agent'
  | 'memory'
  | 'ui'
  | 'connect_transport';

export type UiSlot =
  | 'context_action'
  | 'file_renderer'
  | 'table_view'
  | 'chat_artifact'
  | 'inspector'
  | 'standalone_page'
  | 'home_widget'
  | 'workspace_node'
  | 'editor_embed';

export interface UnifiedExtensionEntry {
  id: string;
  name: string;
  description?: string;
  version?: string;
  grade: PluginGrade;
  driver: PluginDriver;
  capabilities: PluginCapabilitySlot[];
  ui_slots: UiSlot[];
  enabled: boolean;
  status?: string;
  space_id?: string | null;
  admin_only?: boolean;
  tools?: string[];
  source_url?: string | null;
  metadata?: Record<string, unknown>;
}

export interface UnifiedExtensionCatalogResponse {
  space_id?: string | null;
  total?: number;
  entries: UnifiedExtensionEntry[];
}

/* ==========================================================================
   G1 Declarative Tone UI JSON Card Specification
   ========================================================================== */

export type DeclarativeTone = 'neutral' | 'attention' | 'danger' | 'ok';

export interface DeclarativeCardBadge {
  label: string;
  tone?: DeclarativeTone;
  mono?: boolean;
}

export interface DeclarativeCardMetric {
  label: string;
  value: string;
  hint?: string;
}

export interface DeclarativeCardRow {
  label: string;
  value: string;
  mono?: boolean;
}

export interface DeclarativeCardAction {
  id: string;
  label: string;
  intent: 'primary' | 'secondary' | 'hitl_write';
  payload?: Record<string, unknown>;
}

export interface DeclarativeCardSpec {
  id: string;
  pluginId: string;
  slot: UiSlot;
  title: string;
  subtitle?: string;
  sourceUri?: string;
  badges?: DeclarativeCardBadge[];
  metrics?: DeclarativeCardMetric[];
  rows?: DeclarativeCardRow[];
  actions?: DeclarativeCardAction[];
}

/* ==========================================================================
   G2 @fdbase/ui-bridge JSON-RPC 2.0 Protocol Types
   ========================================================================== */

export type UiBridgeAllowedMethod =
  | 'theme.get'
  | 'context.get'
  | 'query.readonly'
  | 'nav.request'
  | 'hitl.proposeWrite';

export interface UiBridgeThemeTokens {
  '--bg': string;
  '--surface': string;
  '--ink': string;
  '--ink-muted': string;
  '--border': string;
  '--accent': string;
  resolvedTheme: 'light' | 'dark';
}

export interface UiBridgeContext {
  spaceId: string;
  sourceUri: string;
  pluginId: string;
  slot: UiSlot;
}

export interface UiBridgeWriteProposal {
  proposalId: string;
  pluginId: string;
  slot: UiSlot;
  action: string;
  targetUri: string;
  summary: string;
  payload: unknown;
  createdAt: string;
}

export interface UiBridgeRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface UiBridgeRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface UiBridgeRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: UiBridgeRpcError;
}

export interface UiBridgeEvent {
  jsonrpc: '2.0';
  method: 'theme.updated' | 'context.updated';
  params: unknown;
}

export interface UiBridgeAuditEntry {
  id: string;
  method: string;
  status: 'ok' | 'forbidden' | 'not_found' | 'pending_hitl' | 'error';
  code?: number;
  detail: string;
  timestamp: string;
}
