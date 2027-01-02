import { isValidElement, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Hash, MessageSquarePlus, Plus, Search, UserPlus, Users, X } from 'lucide-react';
import { updateConversation } from '../api/endpoints';
import type {
  AttentionDot, CommIdentityView, ConversationId, ConversationSummary, SpaceId, SpaceSummary, UpdateCheckResponse,
} from '../api/types';
import { useSplitCard } from '../hooks/useSplitCard';
import { Popover } from '../primitives';
import {
  AgentHubSidebarFooter, AgentHubSidebarTop,
  type AgentHubSidebarFooterProps, type AgentHubSidebarTopProps,
} from './AgentHubSidebarSections';
import { CommContactCard } from './CommContactCard';
import { CommContactsSection } from './CommContactsSection';
import type { CommListTab, CommRailTab, UnifiedContactItem } from './commContactsTypes';
import { CommGroupDialog } from './CommGroupDialog';
import { CommIconRail } from './CommIconRail';
import { CommMessagesSection } from './CommMessagesSection';
import { CommParticipantsDialog } from './CommParticipantsDialog';
import { CommTopicsSection } from './CommTopicsSection';
import { SplitCardDialogs } from './SplitCardDialogs';
import { UpdateNeededCard } from './UpdateNeededCard';
import './split-card.css';
import './comm-hub.css';

