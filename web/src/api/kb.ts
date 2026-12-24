import {
  ApiError,
  extractErrorMessage,
  requestJSON,
  signalInit,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import type {
  AssetConflictItem,
  AssetStoreItem,
  AssetStoreTestResponse,
  AssetSyncRun,
  BindGitRepositoryRequest,
  CreateAssetStoreRequest,
  FederatedSearchItem,
  FileContent,
  FileEntry,
  GitIssue,
  GitRepository,
  GitSyncRun,
  ResolvedFdbResource,
  SearchHit,
  SheetPreviewResponse,
  SpaceSummary,
  UpdateSpaceRequest,
  UploadCompleteResponse,
  UploadInitRequest,
  UploadInitResponse,
} from "../types.ts";

export const kbApi = {
  getSpace(slug: string, options?: ApiRequestOptions): Promise<SpaceSummary> {
    return requestJSON<SpaceSummary>(
      `/api/v1/spaces/${encodeURIComponent(slug)}`,
      signalInit(options),
    );
  },

  updateSpace(slug: string, patch: UpdateSpaceRequest): Promise<SpaceSummary> {
    return requestJSON<SpaceSummary>(`/api/v1/spaces/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteSpace(slug: string): Promise<void> {
    return requestJSON<void>(`/api/v1/spaces/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  deleteSpaceGrant(
    slug: string,
    subjectId: string,
    subjectType: "user" | "department" | "org" = "user",
  ): Promise<void> {
    const qs = new URLSearchParams({
      subject_type: subjectType,
      subject_id: subjectId,
    });
    return requestJSON<void>(`/api/v1/spaces/${encodeURIComponent(slug)}/grants?${qs.toString()}`, {
      method: "DELETE",
    });
  },

  listSpaceFiles(
    slug: string,
    path = "",
    options?: ApiRequestOptions,
  ): Promise<{ space: string; path: string; items: FileEntry[] }> {
    const q = path ? `?path=${encodeURIComponent(path)}` : "";
    return requestJSON<{ space: string; path: string; items: FileEntry[] }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files${q}`,
      signalInit(options),
    );
  },

  createFolder(slug: string, path: string): Promise<{ path: string }> {
    return requestJSON<{ path: string }>(`/api/v1/spaces/${encodeURIComponent(slug)}/folders`, {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },

  readFile(slug: string, path: string, options?: ApiRequestOptions): Promise<FileContent> {
    return requestJSON<FileContent>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(path)}`,
      signalInit(options),
    );
  },

  writeFile(
    slug: string,
    path: string,
    content: string,
    options?: { expectedSha256?: string },
  ): Promise<FileEntry> {
    const expectedSha256 = options?.expectedSha256?.trim();
    const payload: { path: string; content: string; expected_sha256?: string } = { path, content };
    const headers: Record<string, string> = {};
    if (expectedSha256) {
      payload.expected_sha256 = expectedSha256;
      headers["If-Match"] = expectedSha256;
    }
    return requestJSON<FileEntry>(`/api/v1/spaces/${encodeURIComponent(slug)}/file`, {
      method: "PUT",
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: JSON.stringify(payload),
    });
  },

  async searchFederated(
    query: string,
    opts?: { space?: string; types?: string; limit?: number; signal?: AbortSignal },
  ): Promise<FederatedSearchItem[]> {
    const sp = new URLSearchParams();
    sp.set("q", query);
    if (opts?.space && opts.space !== "all") sp.set("space", opts.space);
    if (opts?.types && opts.types !== "all") sp.set("types", opts.types);
    sp.set("limit", String(opts?.limit ?? 10));
    const res = await requestJSON<{ items?: FederatedSearchItem[] }>(
      `/api/v1/search?${sp.toString()}`,
      signalInit(opts),
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  resolveResource(uri: string, options?: ApiRequestOptions): Promise<ResolvedFdbResource> {
    const sp = new URLSearchParams({ uri });
    return requestJSON<ResolvedFdbResource>(
      `/api/v1/resources/resolve?${sp.toString()}`,
      signalInit(options),
    );
  },

  deleteEntry(slug: string, path: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    );
  },

  initUpload(slug: string, input: UploadInitRequest): Promise<UploadInitResponse> {
    return requestJSON<UploadInitResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/init`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  async uploadPart(slug: string, uploadId: string, partNumber: number, chunk: Blob): Promise<void> {
    const res = await fetch(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(uploadId)}/parts/${encodeURIComponent(String(partNumber))}`,
      {
        method: "PUT",
        credentials: "include",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: chunk,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
  },

  completeUpload(slug: string, uploadId: string): Promise<UploadCompleteResponse> {
    return requestJSON<UploadCompleteResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(uploadId)}/complete`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  getDownloadUrl(slug: string, path: string): string {
    return `/api/v1/spaces/${encodeURIComponent(slug)}/download?path=${encodeURIComponent(path)}`;
  },

  async previewSheet(
    slug: string,
    path: string,
    params?: { sheet?: string; offset?: number; limit?: number; signal?: AbortSignal },
  ): Promise<SheetPreviewResponse> {
    const qs = new URLSearchParams({ path });
    if (params?.sheet) qs.set("sheet", params.sheet);
    qs.set("offset", String(params?.offset ?? 0));
    qs.set("limit", String(params?.limit ?? 50));
    const data = await requestJSON<SheetPreviewResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/preview/sheet?${qs.toString()}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return {
      sheets: data.sheets ?? [],
      active_sheet: data.active_sheet ?? "",
      headers: data.headers ?? [],
      rows: data.rows ?? [],
      total_rows: data.total_rows ?? 0,
      offset: data.offset,
      limit: data.limit,
    };
  },

  async searchSpaceKB(
    slug: string,
    query: string,
    topK = 8,
    options?: ApiRequestOptions,
  ): Promise<SearchHit[]> {
    const data = await requestJSON<{ items?: SearchHit[] } | SearchHit[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/search`,
      {
        method: "POST",
        body: JSON.stringify({ query, top_k: topK }),
        ...signalInit(options),
      },
    );
    return unwrapItems(data);
  },

  async listGitRepositories(slug: string): Promise<GitRepository[]> {
    const data = await requestJSON<{ items?: GitRepository[] } | GitRepository[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/git/repositories`,
    );
    return unwrapItems(data).map((repo) => ({
      ...repo,
      tracked_refs: repo.tracked_refs ?? [],
      default_ref: repo.default_ref || repo.tracked_refs?.[0],
      last_commit_sha: repo.last_commit_sha || repo.last_synced_commit,
    }));
  },

  async bindGitRepository(slug: string, input: BindGitRepositoryRequest): Promise<GitRepository> {
    const data = await requestJSON<{ repository?: GitRepository } & Partial<GitRepository>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/git/repositories`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const repo = (data.repository ?? data) as GitRepository;
    return {
      ...repo,
      tracked_refs: repo.tracked_refs ?? [],
      default_ref: repo.default_ref || repo.tracked_refs?.[0],
      last_commit_sha: repo.last_commit_sha || repo.last_synced_commit,
    };
  },

  async syncGitRepository(id: string): Promise<GitSyncRun> {
    const data = await requestJSON<{ run?: GitSyncRun } & Partial<GitSyncRun>>(
      `/api/v1/git/repositories/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const run = (data.run ?? data) as GitSyncRun;
    return {
      ...run,
      files_indexed: run.files_indexed ?? run.stats?.files_indexed ?? 0,
      chunks_written: run.chunks_written ?? run.stats?.chunks_written ?? 0,
      files_skipped: run.files_skipped ?? run.stats?.files_skipped ?? 0,
    };
  },

  deleteGitRepository(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/git/repositories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listGitRepositoryIssues(id: string): Promise<GitIssue[]> {
    const data = await requestJSON<{ items?: GitIssue[] } | GitIssue[]>(
      `/api/v1/git/repositories/${encodeURIComponent(id)}/issues`,
    );
    return unwrapItems(data).map((issue) => ({
      ...issue,
      body: issue.body ?? issue.body_md,
      html_url: issue.html_url ?? issue.url,
      labels: issue.labels ?? [],
      assignees: issue.assignees ?? [],
    }));
  },

  async listAssetStores(slug: string): Promise<AssetStoreItem[]> {
    const data = await requestJSON<{ items?: AssetStoreItem[] } | AssetStoreItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores`,
    );
    return unwrapItems(data);
  },

  async createAssetStore(slug: string, input: CreateAssetStoreRequest): Promise<AssetStoreItem> {
    const data = await requestJSON<
      { store?: AssetStoreItem; asset_store?: AssetStoreItem } & Partial<AssetStoreItem>
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.asset_store ?? data.store ?? data) as AssetStoreItem;
  },

  async testAssetStoreConnection(slug: string, id: string): Promise<AssetStoreTestResponse> {
    const raw = await requestJSON<
      Partial<AssetStoreTestResponse> & { result?: Partial<AssetStoreTestResponse> }
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const payload = raw.result ?? raw;
    const ok = Boolean(payload.ok ?? payload.connected ?? false);
    return {
      ...payload,
      ok,
      connected: payload.connected ?? ok,
      latency_ms: typeof payload.latency_ms === "number" ? payload.latency_ms : undefined,
      message: payload.message,
      error: payload.error,
    };
  },

  async syncAssetStore(id: string): Promise<AssetSyncRun> {
    const data = await requestJSON<{ run?: AssetSyncRun } & Partial<AssetSyncRun>>(
      `/api/v1/asset-stores/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const run = (data.run ?? data) as AssetSyncRun;
    return {
      ...run,
      files_synced: run.files_synced ?? run.stats?.files_synced ?? 0,
      conflicts_created: run.conflicts_created ?? run.stats?.conflicts_created ?? 0,
    };
  },

  async listAssetConflicts(slug: string): Promise<AssetConflictItem[]> {
    const data = await requestJSON<{ items?: AssetConflictItem[] } | AssetConflictItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/asset-conflicts`,
    );
    return unwrapItems(data);
  },
};
