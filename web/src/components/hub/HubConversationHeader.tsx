import {
  BookmarkPlus,
  Briefcase,
  ChevronDown,
  ChevronLeft,
  Download,
  Folder,
  Minimize2,
  PanelLeft,
  Search,
  Users,
  X,
} from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import type { ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneToolbar, ToneToolbarButton, ToneToolbarSeparator } from "@/components/ui/toolbar";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, buildFdbUri } from "@/lib/navigation";
import type { LeaderStreamState } from "@/lib/sse-leader";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ProjectItem, SpaceSummary } from "@/types";

import type { ActiveChat } from "./hub-types";
import { getSessionStatusTone, getStatusTranslationKey } from "./hub-utils";

export interface HubConversationHeaderProps {
  selectedSpace: SpaceSummary | undefined;
  selectedSpaceSlug: string;
  spaceOptions: ReadonlyArray<ToneSelectOption>;
  activeChat: ActiveChat | null;
  streamState: LeaderStreamState;
  activeProjectId: string | null;
  activeProjectName: string | null;
  spaceProjects: ReadonlyArray<ProjectItem>;
  threadSearchOpen: boolean;
  threadSearchQuery: string;
  threadMatchesCount: number;
  compacting: boolean;
  isRunning: boolean;
  promotingTarget: string | null;
  roomPanelOpen: boolean;
  selectedAgentSlugsCount: number;
  onMobileBack: () => void;
  onOpenTabletInbox: () => void;
  onSelectSpaceChange: (slug: string) => void;
  onRenameActiveChat: (id: string, currentTitle: string, nextTitle: string) => Promise<void>;
  onSelectProject: (projectId: string | null) => void;
  onNavigateUri?: FdbNavigateHandler;
  onToggleThreadSearch: () => void;
  onThreadSearchChange: (q: string) => void;
  onCloseThreadSearch: () => void;
  onPreviewExport: () => void;
  onCompactContext: () => void;
  onPromoteAllToKb: () => void;
  onToggleRoomPanel: () => void;
}

