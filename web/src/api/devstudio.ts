import {
  ApiError,
  extractErrorMessage,
  requestJSON,
  signalInit,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import type {
  BuildL2AppRequest,
  ComputeNodeItem,
  CreateDevAppRequest,
  CreateERPConnectorRequest,
  CreateMCPServerRequest,
  CreateSkillRequest,
  CreateWorkflowRequest,
  DeployL3AppRequest,
  DeployLogEntry,
  DevAppItem,
  ERPConnectorItem,
  ERPQueryResponse,
  ExtensionCatalogItem,
  ExtensionsCatalogResponse,
  ExtensionSummary,
  HolidayCheckResponse,
  L2BuildResult,
  L3DeployResult,
  MCPServerItem,
  PublishDevAppRequest,
  RollbackDevAppRequest,
  SkillItem,
  SkillScanResponse,
  SqpkgImportResponse,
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

  async listERPConnectors(): Promise<ERPConnectorItem[]> {
    const data = await requestJSON<{ items?: ERPConnectorItem[] } | ERPConnectorItem[]>(
      "/api/v1/erp-connectors",
    );
    return unwrapItems(data).map((c) => ({
      ...c,
      allowed_tables: c.allowed_tables ?? [],
    }));
  },

  async createERPConnector(input: CreateERPConnectorRequest): Promise<ERPConnectorItem> {
    const data = await requestJSON<{ connector?: ERPConnectorItem } & Partial<ERPConnectorItem>>(
      "/api/v1/erp-connectors",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const connector = (data.connector ?? data) as ERPConnectorItem;
    return {
      ...connector,
      allowed_tables: connector.allowed_tables ?? [],
    };
  },

  async queryERPConnector(id: string, sql: string): Promise<ERPQueryResponse> {
    const raw = await requestJSON<
      Partial<ERPQueryResponse> & {
        rows?: Array<Array<unknown> | Record<string, unknown>>;
      }
    >(`/api/v1/erp-connectors/${encodeURIComponent(id)}/query`, {
      method: "POST",
      body: JSON.stringify({ sql }),
    });
    const rawRows = raw.rows ?? [];
    let columns = raw.columns ?? [];
    const normalizedRows: Array<Array<unknown>> = rawRows.map((row) => {
      if (Array.isArray(row)) return row;
      if (row && typeof row === "object") {
        if (columns.length === 0) columns = Object.keys(row);
        return columns.map((col) => (row as Record<string, unknown>)[col]);
      }
      return [row];
    });
    return {
      columns,
      rows: normalizedRows,
      row_count: raw.row_count ?? normalizedRows.length,
      duration_ms: raw.duration_ms,
      truncated: raw.truncated,
    };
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

  async exportSqpkg(slug: string): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch(`/api/v1/spaces/${encodeURIComponent(slug)}/sqpkg/export`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const filename = match?.[1] || `${slug}.sqpkg.zip`;
    const blob = await res.blob();
    return { blob, filename };
  },

  async importSqpkg(slug: string, file: File): Promise<SqpkgImportResponse> {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch(`/api/v1/spaces/${encodeURIComponent(slug)}/sqpkg/import`, {
      method: "POST",
      credentials: "include",
      body: form,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const text = await res.text();
    if (!text.trim()) return { imported: true, safe: true };
    return JSON.parse(text) as SqpkgImportResponse;
  },

  async buildL2App(appId: string, payload: BuildL2AppRequest): Promise<L2BuildResult> {
    const raw = await requestJSON<{ result?: Partial<L2BuildResult> } & Partial<L2BuildResult>>(
      `/api/v1/apps/${encodeURIComponent(appId)}/build-l2`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const data = raw?.result ?? raw ?? {};
    const slug = data.slug ?? "";
    return {
      app_id: data.app_id ?? appId,
      slug,
      version: data.version ?? payload.version ?? "v0.1.0",
      status: data.status,
      entry_url: data.entry_url || (slug ? `/apps/${encodeURIComponent(slug)}/` : ""),
      sha256: data.sha256 ?? "",
      size_bytes: typeof data.size_bytes === "number" ? data.size_bytes : 0,
      builder: data.builder || "builtin",
      files: Array.isArray(data.files) ? data.files : [],
      built_at: data.built_at,
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      error: data.error,
    };
  },

  async deployL3App(appId: string, payload: DeployL3AppRequest): Promise<L3DeployResult> {
    type RawL3 = Partial<L3DeployResult> & {
      stage?: string;
      health_passed?: boolean;
      rolled_back?: boolean;
      previous_slot?: string;
    };
    const raw = await requestJSON<{ result?: RawL3 } & RawL3>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deploy-l3`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const data = raw?.result ?? raw ?? {};
    const status = data.status || data.stage || "active";
    const healthy =
      typeof data.healthy === "boolean"
        ? data.healthy
        : typeof data.health_passed === "boolean"
          ? data.health_passed
          : status === "active";
    return {
      app_id: data.app_id ?? appId,
      slug: data.slug,
      version: data.version ?? payload.version,
      active_version: data.active_version,
      previous_active_version: data.previous_active_version ?? null,
      slot: data.slot,
      status,
      healthy,
      health_status: data.health_status || data.stage,
      health_message: data.health_message,
      healthcheck_path: data.healthcheck_path ?? payload.healthcheck_path,
      image: data.image ?? payload.image,
      deployed_at: data.deployed_at,
      error: data.error,
    };
  },

  async getAppLogs(appId: string, options?: ApiRequestOptions): Promise<DeployLogEntry[]> {
    const data = await requestJSON<
      { items?: DeployLogEntry[]; logs?: DeployLogEntry[] } | DeployLogEntry[] | null
    >(`/api/v1/apps/${encodeURIComponent(appId)}/logs`, signalInit(options));
    if (!data) return [];
    const list = Array.isArray(data) ? data : (data.items ?? data.logs ?? []);
    if (!Array.isArray(list)) return [];
    return list.map((entry, idx) => ({
      seq: typeof entry.seq === "number" ? entry.seq : idx + 1,
      app_id: entry.app_id || appId,
      level: entry.level || "info",
      stage: entry.stage,
      message: entry.message ?? "",
      timestamp: entry.timestamp ?? "",
    }));
  },

  getAppLogsStreamUrl(appId: string): string {
    return `/api/v1/apps/${encodeURIComponent(appId)}/logs?stream=1`;
  },

  getAppSandboxUrl(slug: string): string {
    return `/apps/${encodeURIComponent(slug)}/`;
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
