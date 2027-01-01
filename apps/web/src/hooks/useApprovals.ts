import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { humanizeApiError } from '../api/client';
import { decideApproval } from '../api/endpoints';
import type {
  ApprovalId,
  ApprovalSummary,
  SpaceId,
} from '../api/types';
import {
  useAppActions,
  useAppApprovals,
  useAppWorkspace,
} from '../state/app-store';

export type ApprovalFilter = 'pending' | 'decided' | 'all';

export type ApprovalDecision = 'approve' | 'reject';

export type ApprovalActionState =
  | { kind: 'idle' }
  | { kind: 'refreshing' }
  | { kind: 'deciding'; decision: ApprovalDecision }
  | { kind: 'error'; message: string };

export type CopyPayloadStatus = 'idle' | 'copied';

export interface ApprovalCounts {
  pending: number;
  decided: number;
  all: number;
}

export interface UseApprovalsOptions {
  selectedApprovalId?: ApprovalId | null;
  onSelectApproval?: (id: ApprovalId | null) => void;
  spaceId?: SpaceId | null;
}

function formatPayloadJson(payload: unknown): string {
  if (payload === null || payload === undefined) {
    return '{}';
  }
  if (typeof payload === 'string') {
    try {
      const parsed: unknown = JSON.parse(payload);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return payload;
    }
  }
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

export function useApprovals({
  selectedApprovalId,
  onSelectApproval,
  spaceId,
}: UseApprovalsOptions) {
  const { approvals } = useAppApprovals();
  const { spaces } = useAppWorkspace();
  const { refreshApprovals, refreshConversations } = useAppActions();

  const [filter, setFilter] = useState<ApprovalFilter>('pending');
  const [internalSelectedId, setInternalSelectedId] =
    useState<ApprovalId | null>(selectedApprovalId ?? null);
  const [note, setNote] = useState('');
  const [action, setAction] = useState<ApprovalActionState>({ kind: 'idle' });
  const [copyStatus, setCopyStatus] = useState<CopyPayloadStatus>('idle');

  const isComposingRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  // Sync controlled selection if provided by parent.
  useEffect(() => {
    if (selectedApprovalId !== undefined) {
      setInternalSelectedId(selectedApprovalId);
    }
  }, [selectedApprovalId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const spaceNameMap = useMemo(() => {
    const map = new Map<SpaceId, string>();
    for (const s of spaces) {
      map.set(s.id, s.name);
    }
    return map;
  }, [spaces]);

  const scopedApprovals = useMemo(() => {
    if (!spaceId) return approvals;
    return approvals.filter((item) => item.space_id === spaceId);
  }, [approvals, spaceId]);

  const counts = useMemo<ApprovalCounts>(() => {
    let pending = 0;
    let decided = 0;
    for (const item of scopedApprovals) {
      if (item.status === 'pending') {
        pending += 1;
      } else {
        decided += 1;
      }
    }
    return { pending, decided, all: scopedApprovals.length };
  }, [scopedApprovals]);

  const filteredApprovals = useMemo(() => {
    return scopedApprovals
      .filter((item) => {
        if (filter === 'pending') return item.status === 'pending';
        if (filter === 'decided') return item.status !== 'pending';
        return true;
      })
      .slice()
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }, [filter, scopedApprovals]);

  const activeApproval: ApprovalSummary | null = useMemo(() => {
    if (filteredApprovals.length === 0) return null;
    if (internalSelectedId) {
      const found = filteredApprovals.find((a) => a.id === internalSelectedId);
      if (found) return found;
    }
    return filteredApprovals[0];
  }, [filteredApprovals, internalSelectedId]);

  const handleFilterChange = useCallback((nextFilter: ApprovalFilter) => {
    setFilter(nextFilter);
    setAction((prev) => (prev.kind === 'error' ? { kind: 'idle' } : prev));
  }, []);

  const handleSelect = useCallback(
    (id: ApprovalId) => {
      setInternalSelectedId(id);
      onSelectApproval?.(id);
      setNote('');
      setAction((prev) => (prev.kind === 'error' ? { kind: 'idle' } : prev));
      setCopyStatus('idle');
    },
    [onSelectApproval],
  );

  const handleRefresh = useCallback(async () => {
    if (action.kind === 'refreshing') return;
    setAction({ kind: 'refreshing' });
    try {
      await refreshApprovals();
      setAction({ kind: 'idle' });
    } catch (err) {
      setAction({ kind: 'error', message: humanizeApiError(err) });
    }
  }, [action.kind, refreshApprovals]);

  const handleDecide = useCallback(
    async (decision: ApprovalDecision) => {
      if (!activeApproval || action.kind === 'deciding') return;
      setAction({ kind: 'deciding', decision });
      try {
        await decideApproval(activeApproval.id, {
          decision,
          note: note.trim() ? note.trim() : null,
        });
        setNote('');
        await Promise.all([refreshApprovals(), refreshConversations()]);
        setAction({ kind: 'idle' });
      } catch (err) {
        setAction({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [action.kind, activeApproval, note, refreshApprovals, refreshConversations],
  );

  const formattedPayload = useMemo(
    () => (activeApproval ? formatPayloadJson(activeApproval.payload_json) : ''),
    [activeApproval],
  );

  const handleCopyPayload = useCallback(async () => {
    if (!formattedPayload) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(formattedPayload);
      }
      setCopyStatus('copied');
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopyStatus('idle');
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Ignore clipboard permission errors.
    }
  }, [formattedPayload]);

  const handleNoteCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleNoteCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
  }, []);

  const handleNoteKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === 'Enter' &&
        !isComposingRef.current &&
        !e.nativeEvent.isComposing &&
        e.keyCode !== 229
      ) {
        e.preventDefault();
        void handleDecide('approve');
      }
    },
    [handleDecide],
  );

  const emptyMessage =
    filter === 'pending'
      ? '当前没有待审批事项'
      : filter === 'decided'
        ? '暂无已处理的审批记录'
        : '当前没有审批记录';

  const refreshing = action.kind === 'refreshing';
  const submitting: ApprovalDecision | null =
    action.kind === 'deciding' ? action.decision : null;
  const errorMessage = action.kind === 'error' ? action.message : null;

  return {
    filter,
    counts,
    filteredApprovals,
    activeApproval,
    spaceNameMap,
    note,
    setNote,
    action,
    refreshing,
    submitting,
    errorMessage,
    copiedPayload: copyStatus === 'copied',
    formattedPayload,
    emptyMessage,
    handleFilterChange,
    handleSelect,
    handleRefresh,
    handleDecide,
    handleCopyPayload,
    handleNoteCompositionStart,
    handleNoteCompositionEnd,
    handleNoteKeyDown,
  };
}