export function HubConversationHeader({
  selectedSpace,
  selectedSpaceSlug,
  spaceOptions,
  activeChat,
  streamState,
  activeProjectId,
  activeProjectName,
  spaceProjects,
  threadSearchOpen,
  threadSearchQuery,
  threadMatchesCount,
  compacting,
  isRunning,
  promotingTarget,
  roomPanelOpen,
  selectedAgentSlugsCount,
  onMobileBack,
  onOpenTabletInbox,
  onSelectSpaceChange,
  onRenameActiveChat,
  onSelectProject,
  onNavigateUri,
  onToggleThreadSearch,
  onThreadSearchChange,
  onCloseThreadSearch,
  onPreviewExport,
  onCompactContext,
  onPromoteAllToKb,
  onToggleRoomPanel,
}: HubConversationHeaderProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const threadSearchTrimmed = threadSearchQuery.trim();

  const renderStatusLabel = (status: string): string => {
    const key = getStatusTranslationKey(status);
    return key ? t(key) : status;
  };

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--tone-border)] pb-2.5 sm:flex-nowrap sm:gap-2.5 sm:pb-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5">
          <ToneButton
            variant="ghost"
            size="sm"
            className="tone-touch-target -ml-1 min-h-11 shrink-0 gap-1 px-2 md:hidden"
            aria-label={toneLocale === "zh" ? "返回对话列表" : "Back to conversations"}
            onClick={onMobileBack}
          >
            <ChevronLeft
              aria-hidden="true"
              className="h-4 w-4 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{toneLocale === "zh" ? "返回" : "Back"}</span>
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="tone-touch-target hidden min-h-11 min-w-11 shrink-0 md:inline-flex lg:hidden"
            aria-label={t("hub.inbox.openList")}
            onClick={onOpenTabletInbox}
          >
            <PanelLeft
              aria-hidden="true"
              className="h-4 w-4"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
          <div
            className={toneCn(
              "min-w-0 shrink-0",
              activeChat ? "hidden md:block" : "max-w-[55vw] sm:max-w-[220px]",
            )}
          >
            <ToneDropdownMenu
              side="bottom"
              align="start"
              mobileSheet
              mobileTitle={t("hub.selectSpace")}
              locale={toneLocale}
              items={[
                {
                  type: "radio-group",
                  id: "hub-space-select",
                  label: t("hub.selectSpace"),
                  value: selectedSpaceSlug,
                  onValueChange: onSelectSpaceChange,
                  options: spaceOptions.map((opt) => ({
                    value: opt.value,
                    label: opt.label,
                  })),
                },
              ]}
              trigger={
                <ToneButton
                  variant="ghost"
                  size="sm"
                  disabled={spaceOptions.length === 0}
                  aria-label={t("hub.selectSpace")}
                  className="tone-touch-target max-w-full gap-1.5 px-2 font-medium text-[var(--tone-ink)]"
                >
                  <Folder
                    aria-hidden="true"
                    size={14}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="shrink-0 text-[var(--tone-ink-muted)]"
                  />
                  <span className="truncate">
                    {selectedSpace?.name ?? (selectedSpaceSlug || t("hub.selectSpace"))}
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="shrink-0 text-[var(--tone-ink-faint)]"
                  />
                </ToneButton>
              }
            />
          </div>

          {activeChat && (
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
              <span
                aria-hidden="true"
                className="hidden h-3.5 w-px shrink-0 bg-[var(--tone-border)] md:inline-block"
              />
              <div className="min-w-0 flex-1 truncate">
                {activeChat.backend === "conversations" ? (
                  <ToneInlineEdit
                    value={activeChat.title}
                    onSave={(next) => onRenameActiveChat(activeChat.id, activeChat.title, next)}
                    size="md"
                    allowEmpty={false}
                    placeholder={t("hub.renamePlaceholder")}
                    aria-label={t("hub.renameConversation")}
                    locale={toneLocale}
                    className="min-w-0 max-w-full"
                    displayClassName="min-w-0 max-w-full truncate font-semibold"
                  />
                ) : (
                  <span className="block min-w-0 truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                    {activeChat.title}
                  </span>
                )}
              </div>
              {(activeChat.status === "running" || activeChat.status === "waiting_approval") && (
                <ToneBadge tone={getSessionStatusTone(activeChat.status)} className="shrink-0">
                  {renderStatusLabel(activeChat.status)}
                </ToneBadge>
              )}
              {streamState === "reconnecting" && (
                <ToneBadge tone="warning" className="shrink-0 gap-1">
                  <ToneSpinner
                    size="xs"
                    role="presentation"
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0"
                  />
                  <span>{t("hub.stream.reconnecting")}</span>
                </ToneBadge>
              )}
            </div>
          )}

          {activeProjectId ? (
            <div className="inline-flex min-w-0 shrink-0 items-center gap-1">
              {onNavigateUri ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    onNavigateUri(
                      buildFdbUri({
                        spaceSlug: selectedSpaceSlug,
                        kind: "project",
                        target: activeProjectId,
                      }),
                    )
                  }
                  aria-label={`${t("hub.openProject")}: ${activeProjectName || activeProjectId}`}
                  className="max-w-[200px] gap-1"
                >
                  <Briefcase
                    aria-hidden="true"
                    className="h-3 w-3 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="truncate">
                    {activeProjectName || t("hub.projectContextBadge")}
                  </span>
                </ToneButton>
              ) : (
                <ToneBadge tone="info" className="gap-1">
                  <Briefcase
                    aria-hidden="true"
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{activeProjectName || t("hub.projectContextBadge")}</span>
                </ToneBadge>
              )}
              {!activeChat && (
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target"
                  onClick={() => onSelectProject(null)}
                  aria-label={t("hub.removeProjectContext")}
                >
                  <X
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              )}
            </div>
          ) : (
            !activeChat &&
            spaceProjects.length > 0 && (
              <ToneDropdownMenu
                side="bottom"
                align="start"
                mobileSheet
                mobileTitle={td("projects.ext.hubSelectProject")}
                locale={toneLocale}
                items={[
                  {
                    type: "radio-group",
                    id: "hub-project-select",
                    label: td("projects.ext.hubSelectProject"),
                    value: activeProjectId ?? "__none__",
                    onValueChange: (val) => onSelectProject(val === "__none__" ? null : val),
                    options: [
                      { value: "__none__", label: td("projects.ext.hubNoProject") },
                      ...spaceProjects.map((p) => ({
                        value: p.id,
                        label: p.name,
                      })),
                    ],
                  },
                ]}
                trigger={
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    aria-label={td("projects.ext.hubSelectProject")}
                    className="tone-touch-target max-w-[180px] shrink-0 gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                  >
                    <Briefcase
                      aria-hidden="true"
                      size={13}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="shrink-0 text-[var(--tone-ink-muted)]"
                    />
                    <span className="truncate">{td("projects.ext.hubNoProject")}</span>
                    <ChevronDown
                      aria-hidden="true"
                      size={12}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="shrink-0 text-[var(--tone-ink-faint)]"
                    />
                  </ToneButton>
                }
              />
            )
          )}
        </div>

        {activeChat && activeChat.messages.length > 0 ? (
          <ToneToolbar
            ariaLabel={t("hub.currentConversation")}
            locale={toneLocale}
            className="max-w-full shrink-0"
          >
            <ToneToolbarButton
              active={threadSearchOpen}
              aria-pressed={threadSearchOpen}
              aria-label={t("hub.threadSearch.toggle")}
              onClick={onToggleThreadSearch}
            >
              <Search
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneToolbarButton>
            <ToneToolbarButton aria-label={t("hub.export.btn")} onClick={onPreviewExport}>
              <Download
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="hidden xl:inline">{t("hub.export.btn")}</span>
            </ToneToolbarButton>
            {activeChat.backend === "conversations" && activeChat.messages.length >= 4 && (
              <ToneToolbarButton
                disabled={compacting || isRunning}
                aria-label={t("hub.compact.btn")}
                onClick={onCompactContext}
              >
                {compacting ? (
                  <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                ) : (
                  <Minimize2
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
                <span className="hidden xl:inline">{t("hub.compact.btn")}</span>
              </ToneToolbarButton>
            )}
            {activeChat.backend === "conversations" && (
              <>
                <ToneToolbarButton
                  disabled={promotingTarget === "all"}
                  aria-label={t("hub.saveLastToKb")}
                  onClick={onPromoteAllToKb}
                >
                  {promotingTarget === "all" ? (
                    <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                  ) : (
                    <BookmarkPlus
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  <span className="hidden sm:inline">{t("hub.saveLastToKb")}</span>
                </ToneToolbarButton>
                <ToneToolbarSeparator />
              </>
            )}
            <ToneToolbarButton
              active={roomPanelOpen}
              aria-pressed={roomPanelOpen}
              aria-label={t("hub.room.toggle")}
              onClick={onToggleRoomPanel}
            >
              <Users
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="hidden sm:inline">{t("hub.room.toggle")}</span>
              {selectedAgentSlugsCount > 0 && (
                <ToneBadge tone="ai" className="tone-tabular">
                  {selectedAgentSlugsCount}
                </ToneBadge>
              )}
            </ToneToolbarButton>
          </ToneToolbar>
        ) : (
          <ToneButton
            variant={roomPanelOpen ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={roomPanelOpen}
            aria-label={t("hub.room.toggle")}
            onClick={onToggleRoomPanel}
            className="tone-touch-target shrink-0 gap-1.5"
          >
            <Users
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="hidden sm:inline">{t("hub.room.toggle")}</span>
            {selectedAgentSlugsCount > 0 && (
              <ToneBadge tone="ai" className="tone-tabular">
                {selectedAgentSlugsCount}
              </ToneBadge>
            )}
          </ToneButton>
        )}
      </div>

      {threadSearchOpen && activeChat && (
        <div className="flex items-center gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
          <div className="min-w-0 flex-1">
            <ToneInput
              size="sm"
              clearable
              autoFocus
              value={threadSearchQuery}
              onChange={(e) => onThreadSearchChange(e.target.value)}
              onClear={() => onThreadSearchChange("")}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  onCloseThreadSearch();
                }
              }}
              placeholder={t("hub.threadSearch.placeholder")}
              aria-label={t("hub.threadSearch.placeholder")}
              leadingIcon={
                <Search
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </div>
          {threadSearchTrimmed && (
            <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("hub.threadSearch.matches", { count: threadMatchesCount })}
            </span>
          )}
          <ToneButton
            variant="ghost"
            size="icon-sm"
            aria-label={t("common.close")}
            onClick={onCloseThreadSearch}
          >
            <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>
      )}
    </>
  );
}
