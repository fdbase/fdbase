import { useCallback, useEffect, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createMeeting,
  createMeetingActionItem,
  deleteMeeting,
  deleteMeetingActionItem,
  downloadMeetingAudio,
  extractMeetingActions,
  generateMeetingMinutes,
  getMeeting,
  listMeetings,
  renameMeetingSpeaker,
  updateMeeting,
  updateMeetingActionItem,
  uploadMeetingAudio,
  upsertMeetingSegments,
} from '../api/meetings';
import type {
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  ExtractMeetingActionsRequest,
  ExtractMeetingActionsResponse,
  GenerateMeetingMinutesRequest,
  GenerateMeetingMinutesResponse,
  MeetingActionItemId,
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingId,
  MeetingStatus,
  MeetingSummary,
  SpaceId,
  UpdateMeetingActionItemRequest,
  UpdateMeetingRequest,
  UpsertMeetingSegmentsRequest,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';

export type MeetingStatusFilter = 'all' | MeetingStatus;
export type MeetingsPhase =
  | 'idle'
  | 'loading'
  | 'loading_detail'
  | 'saving'
  | 'uploading'
  | 'updating_segments'
  | 'generating_minutes'
  | 'extracting_actions';

export interface UseMeetingsOptions {
  initialMeetingId?: MeetingId | null;
  onSelectedMeetingChange?: (id: MeetingId | null) => void;
}

function mergeMeetingIntoList(
  prev: MeetingSummary[],
  summary: MeetingSummary,
): MeetingSummary[] {
  const exists = prev.some((m) => m.id === summary.id);
  if (!exists) {
    return [summary, ...prev];
  }
  return prev.map((m) => (m.id === summary.id ? summary : m));
}

export function useMeetings(
  spaceId: SpaceId | null,
  options?: UseMeetingsOptions,
) {
  const { resyncEpoch } = useAppRealtime();
  const externalMeetingId = options?.initialMeetingId ?? null;
  const onSelectedMeetingChange = options?.onSelectedMeetingChange;

  const [statusFilter, setStatusFilter] = useState<MeetingStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');

  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [selectedMeetingId, setSelectedMeetingIdState] =
    useState<MeetingId | null>(externalMeetingId);
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  const [lastMinutesResult, setLastMinutesResult] =
    useState<GenerateMeetingMinutesResponse | null>(null);
  const [lastExtractResult, setLastExtractResult] =
    useState<ExtractMeetingActionsResponse | null>(null);
  const [phase, setPhase] = useState<MeetingsPhase>('idle');
  const [error, setError] = useState<string | null>(null);

  const setSelectedMeetingId = useCallback(
    (id: MeetingId | null) => {
      setSelectedMeetingIdState(id);
      onSelectedMeetingChange?.(id);
    },
    [onSelectedMeetingChange],
  );

  useEffect(() => {
    if (externalMeetingId && externalMeetingId !== selectedMeetingId) {
      setSelectedMeetingIdState(externalMeetingId);
    }
  }, [externalMeetingId, selectedMeetingId]);

  const prevSpaceIdRef = useRef<SpaceId | null>(spaceId);
  useEffect(() => {
    const prevSpaceId = prevSpaceIdRef.current;
    prevSpaceIdRef.current = spaceId;
    if (prevSpaceId !== null && prevSpaceId !== spaceId) {
      if (!externalMeetingId) {
        setSelectedMeetingId(null);
        setDetail(null);
      }
    }
  }, [externalMeetingId, setSelectedMeetingId, spaceId]);

  const loadList = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId) {
        setMeetings([]);
        return;
      }
      setPhase('loading');
      setError(null);
      try {
        const list = await listMeetings(
          {
            spaceId,
            status: statusFilter === 'all' ? undefined : statusFilter,
            q: appliedQuery.trim() || undefined,
          },
          signal,
        );
        if (signal?.aborted) return;
        setMeetings(list);
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [appliedQuery, spaceId, statusFilter],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [loadList]);

  const loadDetail = useCallback(
    async (id: MeetingId, signal?: AbortSignal) => {
      setPhase('loading_detail');
      setError(null);
      try {
        const loaded = await getMeeting(id, signal);
        if (signal?.aborted) return;
        setDetail(loaded);
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [],
  );

  useEffect(() => {
    setLastMinutesResult(null);
    setLastExtractResult(null);
    if (!selectedMeetingId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    void loadDetail(selectedMeetingId, controller.signal);
    return () => controller.abort();
  }, [loadDetail, selectedMeetingId]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) {
      return;
    }
    lastResyncEpochRef.current = resyncEpoch;
    const controller = new AbortController();
    void loadList(controller.signal);
    if (selectedMeetingId) {
      void loadDetail(selectedMeetingId, controller.signal);
    }
    return () => controller.abort();
  }, [loadDetail, loadList, resyncEpoch, selectedMeetingId]);

  const submitSearch = useCallback(() => {
    setAppliedQuery(searchQuery);
  }, [searchQuery]);

  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setAppliedQuery('');
  }, []);

  const handleCreateMeeting = useCallback(
    async (req: CreateMeetingRequest): Promise<MeetingDetail> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createMeeting(req);
        setMeetings((prev) => mergeMeetingIntoList(prev, created.meeting));
        setSelectedMeetingId(created.meeting.id);
        setDetail(created);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [setSelectedMeetingId],
  );

  const handleUpdateMeeting = useCallback(
    async (
      id: MeetingId,
      req: UpdateMeetingRequest,
    ): Promise<MeetingDetail> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateMeeting(id, req);
        setDetail(updated);
        setMeetings((prev) => mergeMeetingIntoList(prev, updated.meeting));
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleDeleteMeeting = useCallback(
    async (id: MeetingId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteMeeting(id);
        setMeetings((prev) => prev.filter((m) => m.id !== id));
        if (selectedMeetingId === id) {
          setSelectedMeetingId(null);
          setDetail(null);
        }
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [selectedMeetingId, setSelectedMeetingId],
  );

  const handleUploadAudio = useCallback(
    async (meetingId: MeetingId, file: File): Promise<MeetingDetail> => {
      setPhase('uploading');
      setError(null);
      try {
        const updated = await uploadMeetingAudio(meetingId, file);
        setMeetings((prev) => mergeMeetingIntoList(prev, updated.meeting));
        setDetail(updated);
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleDownloadAudio = useCallback(
    async (meetingId: MeetingId, filename: string): Promise<void> => {
      setError(null);
      try {
        await downloadMeetingAudio(meetingId, filename);
      } catch (err) {
        setError(humanizeApiError(err));
      }
    },
    [],
  );

  const handleUpsertSegments = useCallback(
    async (
      meetingId: MeetingId,
      req: UpsertMeetingSegmentsRequest,
    ): Promise<MeetingDetail> => {
      setPhase('updating_segments');
      setError(null);
      try {
        const updated = await upsertMeetingSegments(meetingId, req);
        setDetail(updated);
        setMeetings((prev) => mergeMeetingIntoList(prev, updated.meeting));
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleRenameSpeaker = useCallback(
    async (
      meetingId: MeetingId,
      fromLabel: string,
      toLabel: string,
    ): Promise<MeetingDetail> => {
      setPhase('updating_segments');
      setError(null);
      try {
        const updated = await renameMeetingSpeaker(meetingId, {
          from_label: fromLabel,
          to_label: toLabel,
        });
        setDetail(updated);
        setMeetings((prev) => mergeMeetingIntoList(prev, updated.meeting));
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleGenerateMinutes = useCallback(
    async (
      meetingId: MeetingId,
      req: GenerateMeetingMinutesRequest = {},
    ): Promise<GenerateMeetingMinutesResponse> => {
      setPhase('generating_minutes');
      setError(null);
      try {
        const res = await generateMeetingMinutes(meetingId, req);
        setDetail(res.detail);
        setMeetings((prev) => mergeMeetingIntoList(prev, res.detail.meeting));
        setLastMinutesResult(res);
        return res;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleExtractActions = useCallback(
    async (
      meetingId: MeetingId,
      req: ExtractMeetingActionsRequest = { create: true },
    ): Promise<ExtractMeetingActionsResponse> => {
      setPhase('extracting_actions');
      setError(null);
      try {
        const res = await extractMeetingActions(meetingId, req);
        setLastExtractResult(res);
        if (res.created.length > 0) {
          await Promise.all([loadDetail(meetingId), loadList()]);
        }
        return res;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail, loadList],
  );

  const handleCreateActionItem = useCallback(
    async (
      meetingId: MeetingId,
      req: CreateMeetingActionItemRequest,
    ): Promise<MeetingActionItemSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createMeetingActionItem(meetingId, req);
        await Promise.all([loadDetail(meetingId), loadList()]);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail, loadList],
  );

  const handleUpdateActionItem = useCallback(
    async (
      meetingId: MeetingId,
      itemId: MeetingActionItemId,
      req: UpdateMeetingActionItemRequest,
    ): Promise<MeetingActionItemSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateMeetingActionItem(meetingId, itemId, req);
        await Promise.all([loadDetail(meetingId), loadList()]);
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail, loadList],
  );

  const handleDeleteActionItem = useCallback(
    async (meetingId: MeetingId, itemId: MeetingActionItemId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteMeetingActionItem(meetingId, itemId);
        await Promise.all([loadDetail(meetingId), loadList()]);
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail, loadList],
  );

  return {
    statusFilter,
    setStatusFilter,
    searchQuery,
    setSearchQuery,
    submitSearch,
    clearSearch,
    meetings,
    selectedMeetingId,
    setSelectedMeetingId,
    detail,
    lastMinutesResult,
    clearLastMinutesResult: () => setLastMinutesResult(null),
    lastExtractResult,
    clearLastExtractResult: () => setLastExtractResult(null),
    phase,
    error,
    clearError: () => setError(null),
    refresh: () => loadList(),
    createMeeting: handleCreateMeeting,
    updateMeeting: handleUpdateMeeting,
    deleteMeeting: handleDeleteMeeting,
    uploadAudio: handleUploadAudio,
    downloadAudio: handleDownloadAudio,
    upsertSegments: handleUpsertSegments,
    renameSpeaker: handleRenameSpeaker,
    generateMinutes: handleGenerateMinutes,
    extractActions: handleExtractActions,
    createActionItem: handleCreateActionItem,
    updateActionItem: handleUpdateActionItem,
    deleteActionItem: handleDeleteActionItem,
  };
}
