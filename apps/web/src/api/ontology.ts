import { apiFetch } from './client';
import type {
  ApprovalId,
  ApprovalRiskLevel,
  OrgId,
  SpaceId,
  UserId,
} from './types';

export type OntologyObjectTypeId = string;
export type OntologyLinkTypeId = string;
export type OntologyActionTypeId = string;
export type OntologyObjectId = string;
export type OntologyLinkId = string;
export type OntologyActionRunId = string;

export type OntologyPspMaskKind = 'redact' | 'hash' | 'partial' | 'hide';

export type OntologyActionStatus =
  | 'pending_approval'
  | 'executed'
  | 'rejected'
  | 'failed';

export interface OntologyPspRule {
  allowed_roles: string[];
  mask_kind: OntologyPspMaskKind;
  mask_replacement?: string | null;
}

export interface OntologyPropertySpec {
  key: string;
  name: string;
  prop_type: string;
  required: boolean;
  psp?: OntologyPspRule | null;
}

export interface OntologyOspRule {
  allowed_roles: string[];
  restrict_to_owner_for_roles: string[];
  owner_field?: string | null;
}

export interface OntologyObjectTypeSummary {
  id: OntologyObjectTypeId;
  org_id: OrgId;
  space_id: SpaceId;
  api_name: string;
  display_name: string;
  description: string;
  primary_key_field: string;
  properties: OntologyPropertySpec[];
  osp_policy: OntologyOspRule;
  created_at: string;
  updated_at: string;
}

export interface CreateOntologyObjectTypeRequest {
  space_id: SpaceId;
  api_name: string;
  display_name: string;
  description?: string | null;
  primary_key_field?: string | null;
  properties: OntologyPropertySpec[];
  osp_policy?: OntologyOspRule | null;
}

export interface UpdateOntologyObjectTypeRequest {
  display_name?: string | null;
  description?: string | null;
  properties?: OntologyPropertySpec[] | null;
  osp_policy?: OntologyOspRule | null;
}

export interface OntologyLinkTypeSummary {
  id: OntologyLinkTypeId;
  org_id: OrgId;
  space_id: SpaceId;
  api_name: string;
  display_name: string;
  source_type_id: OntologyObjectTypeId;
  target_type_id: OntologyObjectTypeId;
  cardinality: string;
  created_at: string;
}

export interface CreateOntologyLinkTypeRequest {
  space_id: SpaceId;
  api_name: string;
  display_name: string;
  source_type_id: OntologyObjectTypeId;
  target_type_id: OntologyObjectTypeId;
  cardinality?: string | null;
}

export interface OntologyActionTypeSummary {
  id: OntologyActionTypeId;
  org_id: OrgId;
  space_id: SpaceId;
  api_name: string;
  display_name: string;
  description: string;
  target_type_id: OntologyObjectTypeId;
  requires_approval: boolean;
  risk_level: ApprovalRiskLevel;
  allowed_roles: string[];
  allowed_patch_fields: string[];
  created_at: string;
}

export interface CreateOntologyActionTypeRequest {
  space_id: SpaceId;
  api_name: string;
  display_name: string;
  description?: string | null;
  target_type_id: OntologyObjectTypeId;
  requires_approval?: boolean | null;
  risk_level?: ApprovalRiskLevel | null;
  allowed_roles?: string[] | null;
  allowed_patch_fields?: string[] | null;
}

export interface OntologyObjectSummary {
  id: OntologyObjectId;
  org_id: OrgId;
  space_id: SpaceId;
  object_type_id: OntologyObjectTypeId;
  object_type_api_name: string;
  external_key: string;
  title: string;
  owner_user_id: UserId | null;
  properties: Record<string, unknown>;
  masked_fields: string[];
  hidden_fields: string[];
  created_at: string;
  updated_at: string;
}

export interface CreateOntologyObjectRequest {
  space_id: SpaceId;
  object_type_id: OntologyObjectTypeId;
  external_key?: string | null;
  title: string;
  owner_user_id?: UserId | null;
  properties: Record<string, unknown>;
}

export interface UpdateOntologyObjectRequest {
  title?: string | null;
  owner_user_id?: UserId | null;
  properties?: Record<string, unknown> | null;
}

export interface QueryOntologyObjectsRequest {
  space_id: SpaceId;
  object_type_id?: OntologyObjectTypeId | null;
  object_type_api_name?: string | null;
  q?: string | null;
  limit?: number | null;
}

export interface QueryOntologyObjectsResponse {
  objects: OntologyObjectSummary[];
  total: number;
  policy_applied: boolean;
}

export interface OntologyLinkSummary {
  id: OntologyLinkId;
  org_id: OrgId;
  space_id: SpaceId;
  link_type_id: OntologyLinkTypeId;
  source_object_id: OntologyObjectId;
  target_object_id: OntologyObjectId;
  metadata_json: unknown;
  created_at: string;
}

export interface CreateOntologyLinkRequest {
  space_id: SpaceId;
  link_type_id: OntologyLinkTypeId;
  source_object_id: OntologyObjectId;
  target_object_id: OntologyObjectId;
  metadata_json?: unknown;
}

export interface ExecuteOntologyActionRequest {
  target_object_id: OntologyObjectId;
  params_json: unknown;
  note?: string | null;
}

export interface OntologyActionRunSummary {
  id: OntologyActionRunId;
  org_id: OrgId;
  space_id: SpaceId;
  action_type_id: OntologyActionTypeId;
  target_object_id: OntologyObjectId;
  status: OntologyActionStatus;
  params_json: unknown;
  result_json: unknown;
  approval_id: ApprovalId | null;
  requested_by: UserId;
  error_message: string | null;
  created_at: string;
  executed_at: string | null;
}

function buildQuery(
  params: Record<string, string | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value.trim().length > 0) {
      search.set(key, value);
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listOntologyObjectTypes(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<OntologyObjectTypeSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<OntologyObjectTypeSummary[]>(
    `/api/v1/ontology/object-types${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function createOntologyObjectType(
  req: CreateOntologyObjectTypeRequest,
  signal?: AbortSignal,
): Promise<OntologyObjectTypeSummary> {
  return apiFetch<OntologyObjectTypeSummary>('/api/v1/ontology/object-types', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function queryOntologyObjects(
  req: QueryOntologyObjectsRequest,
  signal?: AbortSignal,
): Promise<QueryOntologyObjectsResponse> {
  return apiFetch<QueryOntologyObjectsResponse>(
    '/api/v1/ontology/objects/query',
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function createOntologyObject(
  req: CreateOntologyObjectRequest,
  signal?: AbortSignal,
): Promise<OntologyObjectSummary> {
  return apiFetch<OntologyObjectSummary>('/api/v1/ontology/objects', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function listOntologyActionTypes(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<OntologyActionTypeSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<OntologyActionTypeSummary[]>(
    `/api/v1/ontology/action-types${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function executeOntologyAction(
  actionTypeId: OntologyActionTypeId,
  req: ExecuteOntologyActionRequest,
  signal?: AbortSignal,
): Promise<OntologyActionRunSummary> {
  return apiFetch<OntologyActionRunSummary>(
    `/api/v1/ontology/action-types/${encodeURIComponent(actionTypeId)}/execute`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function listOntologyActionRuns(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<OntologyActionRunSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<OntologyActionRunSummary[]>(
    `/api/v1/ontology/action-runs${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}
