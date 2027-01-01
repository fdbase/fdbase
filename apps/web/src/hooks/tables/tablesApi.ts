import { apiFetch, apiFetchRaw } from '../../api/client';
import type {
  AiFillRecordResponse,
  BatchAiFillRequest,
  BatchAiFillResponse,
  BulkImportRecordsRequest,
  BulkImportRecordsResponse,
  CreateFieldRequest,
  CreateRecordRequest,
  CreateTableRequest,
  FieldId,
  PublicFormSubmitRequest,
  PublicFormSubmitResponse,
  PublicFormViewResponse,
  QueryRecordsParams,
  QueryRecordsResponse,
  RecordId,
  SpaceId,
  TableAggregateRequest,
  TableAggregateResponse,
  TableDetail,
  TableFieldView,
  TableId,
  TableRecordView,
  TableSummary,
  TriggerTableButtonRequest,
  TriggerTableButtonResponse,
  UpdateFieldRequest,
  UpdateRecordRequest,
  UpdateTableRequest,
  UpdateTableViewsRequest,
  UpdateTableViewsResponse,
} from '../../api/types';

function buildTablesQuery(
  params: Record<string, string | number | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listTables(spaceId?: SpaceId, signal?: AbortSignal): Promise<TableSummary[]> {
  return apiFetch<TableSummary[]>(`/api/v1/tables${buildTablesQuery({ space_id: spaceId })}`, {
    method: 'GET',
    signal,
  });
}

export function createTable(req: CreateTableRequest, signal?: AbortSignal): Promise<TableDetail> {
  return apiFetch<TableDetail>('/api/v1/tables', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function getTable(id: TableId, signal?: AbortSignal): Promise<TableDetail> {
  return apiFetch<TableDetail>(`/api/v1/tables/${encodeURIComponent(id)}`, {
    method: 'GET',
    signal,
  });
}

export function updateTable(id: TableId, req: UpdateTableRequest, signal?: AbortSignal): Promise<TableSummary> {
  return apiFetch<TableSummary>(`/api/v1/tables/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateTableViews(
  tableId: TableId,
  req: UpdateTableViewsRequest,
  signal?: AbortSignal,
): Promise<UpdateTableViewsResponse> {
  return apiFetch<UpdateTableViewsResponse>(`/api/v1/tables/${encodeURIComponent(tableId)}/views`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function aggregateTable(
  tableId: TableId,
  req: TableAggregateRequest,
  signal?: AbortSignal,
): Promise<TableAggregateResponse> {
  return apiFetch<TableAggregateResponse>(`/api/v1/tables/${encodeURIComponent(tableId)}/aggregate`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteTable(id: TableId, signal?: AbortSignal): Promise<void> {
  return apiFetch<void>(`/api/v1/tables/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

export function createTableField(
  tableId: TableId,
  req: CreateFieldRequest,
  signal?: AbortSignal,
): Promise<TableFieldView> {
  return apiFetch<TableFieldView>(`/api/v1/tables/${encodeURIComponent(tableId)}/fields`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateTableField(
  tableId: TableId,
  fieldId: FieldId,
  req: UpdateFieldRequest,
  signal?: AbortSignal,
): Promise<TableFieldView> {
  return apiFetch<TableFieldView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
    { method: 'PATCH', body: JSON.stringify(req), signal },
  );
}

export function deleteTableField(tableId: TableId, fieldId: FieldId, signal?: AbortSignal): Promise<void> {
  return apiFetch<void>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
    { method: 'DELETE', signal },
  );
}

export function queryTableRecords(
  tableId: TableId,
  params?: QueryRecordsParams,
  signal?: AbortSignal,
): Promise<QueryRecordsResponse> {
  const filterGroupParam =
    params?.filter_group == null
      ? undefined
      : typeof params.filter_group === 'string'
        ? params.filter_group
        : JSON.stringify(params.filter_group);
  const sortsParam =
    params?.sorts == null
      ? undefined
      : typeof params.sorts === 'string'
        ? params.sorts
        : params.sorts.length > 0
          ? JSON.stringify(params.sorts)
          : undefined;

  const qs = buildTablesQuery({
    q: params?.q,
    filter_field: params?.filter_field,
    filter_value: params?.filter_value,
    filter_group: filterGroupParam,
    sorts: sortsParam,
    view_id: params?.view_id,
    sort_field: params?.sort_field,
    sort_dir: params?.sort_dir,
    limit: params?.limit,
    offset: params?.offset,
  });
  return apiFetch<QueryRecordsResponse>(`/api/v1/tables/${encodeURIComponent(tableId)}/records${qs}`, {
    method: 'GET',
    signal,
  });
}

export function getTableRecord(
  tableId: TableId,
  recordId: RecordId,
  signal?: AbortSignal,
): Promise<TableRecordView> {
  return apiFetch<TableRecordView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    { method: 'GET', signal },
  );
}

export function createTableRecord(
  tableId: TableId,
  req: CreateRecordRequest,
  signal?: AbortSignal,
): Promise<TableRecordView> {
  return apiFetch<TableRecordView>(`/api/v1/tables/${encodeURIComponent(tableId)}/records`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateTableRecord(
  tableId: TableId,
  recordId: RecordId,
  req: UpdateRecordRequest,
  signal?: AbortSignal,
): Promise<TableRecordView> {
  return apiFetch<TableRecordView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    { method: 'PATCH', body: JSON.stringify(req), signal },
  );
}

export function deleteTableRecord(tableId: TableId, recordId: RecordId, signal?: AbortSignal): Promise<void> {
  return apiFetch<void>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    { method: 'DELETE', signal },
  );
}

export function importTableRecords(
  tableId: TableId,
  req: BulkImportRecordsRequest,
  signal?: AbortSignal,
): Promise<BulkImportRecordsResponse> {
  return apiFetch<BulkImportRecordsResponse>(`/api/v1/tables/${encodeURIComponent(tableId)}/records/import`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function triggerTableButton(
  tableId: TableId,
  recordId: RecordId,
  fieldKey: string,
  req: TriggerTableButtonRequest = {},
  signal?: AbortSignal,
): Promise<TriggerTableButtonResponse> {
  return apiFetch<TriggerTableButtonResponse>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/button/${encodeURIComponent(fieldKey)}`,
    { method: 'POST', body: JSON.stringify(req), signal },
  );
}

export function aiFillRecord(
  tableId: TableId,
  recordId: RecordId,
  fieldKey: string,
  signal?: AbortSignal,
): Promise<AiFillRecordResponse> {
  return apiFetch<AiFillRecordResponse>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/ai-fill/${encodeURIComponent(fieldKey)}`,
    { method: 'POST', signal },
  );
}

export function batchAiFillRecords(
  tableId: TableId,
  fieldKey: string,
  req: BatchAiFillRequest,
  signal?: AbortSignal,
): Promise<BatchAiFillResponse> {
  return apiFetch<BatchAiFillResponse>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/ai-fill/${encodeURIComponent(fieldKey)}`,
    { method: 'POST', body: JSON.stringify(req), signal },
  );
}

export function getPublicForm(
  token: string,
  opts?: { passcode?: string | null; view_id?: string | null },
  signal?: AbortSignal,
): Promise<PublicFormViewResponse> {
  const qs = buildTablesQuery({ passcode: opts?.passcode, view_id: opts?.view_id });
  return apiFetch<PublicFormViewResponse>(`/api/v1/shares/${encodeURIComponent(token)}/form${qs}`, {
    method: 'GET',
    skipAuth: true,
    skipUnauthorizedHandler: true,
    signal,
  });
}

export function submitPublicForm(
  token: string,
  req: PublicFormSubmitRequest,
  opts?: { view_id?: string | null },
  signal?: AbortSignal,
): Promise<PublicFormSubmitResponse> {
  const qs = buildTablesQuery({ view_id: opts?.view_id ?? req.view_id });
  return apiFetch<PublicFormSubmitResponse>(`/api/v1/shares/${encodeURIComponent(token)}/form${qs}`, {
    method: 'POST',
    body: JSON.stringify(req),
    skipAuth: true,
    skipUnauthorizedHandler: true,
    signal,
  });
}

export async function exportTableCsv(tableId: TableId, filename: string, signal?: AbortSignal): Promise<void> {
  const res = await apiFetchRaw(`/api/v1/tables/${encodeURIComponent(tableId)}/export.csv`, {
    method: 'GET',
    signal,
  });
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    const safeName = filename.trim() || 'table';
    link.download = safeName.toLowerCase().endsWith('.csv') ? safeName : `${safeName}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}