type CommOverlay = 'none' | 'plus_menu' | 'create_group' | 'create_topic' | 'create_contact';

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
  const hubTop = isValidElement(agentHubTop) && agentHubTop.type === AgentHubSidebarTop ? (agentHubTop.props as AgentHubSidebarTopProps) : null;
  const hubFooter = isValidElement(agentHubFooter) && agentHubFooter.type === AgentHubSidebarFooter ? (agentHubFooter.props as AgentHubSidebarFooterProps) : null;
  const [commTab, setCommTab] = useState<CommListTab>('messages');
  const [localUtilityRail, setLocalUtilityRail] = useState<'none' | 'needs_you' | 'workflows'>('none');
  const [commOverlay, setCommOverlay] = useState<CommOverlay>('none');
  const [convOverrides, setConvOverrides] = useState<Record<string, Partial<ConversationSummary>>>({});
  const [participantsTarget, setParticipantsTarget] = useState<ConversationSummary | null>(null);
  const [selectedContact, setSelectedContact] = useState<UnifiedContactItem | null>(null);
  const [spaceIdentities, setSpaceIdentities] = useState<CommIdentityView[]>([]);
  const [contactsRefreshSeq, setContactsRefreshSeq] = useState(0);
  const [searchValue, setSearchValue] = useState('');
  const [effectiveSearch, setEffectiveSearch] = useState('');
  const searchComposingRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (hubFooter?.roleDrawerOpen) {
      setCommTab('contacts'); setLocalUtilityRail('none'); hubFooter.onToggleRoleDrawer();
    }
  }, [hubFooter]);

  const mergedConversations = useMemo(() => {
    if (Object.keys(convOverrides).length === 0) return conversations;
    return conversations.map((c) => (convOverrides[c.id] ? { ...c, ...convOverrides[c.id] } : c));
  }, [convOverrides, conversations]);
  const {
    rosterWidth,
    isResizing,
    handleResizePointerDown,
    popover,
    setRowMenuOpen,
    filterSpaceId,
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
    conversations: mergedConversations,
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
    searchInputRef.current?.focus();
  }, [searchFocusTrigger]);

  const activeCommSpaceId = useMemo<SpaceId | null>(() => {
    if (filterSpaceId) return filterSpaceId;
    const matched = selectedConversationId ? mergedConversations.find((c) => c.id === selectedConversationId) : null;
    return matched?.space_id ?? spaces.find((s) => s.is_default)?.id ?? spaces[0]?.id ?? null;
  }, [filterSpaceId, mergedConversations, selectedConversationId, spaces]);

  const filteredConversations = useMemo(() => {
    const q = effectiveSearch.trim().toLowerCase();
    return mergedConversations.filter((c) => {
      if (filterSpaceId && c.space_id !== filterSpaceId) return false;
      return !q || `${c.title} ${c.last_message_preview} ${c.agent_name} ${c.topic_slug ?? ''}`.toLowerCase().includes(q);
    });
  }, [effectiveSearch, filterSpaceId, mergedConversations]);

  const activeRail = useMemo<CommRailTab>(() => {
    if (hubTop) {
      if (hubTop.hubMode === 'needs_you') return 'needs_you';
      if (hubFooter?.workflowsActive || hubTop.hubMode === 'workflows') return 'workflows';
      return commTab;
    }
    return localUtilityRail !== 'none' ? localUtilityRail : commTab;
  }, [commTab, hubFooter?.workflowsActive, hubTop, localUtilityRail]);

  const exitUtilityMode = useCallback(() => {
    setLocalUtilityRail('none');
    if (hubFooter?.workflowsActive) { hubFooter.onToggleWorkflows(); return; }
    if (hubTop?.hubMode === 'needs_you') {
      const targetId = selectedConversationId ?? mergedConversations[0]?.id ?? null;
      if (targetId && onSelectConversation) onSelectConversation(targetId);
      else hubTop.onOpenSupervisor();
    }
  }, [hubFooter, hubTop, mergedConversations, onSelectConversation, selectedConversationId]);

  const handleSelectListTab = useCallback((tab: CommListTab) => {
    setCommTab(tab);
    if (tab !== 'contacts') setSelectedContact(null);
    exitUtilityMode();
  }, [exitUtilityMode]);

  const handleOpenNeedsYou = useCallback(() => {
    setSelectedContact(null);
    if (hubTop) hubTop.onOpenNeedsYou();
    else setLocalUtilityRail((p) => (p === 'needs_you' ? 'none' : 'needs_you'));
  }, [hubTop]);

  const handleToggleWorkflows = useCallback(() => {
    setSelectedContact(null);
    if (hubFooter) hubFooter.onToggleWorkflows();
    else setLocalUtilityRail((p) => (p === 'workflows' ? 'none' : 'workflows'));
  }, [hubFooter]);

  void isLocalWorkspace; void hiddenConversationIds;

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
    if (event.key === 'Escape' && searchValue) {
      event.preventDefault();
      setSearchValue('');
      setEffectiveSearch('');
    }
  };

  const renderRoster = showRoster && !rosterCollapsed;
  const showContactsStage = renderRoster && activeRail === 'contacts';

  return (
    <div className={`split-card${isResizing ? ' col-resizing' : ''}`}>
      {renderRoster ? (
        <>
          <CommIconRail
            activeRail={activeRail} needsYouCount={hubTop?.needsYouCount ?? 0}
            showWorkflows={hubFooter ? hubFooter.workflowsEnabled : true}
            onSelectListTab={handleSelectListTab} onOpenNeedsYou={handleOpenNeedsYou} onToggleWorkflows={handleToggleWorkflows}
          />
          <aside className="roster-column" style={{ width: `${rosterWidth}px` }} aria-label="沟通列表">
            <div className="wechat-list-header" data-wechat-list-header="">
              <div className="wechat-search-box">
                <Search size={14} strokeWidth={1.75} className="wechat-search-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef} type="search" className="wechat-search-input" value={searchValue}
                  onChange={(e) => { const v = e.target.value; setSearchValue(v); if (!searchComposingRef.current) setEffectiveSearch(v); }}
                  onCompositionStart={() => { searchComposingRef.current = true; }}
                  onCompositionEnd={(e) => { searchComposingRef.current = false; setEffectiveSearch(e.currentTarget.value); }}
                  onKeyDown={handleSearchKeyDown} placeholder="搜索" aria-label="搜索消息、联系人或话题"
                />
                {searchValue ? (
                  <button type="button" className="wechat-search-clear" aria-label="清除搜索" onClick={() => { setSearchValue(''); setEffectiveSearch(''); searchInputRef.current?.focus(); }}>
                    <X size={12} strokeWidth={2} />
                  </button>
                ) : null}
              </div>

              <Popover.Root open={commOverlay === 'plus_menu'} onOpenChange={(o) => setCommOverlay((p) => (o ? 'plus_menu' : p === 'plus_menu' ? 'none' : p))}>
                <Popover.Trigger className={`wechat-plus-btn${commOverlay === 'plus_menu' ? ' is-active' : ''}`} aria-label="新建沟通、群聊、话题或联系人" title="新建" data-wechat-plus-btn="">
                  <Plus size={16} strokeWidth={1.85} />
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="bottom" align="end" sideOffset={6}>
                    <Popover.Popup className="roster-row-menu wechat-plus-menu" data-wechat-plus-menu="">
                      <button type="button" className="roster-row-menu-item" data-wechat-action="new-chat" onClick={() => { setCommOverlay('none'); setNewOpen(true); }}><MessageSquarePlus size={14} strokeWidth={1.75} /><span>新建沟通</span></button>
                      <button type="button" className="roster-row-menu-item" data-wechat-action="new-group" onClick={() => setCommOverlay('create_group')}><Users size={14} strokeWidth={1.75} /><span>建群</span></button>
                      <button type="button" className="roster-row-menu-item" data-wechat-action="new-topic" onClick={() => { setCommTab('topics'); setSelectedContact(null); setCommOverlay('create_topic'); }}><Hash size={14} strokeWidth={1.75} /><span>建话题</span></button>
                      <button type="button" className="roster-row-menu-item" data-wechat-action="new-contact" onClick={() => { setCommTab('contacts'); setCommOverlay('create_contact'); }}><UserPlus size={14} strokeWidth={1.75} /><span>加联系人</span></button>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            </div>

            <div className="roster-scroll wechat-list-scroll">
              {commTab === 'messages' ? (
                <>
                  {updateCheck?.update_available && !updateDismissed && onOpenWhatsNew ? (
                    <div className="roster-update-slot">
                      <UpdateNeededCard updateCheck={updateCheck} onOpenWhatsNew={onOpenWhatsNew} onDismiss={onDismissUpdate} />
                    </div>
                  ) : null}
                  <CommMessagesSection
                    conversations={filteredConversations} totalCount={mergedConversations.length}
                    selectedConversationId={selectedConversationId} attentionDots={attentionDots}
                    popover={popover} onSetRowMenuOpen={setRowMenuOpen}
                    onSelectConversation={(id) => { setLocalUtilityRail('none'); onSelectConversation?.(id); }}
                    onTogglePinned={(c) => void patchConvFlag(c, { pinned: !(c.pinned === true || (c.pinned === undefined && c.conversation_kind === 'supervisor')) })}
                    onToggleFolded={(c) => void patchConvFlag(c, { muted_folded: !c.muted_folded, ...(!c.muted_folded ? { pinned: false } : {}) })}
                    onManageParticipants={setParticipantsTarget} onRenameConversation={openRenameDialog} onDeleteConversation={openDeleteDialog}
                  />
                </>
              ) : commTab === 'topics' ? (
                <CommTopicsSection
                  spaces={spaces} conversations={mergedConversations} filterSpaceId={filterSpaceId}
                  searchQuery={effectiveSearch} selectedConversationId={selectedConversationId}
                  createDialogOpen={commOverlay === 'create_topic'} onCreateDialogOpenChange={(o) => setCommOverlay(o ? 'create_topic' : 'none')}
                  onSelectConversation={(id) => { setLocalUtilityRail('none'); onSelectConversation?.(id); }}
                  onTopicCreated={onConversationCreated} onManageParticipants={setParticipantsTarget}
                />
              ) : (
                <CommContactsSection
                  spaceId={activeCommSpaceId} searchQuery={effectiveSearch} selectedContactId={selectedContact?.id ?? null}
                  supervisorConversationId={hubTop?.supervisorConversationId ?? null} botsEnabled={hubFooter ? hubFooter.botsEnabled : true}
                  refreshSeq={contactsRefreshSeq} createDialogOpen={commOverlay === 'create_contact'}
                  onCreateDialogOpenChange={(o) => setCommOverlay(o ? 'create_contact' : 'none')}
                  onSelectContact={(c) => { setSelectedContact(c); setLocalUtilityRail('none'); }} onIdentitiesLoaded={setSpaceIdentities}
                />
              )}
            </div>
          </aside>

          <div role="separator" aria-orientation="vertical" aria-label="调整会话列表宽度" className={`roster-resize-handle${isResizing ? ' col-resizing' : ''}`} onPointerDown={handleResizePointerDown} />
        </>
      ) : null}

      <main className="main-canvas-column">
        {showContactsStage ? (
          selectedContact ? (
            <CommContactCard
              contact={selectedContact} spaceId={activeCommSpaceId} allIdentities={spaceIdentities}
              onIdentityUpdated={(u) => {
                setSelectedContact({ kind: 'identity', id: u.id, displayName: u.display_name, bio: u.bio?.trim() || '', identity: u });
                setSpaceIdentities((p) => p.map((i) => (i.id === u.id ? u : i)));
              }}
              onIdentityMerged={(m, removedId) => {
                setSelectedContact({ kind: 'identity', id: m.id, displayName: m.display_name, bio: m.bio?.trim() || '', identity: m });
                setSpaceIdentities((p) => p.filter((i) => i.id !== removedId).map((i) => (i.id === m.id ? m : i)));
                setContactsRefreshSeq((p) => p + 1);
              }}
              onStartDirectMessage={(created) => {
                setSelectedContact(null); setCommTab('messages'); setLocalUtilityRail('none');
                onConversationCreated?.(created); onSelectConversation?.(created.id);
              }}
              onOpenSupervisor={() => {
                setSelectedContact(null); setCommTab('messages'); setLocalUtilityRail('none');
                if (hubTop) hubTop.onOpenSupervisor();
                else { const sup = mergedConversations.find((c) => c.conversation_kind === 'supervisor'); if (sup) onSelectConversation?.(sup.id); }
              }}
            />
          ) : (
            <div className="wechat-contact-empty" data-comm-contact-empty="">
              <Users size={36} strokeWidth={1.35} className="wechat-contact-empty-icon" aria-hidden="true" />
              <p className="wechat-contact-empty-text">选择左侧联系人查看名片</p>
            </div>
          )
        ) : mainContent}
      </main>

      <CommGroupDialog
        open={commOverlay === 'create_group'} spaces={spaces} defaultSpaceId={activeCommSpaceId ?? spaces[0]?.id ?? ''}
        onOpenChange={(o) => setCommOverlay(o ? 'create_group' : 'none')}
        onCreated={(created) => { setCommTab('messages'); onConversationCreated?.(created); onSelectConversation?.(created.id); setParticipantsTarget(created); }}
      />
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
