import { useCallback, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createMeetingActionItem,
  deleteMeetingActionItem,
  extractMeetingActions,
  updateMeetingActionItem,
} from '../api/meetings';
import type {
  CreateMeetingActionItemRequest,
  ExtractMeetingActionsRequest,
  ExtractMeetingActionsResponse,
  MeetingActionItemId,
  MeetingActionItemSummary,
  MeetingId,
  UpdateMeetingActionItemRequest,
} from '../api/types';
import type { MeetingsPhase } from './useMeetings';

interface UseMeetingActionItemsParams {
  setPhase: (phase: MeetingsPhase) => void;
  setError: (error: string | null) => void;
  loadDetail: (id: MeetingId, signal?: AbortSignal) => Promise<void>;
  loadList: (signal?: AbortSignal) => Promise<void>;
}

export function useMeetingActionItems({
  setPhase,
  setError,
  loadDetail,
  loadList,
}: UseMeetingActionItemsParams) {
  const [lastExtractResult, setLastExtractResult] =
    useState<ExtractMeetingActionsResponse | null>(null);

  const extractActions = useCallback(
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
    [loadDetail, loadList, setError, setPhase],
  );

  const createActionItem = useCallback(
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
    [loadDetail, loadList, setError, setPhase],
  );

  const updateActionItem = useCallback(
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
    [loadDetail, loadList, setError, setPhase],
  );

  const deleteActionItem = useCallback(
    async (
      meetingId: MeetingId,
      itemId: MeetingActionItemId,
    ): Promise<void> => {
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
    [loadDetail, loadList, setError, setPhase],
  );

  return {
    lastExtractResult,
    setLastExtractResult,
    clearLastExtractResult: () => setLastExtractResult(null),
    extractActions,
    createActionItem,
    updateActionItem,
    deleteActionItem,
  };
}
