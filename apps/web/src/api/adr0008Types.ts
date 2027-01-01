/* ==========================================================================
   ADR-0008 Additive Extensions Over Generated OpenAPI DTOs
   Graceful fallback when older servers omit new optional fields.
   ========================================================================== */

import type {
  ApprovalSummary as GeneratedApprovalSummary,
  ConversationId,
  ConversationSummary as GeneratedConversationSummary,
  PluginListResponse as GeneratedPluginListResponse,
  PluginSummary as GeneratedPluginSummary,
} from '@fdbase/api-client';

/** ADR-0008 two-layer parent-child plugin fields (#26). */
export interface PluginSummary
  extends Omit<
    GeneratedPluginSummary,
    'parent_id' | 'self_enabled' | 'effective_enabled'
  > {
  parent_id?: string | null;
  self_enabled?: boolean;
  effective_enabled?: boolean;
  aliases?: string[];
}

export interface PluginListResponse
  extends Omit<GeneratedPluginListResponse, 'plugins'> {
  plugins: PluginSummary[];
}

/** ADR-0008 unified executor target snapshot (#25). */
export interface ExecutorTargetDto {
  engine?: string | null;
  provider_id?: string | null;
  model?: string | null;
  compute_node_id?: string | null;
  project_root?: string | null;
  reasoning_effort?: string | null;
  approval_mode?: string | null;
}

export type ConversationKind =
  | 'standard'
  | 'supervisor'
  | 'worker'
  | 'automation';

/** ADR-0008 conversation metadata (#25). */
export interface ConversationSummary
  extends Omit<
    GeneratedConversationSummary,
    | 'conversation_kind'
    | 'parent_conversation_id'
    | 'worker_status'
    | 'batch_id'
    | 'bot_id'
    | 'active_executor'
    | 'attention_dot'
  > {
  conversation_kind?: ConversationKind | string | null;
  parent_conversation_id?: ConversationId | null;
  worker_status?: 'running' | 'completed' | 'blocked' | string | null;
  batch_id?: string | null;
  bot_id?: string | null;
  active_executor?: ExecutorTargetDto | null;
  attention_dot?: 'needs_you' | 'failed' | 'unread' | null;
}

/** ADR-0008 TrustCeiling approval extension (#25). */
export interface ApprovalSummary extends GeneratedApprovalSummary {
  allow_always_stripped?: boolean;
}
