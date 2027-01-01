import { useCallback, useEffect, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createMeeting,
  createMeetingActionItem,
  deleteMeeting,
  deleteMeetingActionItem,
  downloadMeetingAudio,
  getMeeting,
  listMeetings,
  updateMeeting,
  updateMeetingActionItem,
  uploadMeetingAudio,
} from '../api/meetings';
import type {
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  MeetingActionItemId,
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingId,
  MeetingStatus,
  MeetingSummary,
  SpaceId,
  UpdateMeetingActionItemRequest,
  UpdateMeetingRequest,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';

export type MeetingStatusFilter = 'all' | MeetingStatus;
export type MeetingsPhase =
  | 'idle'
  | 'loading'
  | 'loading_detail'
  | 'saving'
  | 'uploading';

export function useMeetings(spaceId: SpaceId | null) {
  const { resyncEpoch } = useAppRealtime();
  const [statusFilter, setStatusFilter] = useState<MeetingStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');

  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [selectedMeetingId, setSelectedMeetingId] =
    useState<MeetingId | null>(null);
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  const [phase, setPhase] = useState<MeetingsPhase>('idle');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedMeetingId(null);
    setDetail(null);
  }, [spaceId]);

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
        setMeetings((prev) => [created.meeting, ...prev]);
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
    [],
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
        setMeetings((prev) =>
          prev.map((m) => (m.id === id ? updated.meeting : m)),
        );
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
    [selectedMeetingId],
  );

  const handleUploadAudio = useCallback(
    async (meetingId: MeetingId, file: File): Promise<MeetingSummary> => {
      setPhase('uploading');
      setError(null);
      try {
        const updatedSummary = await uploadMeetingAudio(meetingId, file);
        setMeetings((prev) =>
          prev.map((m) => (m.id === meetingId ? updatedSummary : m)),
        );
        setDetail((prev) =>
          prev && prev.meeting.id === meetingId
            ? { ...prev, meeting: updatedSummary }
            : prev,
        );
        return updatedSummary;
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
    phase,
    error,
    clearError: () => setError(null),
    refresh: () => loadList(),
    createMeeting: handleCreateMeeting,
    updateMeeting: handleUpdateMeeting,
    deleteMeeting: handleDeleteMeeting,
    uploadAudio: handleUploadAudio,
    downloadAudio: handleDownloadAudio,
    createActionItem: handleCreateActionItem,
    updateActionItem: handleUpdateActionItem,
    deleteActionItem: handleDeleteActionItem,
  };
}
