/**
 * Outbound MCP Servers, Space Skills, and Gateway Models HTTP API methods,
 * extracted from `api.ts` for shrink-only file-size hygiene.
 */
import type {
  CreateMcpServerRequest,
  CreateSkillRequest,
  GatewayModelItem,
  GatewayModelsResponse,
  InvokeMcpToolRequest,
  McpDiscoveredTool,
  McpServerSummary,
  McpSyncResponse,
  McpToolCallResponse,
  SkillScanReport,
  SkillSummary,
  UpdateMcpServerRequest,
  UpdateSkillRequest,
} from "./types";

export type ApiRequestFn = <T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; headers?: Record<string, string>; rawBody?: BodyInit },
) => Promise<T>;

export function createExtensionsAndModelsApi(request: ApiRequestFn) {
  return {
    /* ── PG17 Outbound MCP Servers (`/api/v1/mcp/servers`) ────────────── */
    listMcpServers: async (spaceId?: string, signal?: AbortSignal): Promise<McpServerSummary[]> => {
      const qs = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : "";
      const raw = await request<
        McpServerSummary[] | { servers?: McpServerSummary[]; items?: McpServerSummary[] }
      >("GET", `/api/v1/mcp/servers${qs}`, undefined, { signal });
      if (Array.isArray(raw)) return raw;
      return raw.servers ?? raw.items ?? [];
    },

    createMcpServer: (body: CreateMcpServerRequest) =>
      request<McpServerSummary>("POST", "/api/v1/mcp/servers", body),

    updateMcpServer: (serverId: string, body: UpdateMcpServerRequest) =>
      request<McpServerSummary>(
        "PATCH",
        `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
        body,
      ),

    deleteMcpServer: (serverId: string) =>
      request<void>("DELETE", `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`),

    syncMcpServer: (serverId: string) =>
      request<McpSyncResponse>(
        "POST",
        `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
      ),

    /** Tests connectivity and refreshes discovered tools via `POST /api/v1/mcp/servers/{id}/sync`. */
    testMcpServer: (serverId: string) =>
      request<McpSyncResponse>(
        "POST",
        `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
      ),

    /** Returns discovered tools for an MCP server (syncing live when `refresh: true`). */
    listMcpServerTools: async (
      serverId: string,
      opts?: { refresh?: boolean; spaceId?: string; signal?: AbortSignal },
    ): Promise<McpDiscoveredTool[]> => {
      if (opts?.refresh) {
        const synced = await request<McpSyncResponse>(
          "POST",
          `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
          undefined,
          { signal: opts.signal },
        );
        return Array.isArray(synced.server?.discovered_tools) ? synced.server.discovered_tools : [];
      }
      const qs = opts?.spaceId ? `?space_id=${encodeURIComponent(opts.spaceId)}` : "";
      const raw = await request<
        McpServerSummary[] | { servers?: McpServerSummary[]; items?: McpServerSummary[] }
      >("GET", `/api/v1/mcp/servers${qs}`, undefined, {
        signal: opts?.signal,
      });
      const servers = Array.isArray(raw) ? raw : (raw.servers ?? raw.items ?? []);
      const matched = servers.find((s) => s.id === serverId);
      if (matched) {
        return Array.isArray(matched.discovered_tools) ? matched.discovered_tools : [];
      }
      const synced = await request<McpSyncResponse>(
        "POST",
        `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
        undefined,
        { signal: opts?.signal },
      );
      return Array.isArray(synced.server?.discovered_tools) ? synced.server.discovered_tools : [];
    },

    invokeMcpTool: (serverId: string, body: InvokeMcpToolRequest) =>
      request<McpToolCallResponse>(
        "POST",
        `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/invoke`,
        body,
      ),

    /* ── PG17 Space SKILL.md Management (`/api/v1/skills`) ────────────── */
    listSkills: async (spaceId?: string, signal?: AbortSignal): Promise<SkillSummary[]> => {
      const qs = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : "";
      const raw = await request<
        SkillSummary[] | { skills?: SkillSummary[]; items?: SkillSummary[] }
      >("GET", `/api/v1/skills${qs}`, undefined, { signal });
      if (Array.isArray(raw)) return raw;
      return raw.skills ?? raw.items ?? [];
    },

    createSkill: (body: CreateSkillRequest) =>
      request<SkillSummary>("POST", "/api/v1/skills", body),

    updateSkill: (skillId: string, body: UpdateSkillRequest) =>
      request<SkillSummary>("PATCH", `/api/v1/skills/${encodeURIComponent(skillId)}`, body),

    deleteSkill: (skillId: string) =>
      request<void>("DELETE", `/api/v1/skills/${encodeURIComponent(skillId)}`),

    scanSkill: (contentMd: string) =>
      request<SkillScanReport>("POST", "/api/v1/skills/scan", { content_md: contentMd }),

    /* ── ZCode Gateway Models Catalog ─────────────────────────────────── */
    listGatewayModels: async (signal?: AbortSignal): Promise<GatewayModelsResponse> => {
      try {
        const raw = await request<GatewayModelsResponse | GatewayModelItem[]>(
          "GET",
          "/api/v1/gateway/models",
          undefined,
          { signal },
        );
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
        return { models: list };
      } catch {
        try {
          const providers = await request<
            {
              id: string;
              name: string;
              kind: string;
              default_model?: string;
              models?: string[];
              is_default?: boolean;
              enabled?: boolean;
            }[]
          >("GET", "/api/v1/providers", undefined, { signal });
          if (!Array.isArray(providers)) return { models: [] };
          const fallbackModels: GatewayModelItem[] = [];
          for (const p of providers) {
            if (p.enabled === false) continue;
            const ids = new Set<string>();
            if (p.default_model) ids.add(p.default_model);
            for (const m of p.models ?? []) {
              if (m) ids.add(m);
            }
            for (const modelId of ids) {
              const lower = modelId.toLowerCase();
              const thinking =
                lower.includes("claude") ||
                lower.includes("o1") ||
                lower.includes("o3") ||
                lower.includes("r1") ||
                lower.includes("thinking") ||
                lower.includes("reasoner") ||
                lower.includes("gemini-2.5") ||
                lower.includes("gemini-3") ||
                lower.includes("glm-5");
              fallbackModels.push({
                id: modelId,
                display_name: modelId,
                provider_id: p.id,
                provider_name: p.name,
                provider_kind: p.kind,
                capabilities: {
                  thinking,
                  vision:
                    lower.includes("claude") || lower.includes("gpt-4") || lower.includes("gemini"),
                  tool_use: true,
                },
                context_window: 128_000,
                supported_effort_levels: thinking ? ["off", "low", "medium", "high"] : [],
                default_effort: thinking ? "medium" : null,
                is_default: Boolean(p.is_default && modelId === p.default_model),
              });
            }
          }
          return { models: fallbackModels };
        } catch {
          return { models: [] };
        }
      }
    },
  };
}
