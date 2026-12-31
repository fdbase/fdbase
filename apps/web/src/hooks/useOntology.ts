import { useCallback, useEffect, useMemo, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createOntologyObject,
  createOntologyObjectType,
  executeOntologyAction,
  listOntologyActionRuns,
  listOntologyActionTypes,
  listOntologyObjectTypes,
  queryOntologyObjects,
  type CreateOntologyObjectRequest,
  type CreateOntologyObjectTypeRequest,
  type ExecuteOntologyActionRequest,
  type OntologyActionRunSummary,
  type OntologyActionTypeId,
  type OntologyActionTypeSummary,
  type OntologyObjectSummary,
  type OntologyObjectTypeId,
  type OntologyObjectTypeSummary,
} from '../api/ontology';
import type { SpaceId } from '../api/types';

export type OntologyPhase = 'idle' | 'loading' | 'saving' | 'executing';

export function useOntology(spaceId: SpaceId | null) {
  const [objectTypes, setObjectTypes] = useState<OntologyObjectTypeSummary[]>(
    [],
  );
  const [selectedTypeId, setSelectedTypeId] =
    useState<OntologyObjectTypeId | null>(null);
  const [objects, setObjects] = useState<OntologyObjectSummary[]>([]);
  const [totalObjects, setTotalObjects] = useState<number>(0);
  const [policyApplied, setPolicyApplied] = useState<boolean>(true);
  const [actionTypes, setActionTypes] = useState<OntologyActionTypeSummary[]>(
    [],
  );
  const [actionRuns, setActionRuns] = useState<OntologyActionRunSummary[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [phase, setPhase] = useState<OntologyPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setSelectedTypeId(null);
    setObjects([]);
    setTotalObjects(0);
    setActionTypes([]);
    setActionRuns([]);
    setSearchQuery('');
    setError(null);
    setNotice(null);
  }, [spaceId]);

  const loadMetadata = useCallback(
    async (signal?: AbortSignal): Promise<OntologyObjectTypeSummary[]> => {
      if (!spaceId) {
        setObjectTypes([]);
        setSelectedTypeId(null);
        setActionTypes([]);
        setActionRuns([]);
        return [];
      }

      setPhase('loading');
      setError(null);
      try {
        const [types, actions, runs] = await Promise.all([
          listOntologyObjectTypes(spaceId, signal),
          listOntologyActionTypes(spaceId, signal),
          listOntologyActionRuns(spaceId, signal),
        ]);
        if (signal?.aborted) return [];
        setObjectTypes(types);
        setActionTypes(actions);
        setActionRuns(runs);
        setSelectedTypeId((prev) => {
          if (prev && types.some((t) => t.id === prev)) {
            return prev;
          }
          return types[0]?.id ?? null;
        });
        return types;
      } catch (err) {
        if (signal?.aborted) return [];
        setError(humanizeApiError(err));
        return [];
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [spaceId],
  );

  const loadObjects = useCallback(
    async (
      typeId: OntologyObjectTypeId | null,
      q: string,
      signal?: AbortSignal,
    ): Promise<void> => {
      if (!spaceId || !typeId) {
        setObjects([]);
        setTotalObjects(0);
        return;
      }
      try {
        const res = await queryOntologyObjects(
          {
            space_id: spaceId,
            object_type_id: typeId,
            q: q.trim().length > 0 ? q.trim() : null,
            limit: 100,
          },
          signal,
        );
        if (signal?.aborted) return;
        setObjects(res.objects);
        setTotalObjects(res.total);
        setPolicyApplied(res.policy_applied);
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      }
    },
    [spaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadMetadata(controller.signal);
    return () => controller.abort();
  }, [loadMetadata]);

  useEffect(() => {
    if (!spaceId || !selectedTypeId) {
      setObjects([]);
      setTotalObjects(0);
      return;
    }
    const controller = new AbortController();
    void loadObjects(selectedTypeId, searchQuery, controller.signal);
    return () => controller.abort();
  }, [loadObjects, searchQuery, selectedTypeId, spaceId]);

  const refresh = useCallback(async () => {
    const types = await loadMetadata();
    const targetTypeId =
      selectedTypeId && types.some((t) => t.id === selectedTypeId)
        ? selectedTypeId
        : (types[0]?.id ?? null);
    await loadObjects(targetTypeId, searchQuery);
  }, [loadMetadata, loadObjects, searchQuery, selectedTypeId]);

  const handleCreateObjectType = useCallback(
    async (
      req: CreateOntologyObjectTypeRequest,
    ): Promise<OntologyObjectTypeSummary> => {
      setPhase('saving');
      setError(null);
      setNotice(null);
      try {
        const created = await createOntologyObjectType(req);
        setObjectTypes((prev) => [created, ...prev]);
        setSelectedTypeId(created.id);
        setNotice(`已创建本体对象类型「${created.display_name}」。`);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleCreateObject = useCallback(
    async (
      req: CreateOntologyObjectRequest,
    ): Promise<OntologyObjectSummary> => {
      setPhase('saving');
      setError(null);
      setNotice(null);
      try {
        const created = await createOntologyObject(req);
        await loadObjects(req.object_type_id, searchQuery);
        setNotice(`已创建本体对象「${created.title}」。`);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadObjects, searchQuery],
  );

  const handleExecuteAction = useCallback(
    async (
      actionTypeId: OntologyActionTypeId,
      req: ExecuteOntologyActionRequest,
    ): Promise<OntologyActionRunSummary> => {
      setPhase('executing');
      setError(null);
      setNotice(null);
      try {
        const run = await executeOntologyAction(actionTypeId, req);
        setActionRuns((prev) => [run, ...prev]);
        await loadObjects(selectedTypeId, searchQuery);
        setNotice(
          run.status === 'pending_approval'
            ? '操作已进入 HITL 审批队列，审批通过后将自动应用变更。'
            : '本体操作已执行完成。',
        );
        return run;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadObjects, searchQuery, selectedTypeId],
  );

  const selectedType = useMemo<OntologyObjectTypeSummary | null>(
    () => objectTypes.find((t) => t.id === selectedTypeId) ?? null,
    [objectTypes, selectedTypeId],
  );

  const matchingActionTypes = useMemo<OntologyActionTypeSummary[]>(
    () =>
      selectedTypeId
        ? actionTypes.filter((a) => a.target_type_id === selectedTypeId)
        : [],
    [actionTypes, selectedTypeId],
  );

  return {
    objectTypes,
    selectedTypeId,
    setSelectedTypeId,
    selectedType,
    objects,
    totalObjects,
    policyApplied,
    actionTypes,
    matchingActionTypes,
    actionRuns,
    searchQuery,
    setSearchQuery,
    phase,
    error,
    notice,
    clearError: () => setError(null),
    clearNotice: () => setNotice(null),
    createObjectType: handleCreateObjectType,
    createObject: handleCreateObject,
    executeAction: handleExecuteAction,
    refresh,
  };
}
