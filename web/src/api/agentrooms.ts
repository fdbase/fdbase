import { requestJSON, unwrapItems } from "../lib/http.ts";
import type {
  AgentProfile,
  CreateAgentProfileRequest,
  RoomTurnRequest,
  RoomTurnResponse,
  StopRoomTurnResponse,
  UpdateAgentProfileRequest,
} from "../types.ts";

export const agentroomsApi = {
  stopRoomTurn(id: string): Promise<StopRoomTurnResponse> {
    return requestJSON<StopRoomTurnResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/room-stop`,
      {
        method: "POST",
      },
    );
  },

  async listAgentProfiles(spaceId?: string): Promise<AgentProfile[]> {
    const suffix = spaceId?.trim() ? `?space_id=${encodeURIComponent(spaceId.trim())}` : "";
    const data = await requestJSON<{ items?: AgentProfile[] } | AgentProfile[]>(
      `/api/v1/agent-profiles${suffix}`,
    );
    return unwrapItems(data);
  },

  async createAgentProfile(input: CreateAgentProfileRequest): Promise<AgentProfile> {
    const data = await requestJSON<{ profile?: AgentProfile } & Partial<AgentProfile>>(
      "/api/v1/agent-profiles",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.profile ?? data) as AgentProfile;
  },

  updateAgentProfile(id: string, input: UpdateAgentProfileRequest): Promise<AgentProfile> {
    return requestJSON<AgentProfile>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  deleteAgentProfile(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async runConversationRoomTurn(
    conversationId: string,
    input: RoomTurnRequest,
  ): Promise<RoomTurnResponse> {
    const data = await requestJSON<RoomTurnResponse>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/room-turn`,
      {
        method: "POST",
        body: JSON.stringify({
          content: input.content,
          mode: input.mode,
          mentions: input.mentions,
        }),
      },
    );
    return {
      ...data,
      replies: data.replies ?? [],
      messages: data.messages ?? [],
    };
  },
};
