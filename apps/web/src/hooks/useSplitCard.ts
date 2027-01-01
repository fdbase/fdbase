import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { humanizeApiError } from '../api/client';
import {
  createConversation,
  deleteConversation,
  listConversations,
  updateConversation,
} from '../api/endpoints';
import type {
  ConversationId,
  ConversationSummary,
  SpaceId,
  SpaceSummary,
} from '../api/types';

const ROSTER_WIDTH_KEY = 'fdbase_roster_width';
const DEFAULT_ROSTER_WIDTH = 272;
const MIN_ROSTER_WIDTH = 200;
const MAX_ROSTER_WIDTH = 420;

export const SPACE_SWATCH_VARS = [
  '--avatar-space-a',
  '--avatar-space-b',
  '--avatar-user',
] as const;

export type SplitCardPopoverState =
  | { kind: 'none' }
  | { kind: 'filter' }
  | { kind: 'row_menu'; conversationId: ConversationId };

export type SplitCardDialogState =
  | { kind: 'none' }
  | {
      kind: 'create';
      spaceId: SpaceId;
      title: string;
      agentName: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'rename';
      target: ConversationSummary;
      title: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'delete';
      target: ConversationSummary;
      phase: 'idle' | 'submitting';
      error: string | null;
    };

interface RosterFilterState {
  internalSpaceId: SpaceId | null;
  onlyPendingApprovals: boolean;
  searchMode: 'closed' | 'open';
  searchQuery: string;
  effectiveSearchQuery: string;
}

export interface GroupedSpaceConversations {
  id: SpaceId;
  name: string;
  swatchVar: string;
  items: ConversationSummary[];
}

