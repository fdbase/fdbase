import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ListFilter, MessageSquare, Plus, Search } from 'lucide-react';
import { updateConversation } from '../api/endpoints';
import type {
  AttentionDot, CommIdentityView, ConversationId, ConversationSummary, SpaceId, SpaceSummary, UpdateCheckResponse,
} from '../api/types';
import { SPACE_SWATCH_VARS, useSplitCard } from '../hooks/useSplitCard';
import { Popover } from '../primitives';
import { CommContactCard } from './CommContactCard';
import { CommContactsSection } from './CommContactsSection';
import { CommMessagesSection } from './CommMessagesSection';
import { CommParticipantsDialog } from './CommParticipantsDialog';
import { CommTopicsSection } from './CommTopicsSection';
import { SplitCardDialogs } from './SplitCardDialogs';
import { UpdateNeededCard } from './UpdateNeededCard';
import './split-card.css';
import './comm-hub.css';

const COMM_SUB_TABS = [
  { id: 'messages', label: '消息' },
  { id: 'topics', label: '话题' },
  { id: 'contacts', label: '联系人' },
] as const;
type CommSubTab = (typeof COMM_SUB_TABS)[number]['id'];

const isImeComposing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

export interface SplitCardProps {
  showRoster?: boolean;
  rosterCollapsed?: boolean;
  isLocalWorkspace?: boolean;
  spaces?: SpaceSummary[];
  conversations?: ConversationSummary[];
  hiddenConversationIds?: ReadonlySet<ConversationId>;
  attentionDots?: Record<string, AttentionDot>;
  selectedConversationId?: ConversationId | null;
  onSelectConversation?: (id: ConversationId) => void;
  onConversationCreated?: (conv: ConversationSummary) => void;
  onConversationUpdated?: (conv: ConversationSummary) => void;
  onConversationDeleted?: (id: ConversationId) => void;
  updateCheck?: UpdateCheckResponse | null;
  updateDismissed?: boolean;
  onDismissUpdate?: () => void;
  onOpenWhatsNew?: () => void;
  /** Controlled trigger for New Conversation dialog (e.g. from CommandPalette or empty state). */
  newDialogOpen?: boolean;
  onNewDialogOpenChange?: (open: boolean) => void;
  newDialogDefaultSpaceId?: SpaceId | null;
  /** Optional external filter space ID (e.g. when selecting a Space in CommandPalette). */
  filterSpaceId?: SpaceId | null;
  onFilterSpaceIdChange?: (spaceId: SpaceId | null) => void;
  /** Incrementing trigger to open & focus Roster search (e.g. from OS focus-search command). */
  searchFocusTrigger?: number;
  /** ADR-0008 unified AI Hub pinned sections rendered above the regular conversations list. */
  agentHubTop?: ReactNode;
  /** ADR-0008 unified AI Hub child-plugin sub-mode buttons rendered at sidebar footer. */
  agentHubFooter?: ReactNode;
  mainContent: ReactNode;
}

