import { requestJSON, signalInit, unwrapItems, type ApiRequestOptions } from "../lib/http.ts";
import type {
  ComputeNodeItem,
  CreateDevAppRequest,
  CreateMCPServerRequest,
  CreateSkillRequest,
  CreateWorkflowRequest,
  DevAppItem,
  ExtensionCatalogItem,
  ExtensionsCatalogResponse,
  ExtensionSummary,
  HolidayCheckResponse,
  MCPServerItem,
  PublishDevAppRequest,
  RollbackDevAppRequest,
  SkillItem,
  SkillScanResponse,
  ValidateExtensionManifestResponse,
  WorkflowItem,
  WorkflowRunItem,
  WorkflowSchedulePreviewRequest,
  WorkflowSchedulePreviewResponse,
} from "../types.ts";

export const devstudioApi = {
  async listExtensions(): Promise<ExtensionSummary[]> {
    const data = await requestJSON<{ items?: ExtensionSummary[] } | ExtensionSummary[]>(
      "/api/v1/extensions",
    );
    return unwrapItems(data).map((ext) => ({
      ...ext,
      slots: ext.slots ?? [],
    }));
  },

  validateExtensionManifest(manifestJson: string): Promise<ValidateExtensionManifestResponse> {
    return requestJSON<ValidateExtensionManifestResponse>("/api/v1/extensions/validate-manifest", {
      method: "POST",
      body: JSON.stringify({ manifest_json: manifestJson }),
    });
  },

  async getExtensionsCatalog(options?: ApiRequestOptions): Promise<ExtensionsCatalogResponse> {
    const data = await requestJSON<
      Partial<ExtensionsCatalogResponse> & { items?: ExtensionCatalogItem[] }
    >("/api/v1/extensions/catalog", signalInit(options));
    return {
      items: Array.isArray(data?.items) ? data.items : [],
      modules: Array.isArray(data?.modules) ? data.modules : undefined,
      channels: Array.isArray(data?.channels) ? data.channels : undefined,
      packs: Array.isArray(data?.packs) ? data.packs : undefined,
      summary: data?.summary,
    };
  },

  async listApps(): Promise<DevAppItem[]> {
    const data = await requestJSON<{ items?: DevAppItem[] } | DevAppItem[]>("/api/v1/apps");
    return unwrapItems(data).map((app) => ({
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || "v0.1.0",
      releases: app.releases ?? [],
    }));
  },

  async createApp(input: CreateDevAppRequest): Promise<DevAppItem> {
    const data = await requestJSON<{ app?: DevAppItem } & Partial<DevAppItem>>("/api/v1/apps", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const app = (data.app ?? data) as DevAppItem;
    return {
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || "v0.1.0",
      releases: app.releases ?? [],
    };
  },

  async publishApp(id: string, input: PublishDevAppRequest): Promise<DevAppItem> {
    const data = await requestJSON<{ app?: DevAppItem } & Partial<DevAppItem>>(
      `/api/v1/apps/${encodeURIComponent(id)}/publish`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const app = (data.app ?? data) as DevAppItem;
    return {
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || input.version,
      releases: app.releases ?? [],
    };
  },

  async rollbackApp(id: string, input: RollbackDevAppRequest = {}): Promise<DevAppItem> {
    const data = await requestJSON<{ app?: DevAppItem } & Partial<DevAppItem>>(
      `/api/v1/apps/${encodeURIComponent(id)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const app = (data.app ?? data) as DevAppItem;
    return {
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || "v0.1.0",
      releases: app.releases ?? [],
    };
  },

  async listSkills(opts?: {
    spaceId?: string;
    enabledOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<SkillItem[]> {
    const qs = new URLSearchParams();
    if (opts?.spaceId?.trim()) qs.set("space_id", opts.spaceId.trim());
    if (opts?.enabledOnly) qs.set("enabled_only", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: SkillItem[] } | SkillItem[]>(
      `/api/v1/skills${suffix}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
    return unwrapItems(data);
  },

  scanSkill(contentMd: string): Promise<SkillScanResponse> {
    return requestJSON<SkillScanResponse>("/api/v1/skills/scan", {
      method: "POST",
      body: JSON.stringify({ content_md: contentMd, content: contentMd }),
    });
  },

  async createSkill(input: CreateSkillRequest): Promise<SkillItem> {
    const data = await requestJSON<{ skill?: SkillItem } & Partial<SkillItem>>("/api/v1/skills", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.skill ?? data) as SkillItem;
  },

  async listMCPServers(): Promise<MCPServerItem[]> {
    const data = await requestJSON<{ items?: MCPServerItem[] } | MCPServerItem[]>(
      "/api/v1/mcp-servers",
    );
    return unwrapItems(data);
  },

  async createMCPServer(input: CreateMCPServerRequest): Promise<MCPServerItem> {
    const data = await requestJSON<
      { server?: MCPServerItem; mcp_server?: MCPServerItem } & Partial<MCPServerItem>
    >("/api/v1/mcp-servers", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.mcp_server ?? data.server ?? data) as MCPServerItem;
  },

  async listComputeNodes(): Promise<ComputeNodeItem[]> {
    const data = await requestJSON<{ items?: ComputeNodeItem[] } | ComputeNodeItem[]>(
      "/api/v1/compute-nodes",
    );
    return unwrapItems(data);
  },

  deleteComputeNode(slug: string): Promise<void> {
    return requestJSON<void>(`/api/v1/compute-nodes/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  async listWorkflows(slug: string, options?: ApiRequestOptions): Promise<WorkflowItem[]> {
    const data = await requestJSON<{ items?: WorkflowItem[] } | WorkflowItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/workflows`,
      signalInit(options),
    );
    return unwrapItems(data).map((wf) => ({
      ...wf,
      steps: wf.steps ?? [],
      run_as_service_principal: wf.run_as_service_principal ?? true,
    }));
  },

  async createWorkflow(slug: string, input: CreateWorkflowRequest): Promise<WorkflowItem> {
    const data = await requestJSON<{ workflow?: WorkflowItem } & Partial<WorkflowItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/workflows`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const wf = (data.workflow ?? data) as WorkflowItem;
    return {
      ...wf,
      steps: wf.steps ?? [],
      run_as_service_principal: wf.run_as_service_principal ?? true,
    };
  },

  async toggleWorkflow(id: string, enabled: boolean): Promise<WorkflowItem> {
    const data = await requestJSON<{ workflow?: WorkflowItem } & Partial<WorkflowItem>>(
      `/api/v1/workflows/${encodeURIComponent(id)}/toggle`,
      {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      },
    );
    return (data.workflow ?? data) as WorkflowItem;
  },

  async triggerWorkflow(
    id: string,
    triggerEvent: Record<string, unknown> = { source: "manual" },
  ): Promise<WorkflowRunItem> {
    const data = await requestJSON<{ run?: WorkflowRunItem } & Partial<WorkflowRunItem>>(
      `/api/v1/workflows/${encodeURIComponent(id)}/trigger`,
      {
        method: "POST",
        body: JSON.stringify({ trigger_event: triggerEvent }),
      },
    );
    return (data.run ?? data) as WorkflowRunItem;
  },

  async listWorkflowRuns(id: string, options?: ApiRequestOptions): Promise<WorkflowRunItem[]> {
    const data = await requestJSON<{ items?: WorkflowRunItem[] } | WorkflowRunItem[]>(
      `/api/v1/workflows/${encodeURIComponent(id)}/runs`,
      signalInit(options),
    );
    return unwrapItems(data).map((run) => ({
      ...run,
      nodes: run.nodes ?? [],
    }));
  },

  checkHoliday(country: string, date: string): Promise<HolidayCheckResponse> {
    const qs = new URLSearchParams({ country, date });
    return requestJSON<HolidayCheckResponse>(`/api/v1/holidays/check?${qs.toString()}`);
  },

  previewWorkflowSchedule(
    input: WorkflowSchedulePreviewRequest,
  ): Promise<WorkflowSchedulePreviewResponse> {
    return requestJSON<WorkflowSchedulePreviewResponse>("/api/v1/workflows/schedule/preview", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
};