function readStoredRosterWidth(): number {
  try {
    const raw = window.localStorage.getItem(ROSTER_WIDTH_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (
        Number.isFinite(parsed) &&
        parsed >= MIN_ROSTER_WIDTH &&
        parsed <= MAX_ROSTER_WIDTH
      ) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage errors.
  }
  return DEFAULT_ROSTER_WIDTH;
}

function writeStoredRosterWidth(width: number): void {
  try {
    window.localStorage.setItem(ROSTER_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage errors.
  }
}

export interface UseSplitCardOptions {
  spaces: SpaceSummary[];
  conversations: ConversationSummary[];
  onConversationCreated?: (conv: ConversationSummary) => void;
  onConversationUpdated?: (conv: ConversationSummary) => void;
  onConversationDeleted?: (id: ConversationId) => void;
  newDialogOpen?: boolean;
  onNewDialogOpenChange?: (open: boolean) => void;
  newDialogDefaultSpaceId?: SpaceId | null;
  controlledFilterSpaceId?: SpaceId | null;
  onFilterSpaceIdChange?: (spaceId: SpaceId | null) => void;
}

export function useSplitCard({
  spaces,
  conversations,
  onConversationCreated,
  onConversationUpdated,
  onConversationDeleted,
  newDialogOpen,
  onNewDialogOpenChange,
  newDialogDefaultSpaceId = null,
  controlledFilterSpaceId,
  onFilterSpaceIdChange,
}: UseSplitCardOptions) {
  const [rosterWidth, setRosterWidth] = useState<number>(readStoredRosterWidth);
  const [resizePhase, setResizePhase] = useState<'idle' | 'resizing'>('idle');
  const [popover, setPopover] = useState<SplitCardPopoverState>({
    kind: 'none',
  });
  const [filter, setFilter] = useState<RosterFilterState>({
    internalSpaceId: null,
    onlyPendingApprovals: false,
    searchMode: 'closed',
    searchQuery: '',
    effectiveSearchQuery: '',
  });
  const [dialog, setDialog] = useState<SplitCardDialogState>({ kind: 'none' });
  const [remoteSearchIds, setRemoteSearchIds] = useState<ReadonlySet<ConversationId> | null>(null);

  const searchComposingRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(
    null,
  );

  const filterSpaceId =
    controlledFilterSpaceId !== undefined
      ? controlledFilterSpaceId
      : filter.internalSpaceId;

  const setFilterSpaceId = useCallback(
    (next: SpaceId | null) => {
      if (controlledFilterSpaceId === undefined) {
        setFilter((prev) => ({ ...prev, internalSpaceId: next }));
      }
      onFilterSpaceIdChange?.(next);
    },
    [controlledFilterSpaceId, onFilterSpaceIdChange],
  );

  const resolveDefaultSpaceId = useCallback((): SpaceId => {
    const defaultSpace =
      spaces.find((s) => s.id === newDialogDefaultSpaceId) ??
      spaces.find((s) => s.id === filterSpaceId) ??
      spaces.find((s) => s.is_default) ??
      spaces[0];
    return defaultSpace?.id ?? '';
  }, [filterSpaceId, newDialogDefaultSpaceId, spaces]);

  const setNewOpen = useCallback(
    (open: boolean) => {
      if (open) {
        setDialog({
          kind: 'create',
          spaceId: resolveDefaultSpaceId(),
          title: '',
          agentName: '',
          phase: 'idle',
          error: null,
        });
      } else {
        setDialog((prev) => (prev.kind === 'create' ? { kind: 'none' } : prev));
      }
      onNewDialogOpenChange?.(open);
    },
    [onNewDialogOpenChange, resolveDefaultSpaceId],
  );

  // Sync controlled newDialogOpen prop into dialog state.
  useEffect(() => {
    if (newDialogOpen === undefined) return;
    if (newDialogOpen) {
      setDialog((prev) =>
        prev.kind === 'create'
          ? prev
          : {
              kind: 'create',
              spaceId: resolveDefaultSpaceId(),
              title: '',
              agentName: '',
              phase: 'idle',
              error: null,
            },
      );
    } else {
      setDialog((prev) => (prev.kind === 'create' ? { kind: 'none' } : prev));
    }
  }, [newDialogOpen, resolveDefaultSpaceId]);

  // Keep create dialog's selected space valid if spaces finish loading after open.
  useEffect(() => {
    if (dialog.kind !== 'create' || dialog.spaceId || spaces.length === 0) {
      return;
    }
    const fallbackId = resolveDefaultSpaceId();
    if (fallbackId) {
      setDialog((prev) =>
        prev.kind === 'create' && !prev.spaceId
          ? { ...prev, spaceId: fallbackId }
          : prev,
      );
    }
  }, [dialog, resolveDefaultSpaceId, spaces.length]);

  // Focus search input when toggled open; clear query when closed.
  useEffect(() => {
    if (filter.searchMode === 'open') {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setFilter((prev) =>
        prev.searchQuery || prev.effectiveSearchQuery
          ? { ...prev, searchQuery: '', effectiveSearchQuery: '' }
          : prev,
      );
    }
  }, [filter.searchMode]);

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      dragStartRef.current = {
        startX: event.clientX,
        startWidth: rosterWidth,
      };
      setResizePhase('resizing');
      document.body.classList.add('col-resizing');

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const start = dragStartRef.current;
        if (!start) return;
        const nextWidth = Math.min(
          MAX_ROSTER_WIDTH,
          Math.max(
            MIN_ROSTER_WIDTH,
            start.startWidth + (moveEvent.clientX - start.startX),
          ),
        );
        setRosterWidth(nextWidth);
      };

      const handlePointerUp = (upEvent: PointerEvent) => {
        const start = dragStartRef.current;
        if (start) {
          const finalWidth = Math.min(
            MAX_ROSTER_WIDTH,
            Math.max(
              MIN_ROSTER_WIDTH,
              start.startWidth + (upEvent.clientX - start.startX),
            ),
          );
          setRosterWidth(finalWidth);
          writeStoredRosterWidth(finalWidth);
        }
        dragStartRef.current = null;
        setResizePhase('idle');
        document.body.classList.remove('col-resizing');
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
    },
    [rosterWidth],
  );

  useEffect(() => {
    return () => {
      document.body.classList.remove('col-resizing');
    };
  }, []);

  const hasActiveFilter = Boolean(
    filterSpaceId || filter.onlyPendingApprovals,
  );
  const normalizedQuery = filter.effectiveSearchQuery.trim().toLowerCase();

  useEffect(() => {
    if (!normalizedQuery) {
      setRemoteSearchIds(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      listConversations(
        { space_id: filterSpaceId ?? undefined, q: normalizedQuery },
        controller.signal,
      )
        .then((matched) => {
          if (!controller.signal.aborted) {
            setRemoteSearchIds(new Set(matched.map((c) => c.id)));
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteSearchIds(null);
          }
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [filterSpaceId, normalizedQuery]);

  const groupedSpaces = useMemo<GroupedSpaceConversations[]>(() => {
    const spaceLookup = new Map<
      SpaceId,
      { space: SpaceSummary; swatchVar: string }
    >();
    spaces.forEach((space, index) => {
      spaceLookup.set(space.id, {
        space,
        swatchVar: SPACE_SWATCH_VARS[index % SPACE_SWATCH_VARS.length],
      });
    });

    const filtered = conversations.filter((conv) => {
      if (filterSpaceId && conv.space_id !== filterSpaceId) return false;
      if (filter.onlyPendingApprovals && conv.pending_approval_count <= 0) {
        return false;
      }
      if (normalizedQuery) {
        if (remoteSearchIds && remoteSearchIds.has(conv.id)) return true;
        const spaceName = spaceLookup.get(conv.space_id)?.space.name ?? '';
        const haystack =
          `${conv.title} ${conv.last_message_preview} ${conv.agent_name} ${spaceName}`.toLowerCase();
        if (!haystack.includes(normalizedQuery)) return false;
      }
      return true;
    });

    const groups: GroupedSpaceConversations[] = [];
    const bySpace = new Map<SpaceId, ConversationSummary[]>();
    for (const conv of filtered) {
      const bucket = bySpace.get(conv.space_id);
      if (bucket) {
        bucket.push(conv);
      } else {
        bySpace.set(conv.space_id, [conv]);
      }
    }

    for (const space of spaces) {
      const items = bySpace.get(space.id);
      if (!items || items.length === 0) continue;
      const swatchVar =
        spaceLookup.get(space.id)?.swatchVar ?? SPACE_SWATCH_VARS[0];
      groups.push({
        id: space.id,
        name: space.name,
        swatchVar,
        items,
      });
      bySpace.delete(space.id);
    }

    for (const [spaceId, items] of bySpace.entries()) {
      groups.push({
        id: spaceId,
        name: '未分组空间',
        swatchVar: SPACE_SWATCH_VARS[2],
        items,
      });
    }

    return groups;
  }, [
    conversations,
    filter.onlyPendingApprovals,
    filterSpaceId,
    normalizedQuery,
    remoteSearchIds,
    spaces,
  ]);

  const setFilterPopoverOpen = useCallback((open: boolean) => {
    setPopover((prev) =>
      open
        ? { kind: 'filter' }
        : prev.kind === 'filter'
          ? { kind: 'none' }
          : prev,
    );
  }, []);

  const setRowMenuOpen = useCallback(
    (conversationId: ConversationId, open: boolean) => {
      setPopover((prev) =>
        open
          ? { kind: 'row_menu', conversationId }
          : prev.kind === 'row_menu' && prev.conversationId === conversationId
            ? { kind: 'none' }
            : prev,
      );
    },
    [],
  );

  const toggleOnlyPendingApprovals = useCallback(() => {
    setFilter((prev) => ({
      ...prev,
      onlyPendingApprovals: !prev.onlyPendingApprovals,
    }));
  }, []);

  const resetFilters = useCallback(() => {
    setFilterSpaceId(null);
    setFilter((prev) => ({ ...prev, onlyPendingApprovals: false }));
    setPopover({ kind: 'none' });
  }, [setFilterSpaceId]);

  const toggleSearch = useCallback(() => {
    setFilter((prev) => ({
      ...prev,
      searchMode: prev.searchMode === 'open' ? 'closed' : 'open',
    }));
  }, []);

  const handleSearchChange = useCallback((value: string) => {
    setFilter((prev) => ({
      ...prev,
      searchQuery: value,
      effectiveSearchQuery: searchComposingRef.current
        ? prev.effectiveSearchQuery
        : value,
    }));
  }, []);

  const handleSearchCompositionStart = useCallback(() => {
    searchComposingRef.current = true;
  }, []);

  const handleSearchCompositionEnd = useCallback((value: string) => {
    searchComposingRef.current = false;
    setFilter((prev) => ({ ...prev, effectiveSearchQuery: value }));
  }, []);

  const openRenameDialog = useCallback((conv: ConversationSummary) => {
    setPopover({ kind: 'none' });
    setDialog({
      kind: 'rename',
      target: conv,
      title: conv.title || '',
      phase: 'idle',
      error: null,
    });
  }, []);

  const openDeleteDialog = useCallback((conv: ConversationSummary) => {
    setPopover({ kind: 'none' });
    setDialog({
      kind: 'delete',
      target: conv,
      phase: 'idle',
      error: null,
    });
  }, []);

  const closeDialog = useCallback(() => {
    setDialog((prev) => {
      if (prev.kind === 'create') {
        onNewDialogOpenChange?.(false);
      }
      return { kind: 'none' };
    });
  }, [onNewDialogOpenChange]);

  const updateCreateField = useCallback(
    (field: 'spaceId' | 'title' | 'agentName', value: string) => {
      setDialog((prev) =>
        prev.kind === 'create' ? { ...prev, [field]: value } : prev,
      );
    },
    [],
  );

  const updateRenameTitle = useCallback((value: string) => {
    setDialog((prev) =>
      prev.kind === 'rename' ? { ...prev, title: value } : prev,
    );
  }, []);

  const handleCreateConversation = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (dialog.kind !== 'create') return;
      if (!dialog.spaceId || dialog.phase === 'submitting') return;

      const { spaceId, title, agentName } = dialog;
      setDialog((prev) =>
        prev.kind === 'create'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const created = await createConversation({
          space_id: spaceId,
          title: title.trim() || null,
          agent_name: agentName.trim() || null,
        });
        setDialog({ kind: 'none' });
        onNewDialogOpenChange?.(false);
        onConversationCreated?.(created);
      } catch (err) {
        setDialog((prev) =>
          prev.kind === 'create'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [dialog, onConversationCreated, onNewDialogOpenChange],
  );

  const handleRenameSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (dialog.kind !== 'rename') return;
      const trimmed = dialog.title.trim();
      if (!trimmed || dialog.phase === 'submitting') return;

      const targetId = dialog.target.id;
      setDialog((prev) =>
        prev.kind === 'rename'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const updated = await updateConversation(targetId, { title: trimmed });
        setDialog({ kind: 'none' });
        onConversationUpdated?.(updated);
      } catch (err) {
        setDialog((prev) =>
          prev.kind === 'rename'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [dialog, onConversationUpdated],
  );

  const handleDeleteConfirm = useCallback(async () => {
    if (dialog.kind !== 'delete') return;
    if (dialog.phase === 'submitting') return;

    const removedId = dialog.target.id;
    setDialog((prev) =>
      prev.kind === 'delete'
        ? { ...prev, phase: 'submitting', error: null }
        : prev,
    );
    try {
      await deleteConversation(removedId);
      setDialog({ kind: 'none' });
      onConversationDeleted?.(removedId);
    } catch (err) {
      setDialog((prev) =>
        prev.kind === 'delete'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [dialog, onConversationDeleted]);

  return {
    rosterWidth,
    isResizing: resizePhase === 'resizing',
    handleResizePointerDown,
    popover,
    setFilterPopoverOpen,
    setRowMenuOpen,
    filterSpaceId,
    setFilterSpaceId,
    onlyPendingApprovals: filter.onlyPendingApprovals,
    toggleOnlyPendingApprovals,
    hasActiveFilter,
    resetFilters,
    searchOpen: filter.searchMode === 'open',
    searchQuery: filter.searchQuery,
    searchInputRef,
    toggleSearch,
    handleSearchChange,
    handleSearchCompositionStart,
    handleSearchCompositionEnd,
    groupedSpaces,
    dialog,
    setNewOpen,
    openRenameDialog,
    openDeleteDialog,
    closeDialog,
    updateCreateField,
    updateRenameTitle,
    handleCreateConversation,
    handleRenameSubmit,
    handleDeleteConfirm,
  };
}
