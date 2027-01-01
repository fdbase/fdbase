/**
 * Typed HTTP API client for ADR-0008 unified `core.agent` endpoints (contract #25):
 * - `GET  /api/v1/spaces/{space_id}/agent/supervisor`
 * - `POST /api/v1/spaces/{space_id}/agent/supervisor/dispatch`
 * - `GET  /api/v1/spaces/{space_id}/agent/needs-you`
 * - `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/switch-executor`
 * - `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/rewind`
 *
 * All helpers degrade gracefully (returning `null` when an older backend lacks the route)
 * so NSH desktop never hard-crashes against mixed-version servers.
 */
import type {
  DispatchSupervisorRequest,
  DispatchSupervisorResponse,
  NeedsYouResponse,
  RewindConversationRequest,
  RewindConversationResponse,
  SpaceSupervisorResponse,
  SwitchExecutorRequest,
  SwitchExecutorResponse,
} from "./agentHubTypes";
import { apiClient } from "./api";

const enc = (value: string): string => encodeURIComponent(value);

/** Fetches or idempotently creates the space's pinned Super Agent conversation + active workers. */
export async function getSpaceSupervisor(
  spaceId: string,
  signal?: AbortSignal,
): Promise<SpaceSupervisorResponse | null> {
  if (!spaceId) return null;
  try {
    return await apiClient.get<SpaceSupervisorResponse>(
      `/api/v1/spaces/${enc(spaceId)}/agent/supervisor`,
      signal,
    );
  } catch {
    // Graceful fallback when connected to an older backend without /agent/supervisor
    return null;
  }
}

/** Dispatches 1..=16 isolated worker sub-conversations from the Space Supervisor. */
export function dispatchSupervisorWorkers(
  spaceId: string,
  req: DispatchSupervisorRequest,
  signal?: AbortSignal,
): Promise<DispatchSupervisorResponse> {
  return apiClient.post<DispatchSupervisorResponse>(
    `/api/v1/spaces/${enc(spaceId)}/agent/supervisor/dispatch`,
    req,
    signal,
  );
}

/** Fetches the unified space-wide "Needs You" aggregator payload. */
export async function getAgentNeedsYou(
  spaceId: string,
  signal?: AbortSignal,
): Promise<NeedsYouResponse | null> {
  if (!spaceId) return null;
  try {
    return await apiClient.get<NeedsYouResponse>(
      `/api/v1/spaces/${enc(spaceId)}/agent/needs-you`,
      signal,
    );
  } catch {
    // Graceful fallback when connected to an older backend without /agent/needs-you
    return null;
  }
}

/** Hot-switches the active executor mid-session and returns the deterministic Handoff Recap. */
export async function switchConversationExecutor(
  spaceId: string,
  conversationId: string,
  req: SwitchExecutorRequest,
  signal?: AbortSignal,
): Promise<SwitchExecutorResponse | null> {
  if (!spaceId || !conversationId) return null;
  try {
    return await apiClient.post<SwitchExecutorResponse>(
      `/api/v1/spaces/${enc(spaceId)}/chat/conversations/${enc(conversationId)}/switch-executor`,
      req,
      signal,
    );
  } catch {
    // Graceful fallback when connected to an older backend or local-only thread
    return null;
  }
}

/** Rewinds a conversation back to a target user message and returns recalled composer text. */
export async function rewindConversation(
  spaceId: string,
  conversationId: string,
  req: RewindConversationRequest,
  signal?: AbortSignal,
): Promise<RewindConversationResponse | null> {
  if (!spaceId || !conversationId) return null;
  try {
    return await apiClient.post<RewindConversationResponse>(
      `/api/v1/spaces/${enc(spaceId)}/chat/conversations/${enc(conversationId)}/rewind`,
      req,
      signal,
    );
  } catch {
    // Graceful fallback when connected to an older backend or local-only thread
    return null;
  }
}
