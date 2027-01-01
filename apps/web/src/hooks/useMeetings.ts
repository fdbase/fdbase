import { useCallback, useEffect, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createMeeting,
  deleteMeeting,
  downloadMeetingAudio,
  generateMeetingMinutes,
  getMeeting,
  listMeetings,
  renameMeetingSpeaker,
  updateMeeting,
  uploadMeetingAudio,
  upsertMeetingSegments,
} from '../api/meetings';
import type {
  CreateMeetingRequest,
  GenerateMeetingMinutesRequest,
  GenerateMeetingMinutesResponse,
  MeetingDetail,
  MeetingId,
  MeetingStatus,
  MeetingSummary,
  SpaceId,
  UpdateMeetingRequest,
  UpsertMeetingSegmentsRequest,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';
import { useMeetingActionItems } from './useMeetingActionItems';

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

function mergeMeetingIntoList(prev: MeetingSummary[], summary: MeetingSummary): MeetingSummary[] {
  return prev.some((m) => m.id === summary.id)
    ? prev.map((m) => (m.id === summary.id ? summary : m))
    : [summary, ...prev];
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

  const {
    lastExtractResult,
    setLastExtractResult,
    clearLastExtractResult,
    extractActions: handleExtractActions,
    createActionItem: handleCreateActionItem,
    updateActionItem: handleUpdateActionItem,
    deleteActionItem: handleDeleteActionItem,
  } = useMeetingActionItems({ setPhase, setError, loadDetail, loadList });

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
  }, [loadDetail, selectedMeetingId, setLastExtractResult]);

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
    clearLastExtractResult,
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
