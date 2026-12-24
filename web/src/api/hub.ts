import { requestJSON, signalInit, unwrapItems, type ApiRequestOptions } from "../lib/http.ts";
import type {
  AgentProfile,
  AgentRunSummary,
  CompactConversationResponse,
  ConversationImportRequest,
  ConversationImportResponse,
  ConversationMessage,
  ConversationRecord,
  CreateAgentProfileRequest,
  GlobalSearchHit,
  GlobalSearchResponse,
  PromoteConversationKBResponse,
  ResolvedResource,
  RoomTurnRequest,
  RoomTurnResponse,
  SendConversationMessageInput,
  SendConversationMessageResponse,
  SessionRecord,
  StopRoomTurnResponse,
  SyncExternalRunRequest,
  SyncExternalRunResponse,
  TaskMode,
  UpdateAgentProfileRequest,
  UpdateConversationMemoryResponse,
  UpdateConversationRequest,
} from "../types.ts";

export const hubApi = {
  async listConversations(params?: {
    spaceId?: string;
    spaceSlug?: string;
    projectId?: string;
    signal?: AbortSignal;
  }): Promise<ConversationRecord[]> {
    const qs = new URLSearchParams();
    if (params?.spaceId) qs.set("space_id", params.spaceId);
    if (params?.spaceSlug) qs.set("space_slug", params.spaceSlug);
    if (params?.projectId) qs.set("project_id", params.projectId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ConversationRecord[] } | ConversationRecord[]>(
      `/api/v1/conversations${suffix}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return unwrapItems(data);
  },

  createConversation(input: {
    space_id?: string;
    space_slug?: string;
    project_id?: string;
    title?: string;
    mode?: string;
    kind?: string;
  }): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>("/api/v1/conversations", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getConversation(id: string, options?: ApiRequestOptions): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>(
      `/api/v1/conversations/${encodeURIComponent(id)}`,
      signalInit(options),
    );
  },

  async listConversationMessages(
    id: string,
    afterSeq = 0,
    options?: ApiRequestOptions,
  ): Promise<ConversationMessage[]> {
    const q = afterSeq > 0 ? `?after_seq=${encodeURIComponent(String(afterSeq))}` : "";
    const data = await requestJSON<{ items?: ConversationMessage[] } | ConversationMessage[]>(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages${q}`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  sendConversationMessage(
    id: string,
    input: SendConversationMessageInput,
  ): Promise<SendConversationMessageResponse> {
    const modelAlias = input.model_alias?.trim();
    const engine = input.engine?.trim();
    const agentProfileId = input.agent_profile_id?.trim();
    const approvalMode = input.approval_mode?.trim();
    const reasoningEffort = input.reasoning_effort?.trim();
    const executionLocality = input.execution_locality?.trim();
    const billingMode = input.billing_mode?.trim();
    const workDir = input.work_dir?.trim();
    const computeNodeSlug = input.compute_node_slug?.trim();
    return requestJSON<SendConversationMessageResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          content: input.content,
          message: input.content,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(modelAlias ? { model_alias: modelAlias } : {}),
          ...(engine ? { engine } : {}),
          ...(agentProfileId ? { agent_profile_id: agentProfileId } : {}),
          ...(approvalMode ? { approval_mode: approvalMode } : {}),
          ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(input.streaming_behavior ? { streaming_behavior: input.streaming_behavior } : {}),
          ...(executionLocality ? { execution_locality: executionLocality } : {}),
          ...(billingMode ? { billing_mode: billingMode } : {}),
          ...(workDir ? { work_dir: workDir } : {}),
          ...(computeNodeSlug ? { compute_node_slug: computeNodeSlug } : {}),
        }),
      },
    );
  },

  async listConversationRuns(id: string, options?: ApiRequestOptions): Promise<AgentRunSummary[]> {
    const data = await requestJSON<{ items?: AgentRunSummary[] } | AgentRunSummary[]>(
      `/api/v1/conversations/${encodeURIComponent(id)}/runs`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  syncExternalRun(
    conversationId: string,
    runId: string,
    payload: SyncExternalRunRequest,
  ): Promise<SyncExternalRunResponse> {
    return requestJSON<SyncExternalRunResponse>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}/sync`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  },

  abortConversation(id: string): Promise<{ aborted?: boolean }> {
    return requestJSON<{ aborted?: boolean }>(
      `/api/v1/conversations/${encodeURIComponent(id)}/abort`,
      { method: "POST" },
    );
  },

  updateConversation(id: string, patch: UpdateConversationRequest): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  renameConversation(id: string, title: string): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  },

  compactConversation(id: string): Promise<CompactConversationResponse> {
    return requestJSON<CompactConversationResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/compact`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  updateConversationMemory(
    id: string,
    memoryMd: string,
  ): Promise<UpdateConversationMemoryResponse> {
    return requestJSON<UpdateConversationMemoryResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/memory`,
      {
        method: "PATCH",
        body: JSON.stringify({ memory_md: memoryMd }),
      },
    );
  },

  deleteConversation(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  promoteConversationToKB(
    id: string,
    input: { seq?: number; seqs?: number[] } = {},
  ): Promise<PromoteConversationKBResponse> {
    return requestJSON<PromoteConversationKBResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/promote-kb`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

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

  importConversationHistory(
    slug: string,
    input: ConversationImportRequest,
  ): Promise<ConversationImportResponse> {
    return requestJSON<ConversationImportResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/conversations/import`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  requestSearchRaw<T = unknown>(params: {
    q: string;
    types?: string;
    space?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const qs = new URLSearchParams();
    qs.set("q", params.q);
    if (params.types && params.types !== "all") qs.set("types", params.types);
    if (params.space && params.space !== "all") qs.set("space", params.space);
    if (typeof params.limit === "number" && params.limit > 0) qs.set("limit", String(params.limit));
    return requestJSON<T>(
      `/api/v1/search?${qs.toString()}`,
      params.signal ? { signal: params.signal } : undefined,
    );
  },

  async globalSearch(
    query: string,
    opts?: { types?: string[]; limit?: number; signal?: AbortSignal },
  ): Promise<GlobalSearchResponse> {
    type RawHit = Partial<GlobalSearchHit> & {
      source_uri?: string;
      source_kind?: string;
      kind?: string;
      name?: string;
      content?: string;
      rel_path?: string;
    };
    type RawGroup = { type?: string; kind?: string; items?: RawHit[] };
    const raw = await this.requestSearchRaw<
      | {
          query?: string;
          items?: RawHit[];
          results?: RawHit[];
          groups?: RawGroup[] | Record<string, RawHit[]>;
          total?: number;
        }
      | RawHit[]
    >({
      q: query,
      types: opts?.types && opts.types.length > 0 ? opts.types.join(",") : undefined,
      limit: opts?.limit,
      signal: opts?.signal,
    });

    const normalizeHit = (item: RawHit, fallbackType = "file"): GlobalSearchHit => ({
      id: item.id,
      type: item.type || item.kind || item.source_kind || fallbackType,
      title: item.title || item.name || item.rel_path || item.uri || item.source_uri || "",
      snippet: item.snippet ?? item.content,
      uri: item.uri || item.source_uri || "",
      space_slug: item.space_slug,
      space_name: item.space_name,
      score: item.score,
      updated_at: item.updated_at,
    });

    if (Array.isArray(raw)) {
      const items = raw.map((h) => normalizeHit(h)).filter((h) => Boolean(h.uri || h.title));
      return { query, items, total: items.length };
    }

    const collected: GlobalSearchHit[] = [];
    if (Array.isArray(raw?.items)) {
      for (const h of raw.items) collected.push(normalizeHit(h));
    } else if (Array.isArray(raw?.results)) {
      for (const h of raw.results) collected.push(normalizeHit(h));
    } else if (Array.isArray(raw?.groups)) {
      for (const g of raw.groups) {
        const gType = g.type || g.kind || "file";
        for (const h of g.items ?? []) collected.push(normalizeHit(h, gType));
      }
    } else if (raw?.groups && typeof raw.groups === "object") {
      for (const [gType, arr] of Object.entries(raw.groups)) {
        if (!Array.isArray(arr)) continue;
        for (const h of arr) collected.push(normalizeHit(h, gType));
      }
    }

    const items = collected.filter((h) => Boolean(h.uri || h.title));
    return {
      query: raw?.query ?? query,
      items,
      total: typeof raw?.total === "number" ? raw.total : items.length,
    };
  },

  resolveResourceUri(uri: string, options?: ApiRequestOptions): Promise<ResolvedResource> {
    const qs = new URLSearchParams({ uri });
    return requestJSON<ResolvedResource>(
      `/api/v1/resources/resolve?${qs.toString()}`,
      signalInit(options),
    );
  },

  listSessions(spaceSlug = "", options?: ApiRequestOptions): Promise<{ items: SessionRecord[] }> {
    const q = spaceSlug ? `?space_slug=${encodeURIComponent(spaceSlug)}` : "";
    return requestJSON<{ items: SessionRecord[] }>(`/api/v1/sessions${q}`, signalInit(options));
  },

  createSession(input: {
    space_slug: string;
    title?: string;
    mode: TaskMode;
    model_pattern?: string;
  }): Promise<SessionRecord> {
    return requestJSON<SessionRecord>("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getSession(id: string): Promise<SessionRecord> {
    return requestJSON<SessionRecord>(`/api/v1/sessions/${encodeURIComponent(id)}`);
  },

  sendMessage(
    id: string,
    message: string,
    streamingBehavior?: "steer" | "followUp",
  ): Promise<SessionRecord> {
    return requestJSON<SessionRecord>(`/api/v1/sessions/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message,
        ...(streamingBehavior ? { streaming_behavior: streamingBehavior } : {}),
      }),
    });
  },

  abortSession(id: string): Promise<{ aborted: boolean }> {
    return requestJSON<{ aborted: boolean }>(`/api/v1/sessions/${encodeURIComponent(id)}/abort`, {
      method: "POST",
    });
  },
};
