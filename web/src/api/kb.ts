import {
  requestJSON,
  requestResponse,
  signalInit,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import type {
  BacklinkItem,
  BacklinksResponse,
  BindGitRepositoryRequest,
  CommentItem,
  CreateBacklinkRequest,
  CreateCommentRequest,
  FederatedSearchItem,
  FileContent,
  FileEntry,
  GitIssue,
  GitRepository,
  GitSyncRun,
  GlobalSearchHit,
  GlobalSearchResponse,
  ResolvedFdbResource,
  ResolvedResource,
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

  async uploadPart(
    slug: string,
    uploadId: string,
    partNumber: number,
    chunk: Blob,
    options?: ApiRequestOptions,
  ): Promise<void> {
    await requestResponse(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(uploadId)}/parts/${encodeURIComponent(String(partNumber))}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: chunk,
      },
      options,
    );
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

  // --- Federated Search & Resource Resolution ---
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

  // --- Universal Backlinks & Anchor Comments (mod-collab) ---
  fetchSpaceBacklinksRaw<T = Partial<BacklinksResponse>>(
    slug: string,
    uri: string,
    options?: ApiRequestOptions,
  ): Promise<T> {
    const qs = new URLSearchParams();
    if (uri) qs.set("uri", uri);
    return requestJSON<T>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/backlinks?${qs.toString()}`,
      signalInit(options),
    );
  },

  async listBacklinks(
    slug: string,
    uri: string,
    options?: ApiRequestOptions,
  ): Promise<BacklinksResponse> {
    const data = await this.fetchSpaceBacklinksRaw<
      Partial<BacklinksResponse> & { items?: BacklinkItem[]; links?: BacklinkItem[] }
    >(slug, uri, options);

    if (Array.isArray(data.inbound) || Array.isArray(data.outbound)) {
      return {
        uri: data.uri ?? uri,
        inbound: data.inbound ?? [],
        outbound: data.outbound ?? [],
      };
    }

    const flat = data.items ?? data.links ?? [];
    const inbound: BacklinkItem[] = [];
    const outbound: BacklinkItem[] = [];
    for (const link of flat) {
      if (link.to_uri === uri) inbound.push(link);
      if (link.from_uri === uri) outbound.push(link);
      if (link.to_uri !== uri && link.from_uri !== uri) inbound.push(link);
    }
    return { uri, inbound, outbound };
  },

  async createBacklink(slug: string, input: CreateBacklinkRequest): Promise<BacklinkItem> {
    const data = await requestJSON<
      { link?: BacklinkItem; backlink?: BacklinkItem } & Partial<BacklinkItem>
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/backlinks`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.backlink ?? data.link ?? data) as BacklinkItem;
  },

  async listComments(
    slug: string,
    uri: string,
    options?: ApiRequestOptions,
  ): Promise<CommentItem[]> {
    const qs = new URLSearchParams();
    if (uri) qs.set("uri", uri);
    const data = await requestJSON<{ items?: CommentItem[] } | CommentItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/comments?${qs.toString()}`,
      signalInit(options),
    );
    return unwrapItems(data).map((c) => ({
      ...c,
      mentions: c.mentions ?? [],
    }));
  },

  async createComment(
    slug: string,
    input: CreateCommentRequest & { parent_id?: string },
  ): Promise<CommentItem> {
    const data = await requestJSON<{ comment?: CommentItem } & Partial<CommentItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/comments`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const comment = (data.comment ?? data) as CommentItem;
    return {
      ...comment,
      mentions: comment.mentions ?? [],
    };
  },

  patchComment<T = CommentItem>(
    id: string,
    patch: { body?: string; resolved?: boolean },
  ): Promise<T> {
    return requestJSON<T>(`/api/v1/comments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  async resolveComment(id: string): Promise<CommentItem> {
    const data = await requestJSON<{ comment?: CommentItem } & Partial<CommentItem>>(
      `/api/v1/comments/${encodeURIComponent(id)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const comment = (data.comment ?? data) as CommentItem;
    return {
      ...comment,
      mentions: comment.mentions ?? [],
    };
  },
};
