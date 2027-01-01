import { apiFetch } from './client';
import type { DocumentDetail, DocumentId, SpaceId } from './types';
import type {
  CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, PageVersionDetail, PageVersionListResponse,
  PermanentDeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest, UpdateWorkspaceNodeRequest,
  WorkspaceCreateOptionsResponse, WorkspaceNode, WorkspaceNodeId, WorkspaceNodeListResponse,
} from './workspaceTypes';

const enc = encodeURIComponent;
export const getWorkspaceCreateOptions = (spaceId: SpaceId, signal?: AbortSignal) =>
  apiFetch<WorkspaceCreateOptionsResponse>(`/api/v1/spaces/${enc(spaceId)}/workspace/create-options`, { method: 'GET', signal });
export const listWorkspaceNodes = (spaceId: SpaceId, signal?: AbortSignal) =>
  apiFetch<WorkspaceNodeListResponse>(`/api/v1/spaces/${enc(spaceId)}/workspace/nodes`, { method: 'GET', signal });
export const createWorkspaceNode = (spaceId: SpaceId, req: CreateWorkspaceNodeRequest, signal?: AbortSignal) =>
  apiFetch<WorkspaceNode>(`/api/v1/spaces/${enc(spaceId)}/workspace/nodes`, { method: 'POST', body: JSON.stringify(req), signal });
export const updateWorkspaceNode = (id: WorkspaceNodeId, req: UpdateWorkspaceNodeRequest, signal?: AbortSignal) =>
  apiFetch<WorkspaceNode>(`/api/v1/workspace/nodes/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(req), signal });
export const deleteWorkspaceNode = (id: WorkspaceNodeId, signal?: AbortSignal) =>
  apiFetch<DeleteWorkspaceNodeResponse>(`/api/v1/workspace/nodes/${enc(id)}`, { method: 'DELETE', signal });
export const reorderWorkspaceNodes = (spaceId: SpaceId, req: ReorderWorkspaceNodesRequest, signal?: AbortSignal) =>
  apiFetch<WorkspaceNodeListResponse>(`/api/v1/spaces/${enc(spaceId)}/workspace/nodes/reorder`, { method: 'POST', body: JSON.stringify(req), signal });
export const duplicateWorkspaceNode = (id: WorkspaceNodeId, signal?: AbortSignal) =>
  apiFetch<WorkspaceNode>(`/api/v1/workspace/nodes/${enc(id)}/duplicate`, { method: 'POST', signal });
export const listTrashWorkspaceNodes = (spaceId: SpaceId, signal?: AbortSignal) =>
  apiFetch<WorkspaceNodeListResponse>(`/api/v1/spaces/${enc(spaceId)}/workspace/nodes/trash`, { method: 'GET', signal });
export const restoreWorkspaceNode = (spaceId: SpaceId, nodeId: WorkspaceNodeId, signal?: AbortSignal) =>
  apiFetch<WorkspaceNode>(`/api/v1/spaces/${enc(spaceId)}/workspace/nodes/${enc(nodeId)}/restore`, { method: 'POST', signal });
export const permanentDeleteWorkspaceNode = (spaceId: SpaceId, nodeId: WorkspaceNodeId, signal?: AbortSignal) =>
  apiFetch<PermanentDeleteWorkspaceNodeResponse>(`/api/v1/spaces/${enc(spaceId)}/workspace/nodes/${enc(nodeId)}/permanent`, { method: 'DELETE', signal });
export const listPageVersions = (spaceId: SpaceId, pageId: DocumentId, limit?: number, signal?: AbortSignal) =>
  apiFetch<PageVersionListResponse>(`/api/v1/spaces/${enc(spaceId)}/kb/pages/${enc(pageId)}/versions${limit !== undefined ? `?limit=${enc(String(limit))}` : ''}`, { method: 'GET', signal });
export const getPageVersion = (spaceId: SpaceId, pageId: DocumentId, versionId: string, signal?: AbortSignal) =>
  apiFetch<PageVersionDetail>(`/api/v1/spaces/${enc(spaceId)}/kb/pages/${enc(pageId)}/versions/${enc(versionId)}`, { method: 'GET', signal });
export const restorePageVersion = (spaceId: SpaceId, pageId: DocumentId, versionId: string, signal?: AbortSignal) =>
  apiFetch<DocumentDetail>(`/api/v1/spaces/${enc(spaceId)}/kb/pages/${enc(pageId)}/versions/${enc(versionId)}/restore`, { method: 'POST', signal });
