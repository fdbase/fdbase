import { requestJSON, signalInit, unwrapItems, type ApiRequestOptions } from "../lib/http.ts";
import type {
  BacklinkItem,
  BacklinksResponse,
  CommentItem,
  ContextPackResponse,
  CreateBacklinkRequest,
  CreateCommentRequest,
  CreateProjectLinkRequest,
  CreateProjectRequest,
  ProjectItem,
  ProjectLink,
  ProjectMember,
  ProjectMemory,
  ProposeProjectMemoryRequest,
  UpdateProjectLinkRequest,
  UpdateProjectRequest,
} from "../types.ts";

export const projectsApi = {
  async listProjects(
    slug: string,
    options?: ApiRequestOptions & {
      status?: string;
      visibility?: string;
      q?: string;
    },
  ): Promise<ProjectItem[]> {
    const qs = new URLSearchParams();
    if (options?.status?.trim()) qs.set("status", options.status.trim());
    if (options?.visibility?.trim()) qs.set("visibility", options.visibility.trim());
    if (options?.q?.trim()) qs.set("q", options.q.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ProjectItem[] } | ProjectItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/projects${suffix}`,
      signalInit(options),
    );
    return unwrapItems(data).map((p) => ({
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    }));
  },

  async createProject(slug: string, input: CreateProjectRequest): Promise<ProjectItem> {
    const data = await requestJSON<{ project?: ProjectItem } & Partial<ProjectItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/projects`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const p = (data.project ?? data) as ProjectItem;
    return {
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    };
  },

  async getProject(id: string, options?: ApiRequestOptions): Promise<ProjectItem> {
    const data = await requestJSON<{ project?: ProjectItem } & Partial<ProjectItem>>(
      `/api/v1/projects/${encodeURIComponent(id)}`,
      signalInit(options),
    );
    const p = (data.project ?? data) as ProjectItem;
    return {
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    };
  },

  async updateProject(id: string, input: UpdateProjectRequest): Promise<ProjectItem> {
    const data = await requestJSON<{ project?: ProjectItem } & Partial<ProjectItem>>(
      `/api/v1/projects/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    const p = (data.project ?? data) as ProjectItem;
    return {
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    };
  },

  deleteProject(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listProjectMembers(
    projectId: string,
    options?: ApiRequestOptions,
  ): Promise<ProjectMember[]> {
    const data = await requestJSON<{ items?: ProjectMember[] } | ProjectMember[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  upsertProjectMember(
    projectId: string,
    input: { user_id: string; role: "owner" | "editor" | "viewer" | string },
  ): Promise<ProjectMember> {
    return requestJSON<ProjectMember>(`/api/v1/projects/${encodeURIComponent(projectId)}/members`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  removeProjectMember(projectId: string, userId: string): Promise<void> {
    return requestJSON<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  },

  async listProjectLinks(projectId: string, options?: ApiRequestOptions): Promise<ProjectLink[]> {
    const data = await requestJSON<{ items?: ProjectLink[] } | ProjectLink[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async addProjectLink(projectId: string, input: CreateProjectLinkRequest): Promise<ProjectLink> {
    const data = await requestJSON<{ link?: ProjectLink } & Partial<ProjectLink>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.link ?? data) as ProjectLink;
  },

  async updateProjectLink(
    projectId: string,
    linkId: string,
    patch: UpdateProjectLinkRequest,
  ): Promise<ProjectLink> {
    const data = await requestJSON<{ link?: ProjectLink } & Partial<ProjectLink>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links/${encodeURIComponent(linkId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    return (data.link ?? data) as ProjectLink;
  },

  deleteProjectLink(projectId: string, linkId: string): Promise<void> {
    return requestJSON<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links/${encodeURIComponent(linkId)}`,
      { method: "DELETE" },
    );
  },

  async packProjectContext(
    projectId: string,
    input: { query: string; budget_tokens?: number; l1_invariants?: string[] },
  ): Promise<ContextPackResponse> {
    const data = await requestJSON<Partial<ContextPackResponse>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/context/pack`,
      {
        method: "POST",
        body: JSON.stringify({
          query: input.query,
          budget_tokens: input.budget_tokens ?? 32000,
          ...(input.l1_invariants ? { l1_invariants: input.l1_invariants } : {}),
        }),
      },
    );
    return {
      manifest: {
        project_id: data.manifest?.project_id ?? projectId,
        space_id: data.manifest?.space_id,
        space_slug: data.manifest?.space_slug,
        memory_version: data.manifest?.memory_version ?? 0,
        query_hash: data.manifest?.query_hash ?? "",
        pack_hash: data.manifest?.pack_hash ?? "",
        budget_tokens: data.manifest?.budget_tokens ?? input.budget_tokens ?? 32000,
        used_tokens: data.manifest?.used_tokens ?? 0,
        l1_tokens: data.manifest?.l1_tokens ?? 0,
        source_revisions: data.manifest?.source_revisions ?? {},
        generated_at: data.manifest?.generated_at,
      },
      l1_invariants: data.l1_invariants ?? [],
      total_tokens: data.total_tokens ?? data.manifest?.used_tokens ?? 0,
      sections: (data.sections ?? []).map((s) => ({
        ...s,
        name: s.name || s.key || "",
        used_tokens: s.used_tokens ?? s.tokens ?? 0,
        budget_tokens: s.budget_tokens ?? s.allocated_tokens ?? 0,
        items: s.items ?? [],
      })),
    };
  },

  async listProjectMemories(
    projectId: string,
    options?: ApiRequestOptions & {
      status?: string;
      kind?: string;
      staleOnly?: boolean;
      q?: string;
    },
  ): Promise<ProjectMemory[]> {
    const qs = new URLSearchParams();
    if (options?.status?.trim()) qs.set("status", options.status.trim());
    if (options?.kind?.trim()) qs.set("kind", options.kind.trim());
    if (options?.staleOnly) qs.set("stale_only", "true");
    if (options?.q?.trim()) qs.set("q", options.q.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ProjectMemory[] } | ProjectMemory[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories${suffix}`,
      signalInit(options),
    );
    return unwrapItems(data).map((m) => ({
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    }));
  },

  async proposeProjectMemory(
    projectId: string,
    input: ProposeProjectMemoryRequest,
  ): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  async approveProjectMemory(projectId: string, memoryId: string): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}/approve`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  async rejectProjectMemory(projectId: string, memoryId: string): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}/reject`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  async archiveProjectMemory(projectId: string, memoryId: string): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}/archive`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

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
