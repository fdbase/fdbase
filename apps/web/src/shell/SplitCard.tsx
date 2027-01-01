import { useEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react';
import {
  Check,
  Folder,
  Laptop,
  ListFilter,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { normalizeAgentDot } from '../api/agentHub';
import type {
  AttentionDot,
  ConversationId,
  ConversationSummary,
  SpaceId,
  SpaceSummary,
  UpdateCheckResponse,
} from '../api/types';
import { SPACE_SWATCH_VARS, useSplitCard } from '../hooks/useSplitCard';
import { Popover } from '../primitives';
import { stripMarkdownPreview } from '../views/chat/approvalCopy';
import { DotMatrixAvatar } from './DotMatrixAvatar';
import { SplitCardDialogs } from './SplitCardDialogs';
import { UpdateNeededCard } from './UpdateNeededCard';
import './split-card.css';

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function formatRosterTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}-${dd}`;
}

type RowDotKind = 'needs-you' | 'failed' | 'unread';

function resolveRowDot(
  conv: ConversationSummary,
  attentionDot?: AttentionDot,
): RowDotKind | null {
  const serverDot = normalizeAgentDot(conv.attention_dot);
  if (
    serverDot === 'needs_you' ||
    conv.pending_approval_count > 0 ||
    attentionDot === 'pending_approval'
  ) {
    return 'needs-you';
  }
  if (serverDot === 'failed' || attentionDot === 'failed') {
    return 'failed';
  }
  if (serverDot === 'unread' || attentionDot === 'unread') {
    return 'unread';
  }
  return null;
}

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
  const regularConversations = useMemo(
    () =>
      hiddenConversationIds && hiddenConversationIds.size > 0
        ? conversations.filter((c) => !hiddenConversationIds.has(c.id))
        : conversations,
    [conversations, hiddenConversationIds],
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
            aria-label="AI 中枢导航"
          >
            <div className="roster-header">
              <div className="roster-title-row">
                <MessageSquare
                  size={16}
                  strokeWidth={1.75}
                  className="roster-title-icon"
                  aria-hidden="true"
                />
                <h1 className="roster-title">AI 中枢</h1>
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
              {agentHubTop}

              {updateCheck?.update_available &&
              !updateDismissed &&
              onOpenWhatsNew ? (
                <div className="roster-update-slot">
                  <UpdateNeededCard
                    updateCheck={updateCheck}
                    onOpenWhatsNew={onOpenWhatsNew}
                    onDismiss={onDismissUpdate}
                  />
                </div>
              ) : null}

              {groupedSpaces.length === 0 ? (
                <div className="roster-empty">
                  {regularConversations.length === 0
                    ? '暂无普通对话，点击右上角 + 新建'
                    : '没有匹配的对话'}
                </div>
              ) : (
                groupedSpaces.map((group) => (
                  <section key={group.id} className="roster-group">
                    <div className="roster-group-header">
                      <span className="roster-group-label">
                        {isLocalWorkspace ? (
                          <Laptop
                            size={13}
                            strokeWidth={1.75}
                            className="roster-group-icon"
                            aria-hidden="true"
                          />
                        ) : (
                          <Folder
                            size={13}
                            strokeWidth={1.75}
                            className="roster-group-icon"
                            aria-hidden="true"
                          />
                        )}
                        <span className="roster-group-name">{group.name}</span>
                      </span>
                    </div>

                    {group.items.map((conv) => {
                      const isSelected = conv.id === selectedConversationId;
                      const timeLabel = formatRosterTime(
                        conv.last_message_at ?? conv.updated_at,
                      );
                      const rowDot = resolveRowDot(
                        conv,
                        attentionDots?.[conv.id],
                      );
                      const rowMenuOpen =
                        popover.kind === 'row_menu' &&
                        popover.conversationId === conv.id;

                      return (
                        <div
                          key={conv.id}
                          className={`roster-item-wrap${isSelected ? ' is-selected' : ''}`}
                        >
                          <button
                            type="button"
                            className="roster-item"
                            onClick={() => onSelectConversation?.(conv.id)}
                            aria-current={isSelected ? 'true' : undefined}
                          >
                            <DotMatrixAvatar
                              seed={conv.agent_name || conv.title || conv.id}
                              size="md"
                            />

                            <span className="roster-item-body">
                              <span className="roster-item-top">
                                <span className="roster-item-title">
                                  {conv.title || '未命名对话'}
                                </span>
                                {timeLabel ? (
                                  <span className="roster-item-time tabular-nums">
                                    {timeLabel}
                                  </span>
                                ) : null}
                              </span>

                              <span className="roster-item-summary">
                                {stripMarkdownPreview(
                                  conv.last_message_preview,
                                ) || '等待输入消息…'}
                              </span>
                            </span>

                            {rowDot ? (
                              <span
                                className="roster-item-trail"
                                aria-hidden="true"
                              >
                                <span
                                  className={`notification-dot ${rowDot}`}
                                />
                              </span>
                            ) : null}
                          </button>

                          <Popover.Root
                            open={rowMenuOpen}
                            onOpenChange={(open) =>
                              setRowMenuOpen(conv.id, open)
                            }
                          >
                            <Popover.Trigger
                              className="roster-item-more-btn"
                              aria-label={`${conv.title || '对话'} 更多操作`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <MoreHorizontal size={14} strokeWidth={1.75} />
                            </Popover.Trigger>
                            <Popover.Portal>
                              <Popover.Positioner
                                side="bottom"
                                align="end"
                                sideOffset={4}
                              >
                                <Popover.Popup className="roster-row-menu">
                                  <button
                                    type="button"
                                    className="roster-row-menu-item"
                                    onClick={() => openRenameDialog(conv)}
                                  >
                                    <Pencil size={13} strokeWidth={1.75} />
                                    <span>重命名</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="roster-row-menu-item is-danger"
                                    onClick={() => openDeleteDialog(conv)}
                                  >
                                    <Trash2 size={13} strokeWidth={1.75} />
                                    <span>删除对话</span>
                                  </button>
                                </Popover.Popup>
                              </Popover.Positioner>
                            </Popover.Portal>
                          </Popover.Root>
                        </div>
                      );
                    })}
                  </section>
                ))
              )}
            </div>
            {agentHubFooter}
          </aside>

          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整会话列表宽度"
            className={`roster-resize-handle${isResizing ? ' col-resizing' : ''}`}
            onPointerDown={handleResizePointerDown}
          />
        </>
      ) : null}

      <main className="main-canvas-column">{mainContent}</main>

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