export function SplitCard({
  showRoster = true,
  rosterCollapsed = false,
  isLocalWorkspace = false,
  spaces = [],
  conversations = [],
  hiddenConversationIds,
  attentionDots,
  selectedConversationId = null,
  onSelectConversation,
  onConversationCreated,
  onConversationUpdated,
  onConversationDeleted,
  updateCheck = null,
  updateDismissed = false,
  onDismissUpdate,
  onOpenWhatsNew,
  newDialogOpen,
  onNewDialogOpenChange,
  newDialogDefaultSpaceId = null,
  filterSpaceId: controlledFilterSpaceId,
  onFilterSpaceIdChange,
  searchFocusTrigger = 0,
  agentHubTop,
  agentHubFooter,
  mainContent,
}: SplitCardProps) {
  const [commTab, setCommTab] = useState<CommSubTab>('messages');
  const [convOverrides, setConvOverrides] = useState<Record<string, Partial<ConversationSummary>>>({});
  const [participantsTarget, setParticipantsTarget] = useState<ConversationSummary | null>(null);
  const [selectedIdentity, setSelectedIdentity] = useState<CommIdentityView | null>(null);
  const [spaceIdentities, setSpaceIdentities] = useState<CommIdentityView[]>([]);
  const [contactsRefreshSeq, setContactsRefreshSeq] = useState(0);

  const mergedConversations = useMemo(() => {
    if (Object.keys(convOverrides).length === 0) return conversations;
    return conversations.map((c) => (convOverrides[c.id] ? { ...c, ...convOverrides[c.id] } : c));
  }, [convOverrides, conversations]);

  const regularConversations = useMemo(
    () =>
      hiddenConversationIds && hiddenConversationIds.size > 0
        ? mergedConversations.filter((c) => !hiddenConversationIds.has(c.id))
        : mergedConversations,
    [mergedConversations, hiddenConversationIds],
  );
  const {
    rosterWidth,
    isResizing,
    handleResizePointerDown,
    popover,
    setFilterPopoverOpen,
    setRowMenuOpen,
    filterSpaceId,
    setFilterSpaceId,
    onlyPendingApprovals,
    toggleOnlyPendingApprovals,
    hasActiveFilter,
    resetFilters,
    searchOpen,
    searchQuery,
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
  } = useSplitCard({
    spaces,
    conversations: regularConversations,
    onConversationCreated,
    onConversationUpdated,
    onConversationDeleted,
    newDialogOpen,
    onNewDialogOpenChange,
    newDialogDefaultSpaceId,
    controlledFilterSpaceId,
    onFilterSpaceIdChange,
  });

  const lastSearchTriggerRef = useRef(searchFocusTrigger);
  useEffect(() => {
    if (searchFocusTrigger === lastSearchTriggerRef.current) return;
    lastSearchTriggerRef.current = searchFocusTrigger;
    if (!searchOpen) {
      toggleSearch();
    } else {
      searchInputRef.current?.focus();
    }
  }, [searchFocusTrigger, searchInputRef, searchOpen, toggleSearch]);

  const activeCommSpaceId = useMemo<SpaceId | null>(() => {
    if (filterSpaceId) return filterSpaceId;
    const matched = selectedConversationId ? conversations.find((c) => c.id === selectedConversationId) : null;
    return matched?.space_id ?? spaces.find((s) => s.is_default)?.id ?? spaces[0]?.id ?? null;
  }, [conversations, filterSpaceId, selectedConversationId, spaces]);

  const patchConvFlag = useCallback(
    async (conv: ConversationSummary, patch: Partial<ConversationSummary>) => {
      setConvOverrides((prev) => ({ ...prev, [conv.id]: { ...prev[conv.id], ...patch } }));
      try {
        const updated = await updateConversation(conv.id, patch);
        setConvOverrides((prev) => ({ ...prev, [conv.id]: updated }));
        onConversationUpdated?.(updated);
      } catch {
        setConvOverrides((prev) => {
          const next = { ...prev };
          delete next[conv.id];
          return next;
        });
      }
    },
    [onConversationUpdated],
  );

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      toggleSearch();
    }
  };

  const renderRoster = showRoster && !rosterCollapsed;

  return (
    <div className={`split-card${isResizing ? ' col-resizing' : ''}`}>
      {renderRoster ? (
        <>
          <aside
            className="roster-column"
            style={{ width: `${rosterWidth}px` }}
            aria-label="沟通导航"
          >
            <div className="roster-header">
              <div className="roster-title-row">
                <MessageSquare
                  size={16}
                  strokeWidth={1.75}
                  className="roster-title-icon"
                  aria-hidden="true"
                />
                <h1 className="roster-title">沟通</h1>
              </div>
              <div className="roster-actions">
                <Popover.Root
                  open={popover.kind === 'filter'}
                  onOpenChange={setFilterPopoverOpen}
                >
                  <Popover.Trigger
                    className={`roster-circle-btn${hasActiveFilter ? ' is-active' : ''}`}
                    aria-label="筛选对话"
                    aria-pressed={hasActiveFilter}
                    title="筛选空间或待审批"
                  >
                    <ListFilter size={15} strokeWidth={1.75} />
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner
                      side="bottom"
                      align="end"
                      sideOffset={8}
                    >
                      <Popover.Popup className="roster-filter-popover">
                        <div className="roster-filter-section-label">
                          按空间筛选
                        </div>
                        <button
                          type="button"
                          className={`roster-filter-option${filterSpaceId === null ? ' is-selected' : ''}`}
                          onClick={() => setFilterSpaceId(null)}
                        >
                          <span>全部空间</span>
                          {filterSpaceId === null ? (
                            <Check size={13} strokeWidth={2} />
                          ) : null}
                        </button>
                        {spaces.map((space, idx) => {
                          const selected = filterSpaceId === space.id;
                          const swatch =
                            SPACE_SWATCH_VARS[idx % SPACE_SWATCH_VARS.length];
                          return (
                            <button
                              key={space.id}
                              type="button"
                              className={`roster-filter-option${selected ? ' is-selected' : ''}`}
                              onClick={() => setFilterSpaceId(space.id)}
                            >
                              <span className="roster-filter-option-left">
                                <span
                                  className="roster-space-swatch"
                                  style={{
                                    backgroundColor: `var(${swatch})`,
                                  }}
                                  aria-hidden="true"
                                />
                                <span className="roster-filter-option-name">
                                  {space.name}
                                </span>
                              </span>
                              {selected ? (
                                <Check size={13} strokeWidth={2} />
                              ) : null}
                            </button>
                          );
                        })}

                        <div className="roster-filter-divider" />

                        <button
                          type="button"
                          className={`roster-filter-option${onlyPendingApprovals ? ' is-selected' : ''}`}
                          onClick={toggleOnlyPendingApprovals}
                        >
                          <span className="roster-filter-option-left">
                            <span
                              className="notification-dot needs-you"
                              aria-hidden="true"
                            />
                            <span>仅看待审批</span>
                          </span>
                          {onlyPendingApprovals ? (
                            <Check size={13} strokeWidth={2} />
                          ) : null}
                        </button>

                        {hasActiveFilter ? (
                          <button
                            type="button"
                            className="roster-filter-reset"
                            onClick={resetFilters}
                          >
                            清除筛选
                          </button>
                        ) : null}
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>

                <button
                  type="button"
                  className={`roster-circle-btn${searchOpen ? ' is-active' : ''}`}
                  onClick={toggleSearch}
                  aria-label="搜索对话"
                  aria-pressed={searchOpen}
                  title="搜索对话"
                >
                  <Search size={15} strokeWidth={1.75} />
                </button>

                <button
                  type="button"
                  className="roster-circle-btn"
                  onClick={() => setNewOpen(true)}
                  aria-label="新建对话"
                  title="新建对话"
                >
                  <Plus size={15} strokeWidth={1.75} />
                </button>
              </div>
            </div>

            <div className="comm-subnav" role="tablist" aria-label="沟通二级导航">
              {COMM_SUB_TABS.map((tab) => (
                <button
                  key={tab.id} type="button" role="tab" aria-selected={commTab === tab.id}
                  className={`comm-subnav-tab${commTab === tab.id ? ' is-active' : ''}`}
                  data-comm-subtab={tab.id}
                  onClick={() => { setCommTab(tab.id); if (tab.id !== 'contacts') setSelectedIdentity(null); }}
                >{tab.label}</button>
              ))}
            </div>

            {searchOpen ? (
              <div className="roster-search-wrap">
                <input
                  ref={searchInputRef}
                  type="search"
                  className="roster-search-input"
                  value={searchQuery}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  onCompositionStart={handleSearchCompositionStart}
                  onCompositionEnd={(e) =>
                    handleSearchCompositionEnd(e.currentTarget.value)
                  }
                  onKeyDown={handleSearchKeyDown}
                  placeholder="搜索标题、摘要或空间…"
                />
              </div>
            ) : null}

            <div className="roster-scroll">
              {commTab === 'messages' ? (
                <>
                  {agentHubTop}
                  {updateCheck?.update_available && !updateDismissed && onOpenWhatsNew ? (
                    <div className="roster-update-slot">
                      <UpdateNeededCard updateCheck={updateCheck} onOpenWhatsNew={onOpenWhatsNew} onDismiss={onDismissUpdate} />
                    </div>
                  ) : null}
                  <CommMessagesSection
                    groupedSpaces={groupedSpaces} totalRegularCount={regularConversations.length}
                    isLocalWorkspace={isLocalWorkspace} selectedConversationId={selectedConversationId}
                    attentionDots={attentionDots} popover={popover} onSetRowMenuOpen={setRowMenuOpen}
                    onSelectConversation={onSelectConversation}
                    onTogglePinned={(c) => void patchConvFlag(c, { pinned: !c.pinned })}
                    onToggleFolded={(c) => void patchConvFlag(c, { muted_folded: !c.muted_folded, ...(!c.muted_folded ? { pinned: false } : {}) })}
                    onManageParticipants={setParticipantsTarget} onRenameConversation={openRenameDialog} onDeleteConversation={openDeleteDialog}
                  />
                </>
              ) : commTab === 'topics' ? (
                <CommTopicsSection
                  spaces={spaces} conversations={mergedConversations} filterSpaceId={filterSpaceId}
                  searchQuery={searchQuery} selectedConversationId={selectedConversationId}
                  onSelectConversation={onSelectConversation} onTopicCreated={onConversationCreated} onManageParticipants={setParticipantsTarget}
                />
              ) : (
                <CommContactsSection
                  spaceId={activeCommSpaceId} searchQuery={searchQuery} selectedIdentityId={selectedIdentity?.id ?? null}
                  refreshSeq={contactsRefreshSeq} onSelectIdentity={setSelectedIdentity} onIdentitiesLoaded={setSpaceIdentities}
                />
              )}
            </div>
            {agentHubFooter}
          </aside>

          <div role="separator" aria-orientation="vertical" aria-label="调整会话列表宽度" className={`roster-resize-handle${isResizing ? ' col-resizing' : ''}`} onPointerDown={handleResizePointerDown} />
        </>
      ) : null}

      <main className="main-canvas-column">{mainContent}</main>

      {renderRoster && commTab === 'contacts' && selectedIdentity ? (
        <CommContactCard
          identity={selectedIdentity} allIdentities={spaceIdentities} onClose={() => setSelectedIdentity(null)}
          onIdentityUpdated={(u) => { setSelectedIdentity(u); setSpaceIdentities((p) => p.map((i) => (i.id === u.id ? u : i))); }}
          onIdentityMerged={(m, removedId) => {
            setSelectedIdentity(m);
            setSpaceIdentities((p) => p.filter((i) => i.id !== removedId).map((i) => (i.id === m.id ? m : i)));
            setContactsRefreshSeq((p) => p + 1);
          }}
          onStartDirectMessage={(created) => {
            setSelectedIdentity(null); setCommTab('messages'); onConversationCreated?.(created); onSelectConversation?.(created.id);
          }}
        />
      ) : null}
      <CommParticipantsDialog conversation={participantsTarget} onClose={() => setParticipantsTarget(null)} />

      <SplitCardDialogs
        dialog={dialog}
        spaces={spaces}
        setNewOpen={setNewOpen}
        closeDialog={closeDialog}
        updateCreateField={updateCreateField}
        updateRenameTitle={updateRenameTitle}
        handleCreateConversation={handleCreateConversation}
        handleRenameSubmit={handleRenameSubmit}
        handleDeleteConfirm={handleDeleteConfirm}
      />
    </div>
  );
}
