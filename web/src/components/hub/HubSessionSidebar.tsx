import { Check, Globe, Pencil, Pin, Plus, Search, Trash2, Upload, Users, X } from "lucide-react";
import { useRef } from "react";

import { ChannelLogo, hasBuiltinLogo } from "@/components/ProviderLogo";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { SearchRadarIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";

import type { ChatListItem, InboxSourceFilter } from "./hub-types";
import { formatCompactTimestamp, getSessionStatusTone, getStatusTranslationKey } from "./hub-utils";

export interface HubSessionSidebarProps {
  showHeaderBar?: boolean;
  hideTitle?: boolean;
  selectedSpaceSlug: string;
  spaceOptions: ReadonlyArray<ToneSelectOption>;
  inboxQuery: string;
  inboxFilter: InboxSourceFilter;
  inboxFilterOptions: ReadonlyArray<ToneSegmentedOption<InboxSourceFilter>>;
  loadingList: boolean;
  chatListCount: number;
  pinnedChats: ReadonlyArray<ChatListItem>;
  recentChats: ReadonlyArray<ChatListItem>;
  activeChatId: string | null;
  renamingId: string | null;
  renameDraft: string;
  onSelectSpaceChange: (slug: string) => void;
  onInboxQueryChange: (q: string) => void;
  onInboxFilterChange: (filter: InboxSourceFilter) => void;
  onOpenImport: () => void;
  onStartNewChat: () => void;
  onSelectChat: (item: ChatListItem) => void;
  onTogglePin: (item: ChatListItem) => void;
  onStartRename: (item: ChatListItem) => void;
  onRenameDraftChange: (draft: string) => void;
  onCancelRename: () => void;
  onCommitRename: (item: ChatListItem) => void;
  onRequestDelete: (item: ChatListItem) => void;
}

export function HubSessionSidebar({
  showHeaderBar = true,
  hideTitle = false,
  selectedSpaceSlug,
  spaceOptions,
  inboxQuery,
  inboxFilter,
  inboxFilterOptions,
  loadingList,
  chatListCount,
  pinnedChats,
  recentChats,
  activeChatId,
  renamingId,
  renameDraft,
  onSelectSpaceChange,
  onInboxQueryChange,
  onInboxFilterChange,
  onOpenImport,
  onStartNewChat,
  onSelectChat,
  onTogglePin,
  onStartRename,
  onRenameDraftChange,
  onCancelRename,
  onCommitRename,
  onRequestDelete,
}: HubSessionSidebarProps) {
  const { toneLocale, t } = useI18n();
  const renameSkipBlurRef = useRef(false);
  const hasInboxFilter = inboxQuery.trim().length > 0 || inboxFilter !== "all";
  const totalFiltered = pinnedChats.length + recentChats.length;

  const renderStatusLabel = (status: string): string => {
    const key = getStatusTranslationKey(status);
    return key ? t(key) : status;
  };

  return (
    <>
      {showHeaderBar && (
        <div
          className={toneCn(
            "flex items-center gap-2 border-b border-[var(--tone-border-subtle)] px-3 py-2.5",
            hideTitle ? "justify-end" : "justify-between",
          )}
        >
          {!hideTitle && (
            <span className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
              {t("hub.recentTasks")}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1">
            <ToneButton
              variant="ghost"
              size="icon-sm"
              className="tone-touch-target"
              onClick={onOpenImport}
              aria-label={t("hub.inbox.importBtn")}
            >
              <Upload
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="xs"
              className="tone-touch-target min-h-10 md:min-h-0"
              onClick={onStartNewChat}
            >
              <Plus
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("hub.newConversation")}
            </ToneButton>
          </div>
        </div>
      )}

      <div className="space-y-2 border-b border-[var(--tone-border-subtle)] px-3 py-2.5">
        <div className="md:hidden">
          <ToneSelect
            size="sm"
            value={selectedSpaceSlug}
            onValueChange={onSelectSpaceChange}
            options={spaceOptions}
            placeholder={t("hub.selectSpace")}
            aria-label={t("hub.selectSpace")}
            disabled={spaceOptions.length === 0}
          />
        </div>
        <ToneInput
          size="sm"
          clearable
          value={inboxQuery}
          onChange={(e) => onInboxQueryChange(e.target.value)}
          onClear={() => onInboxQueryChange("")}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Escape" && inboxQuery) {
              e.preventDefault();
              onInboxQueryChange("");
            }
          }}
          placeholder={t("hub.searchInbox")}
          aria-label={t("hub.searchInbox")}
          leadingIcon={
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
        />
        <ToneSegmentedControl
          aria-label={t("hub.inbox.filter.all")}
          size="sm"
          options={inboxFilterOptions}
          value={inboxFilter}
          onChange={onInboxFilterChange}
          className="w-full"
        />
      </div>

      <ToneScrollArea className="min-h-0 flex-1" viewportClassName="p-2 pb-4 lg:pb-2">
        {loadingList && chatListCount === 0 ? (
          <div className="space-y-2.5 p-2">
            {[0, 1, 2, 3, 4].map((idx) => (
              <ToneSkeleton key={idx} className="h-9 w-full" />
            ))}
          </div>
        ) : totalFiltered === 0 ? (
          <div className="px-3 pt-6 pb-4">
            <ToneEmptyState
              compact
              illustration={
                hasInboxFilter ? <SearchRadarIllustration size="sm" animated /> : "inbox"
              }
              title={hasInboxFilter ? t("hub.inbox.emptyFiltered") : t("hub.inbox.empty")}
              action={
                hasInboxFilter ? (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      onInboxQueryChange("");
                      onInboxFilterChange("all");
                    }}
                  >
                    {t("hub.inbox.resetFilters")}
                  </ToneButton>
                ) : undefined
              }
              className="border-0 bg-transparent"
            />
          </div>
        ) : (
          <div className="w-full min-w-0 space-y-3">
            {[
              ...(pinnedChats.length > 0
                ? [{ key: "pinned", label: t("hub.pin.pinnedGroup"), items: pinnedChats }]
                : []),
              ...(recentChats.length > 0
                ? [
                    {
                      key: "recent",
                      label: pinnedChats.length > 0 ? t("hub.pin.recentGroup") : "",
                      items: recentChats,
                    },
                  ]
                : []),
            ].map((group) => (
              <div key={group.key} className="w-full min-w-0 space-y-0.5">
                {group.label && (
                  <div className="px-2.5 pt-1 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-faint)]">
                    {group.label}
                  </div>
                )}
                {group.items.map((item) => {
                  const selected = activeChatId === item.id;
                  const isRenaming = renamingId === item.id;
                  const timeLabel = formatCompactTimestamp(item.updatedAt, toneLocale);
                  const showStatusBadge =
                    item.status === "running" ||
                    item.status === "waiting_approval" ||
                    item.status === "error" ||
                    item.status === "failed";

                  if (isRenaming) {
                    return (
                      <div
                        key={item.id}
                        className="flex items-center gap-1 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] px-2 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <ToneInput
                            size="sm"
                            value={renameDraft}
                            autoFocus
                            aria-label={t("hub.renamePlaceholder")}
                            onChange={(e) => onRenameDraftChange(e.target.value)}
                            onBlur={() => {
                              if (renameSkipBlurRef.current) {
                                renameSkipBlurRef.current = false;
                                return;
                              }
                              onCommitRename(item);
                            }}
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                renameSkipBlurRef.current = true;
                                onCommitRename(item);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                renameSkipBlurRef.current = true;
                                onCancelRename();
                              }
                            }}
                          />
                        </div>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className="tone-touch-target"
                          aria-label={t("common.cancel")}
                          onMouseDown={() => {
                            renameSkipBlurRef.current = true;
                          }}
                          onClick={onCancelRename}
                        >
                          <X
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className="tone-touch-target"
                          aria-label={t("common.save")}
                          onMouseDown={() => {
                            renameSkipBlurRef.current = true;
                          }}
                          onClick={() => onCommitRename(item)}
                        >
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={item.id}
                      className={toneCn(
                        "group relative flex w-full min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-[var(--tone-radius-md)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                        selected
                          ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                          : "hover:bg-[var(--tone-bg-hover)]",
                      )}
                    >
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        aria-pressed={selected}
                        onClick={() => onSelectChat(item)}
                        className="tone-pressable h-auto min-h-11 min-w-0 flex-1 justify-between gap-2 px-2.5 py-2 text-left font-normal hover:bg-transparent md:min-h-0"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          {item.status === "running" ? (
                            <ToneSpinner
                              size="xs"
                              role="presentation"
                              aria-hidden="true"
                              className="shrink-0"
                            />
                          ) : item.pinned ? (
                            <Pin
                              className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          ) : item.isRoom ? (
                            <Users
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          ) : item.sourceKind === "channel" ? (
                            item.sourceDriver && hasBuiltinLogo(item.sourceDriver) ? (
                              <ChannelLogo
                                channel={item.sourceDriver}
                                size={14}
                                variant="duotone"
                                className="shrink-0"
                              />
                            ) : (
                              <Globe
                                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                            )
                          ) : item.sourceKind === "import" ? (
                            <Upload
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          ) : null}
                          <span className="min-w-0 flex-1 truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            {item.title}
                          </span>
                        </span>

                        <span className="flex shrink-0 items-center gap-1.5">
                          {showStatusBadge && (
                            <ToneBadge tone={getSessionStatusTone(item.status)}>
                              {renderStatusLabel(item.status)}
                            </ToneBadge>
                          )}
                          {timeLabel && (
                            <span className="tone-tabular shrink-0 whitespace-nowrap text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              {timeLabel}
                            </span>
                          )}
                        </span>
                      </ToneButton>

                      {item.backend === "conversations" && (
                        <div className="tone-hover-reveal flex shrink-0 items-center gap-0.5 pr-1">
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            onClick={(e) => {
                              e.stopPropagation();
                              onTogglePin(item);
                            }}
                            aria-label={
                              item.pinned
                                ? `${t("hub.unpin.action")}: ${item.title}`
                                : `${t("hub.pin.action")}: ${item.title}`
                            }
                          >
                            <Pin
                              aria-hidden="true"
                              className={toneCn(
                                "h-3.5 w-3.5",
                                item.pinned && "text-[var(--tone-accent)]",
                              )}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            onClick={(e) => {
                              e.stopPropagation();
                              renameSkipBlurRef.current = false;
                              onStartRename(item);
                            }}
                            aria-label={`${t("hub.renameConversation")}: ${item.title}`}
                          >
                            <Pencil
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRequestDelete(item);
                            }}
                            aria-label={`${t("hub.deleteConversation")}: ${item.title}`}
                            className="tone-touch-target hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                          >
                            <Trash2
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </ToneScrollArea>
    </>
  );
}
