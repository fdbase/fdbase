import {
  BarChart3,
  Blocks,
  BookmarkPlus,
  CalendarDays,
  Check,
  Columns3,
  Copy,
  FileInput,
  GanttChart,
  LayoutGrid,
  MoreHorizontal,
  Pencil,
  Plus,
  Save,
  Table2,
  Trash2,
} from "lucide-react";
import { useRef, useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { TonePopover } from "@/components/ui/popover";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTooltip } from "@/components/ui/tooltip";
import { type TableViewKindExtended } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableView } from "@/types";

import { useTablePluginSlots } from "./TablePluginSlotHost";

export type ActiveTableViewMode =
  | "grid"
  | "kanban"
  | "calendar"
  | "gallery"
  | "gantt"
  | "form"
  | "dashboard";

interface TableViewBarProps {
  savedViews: ReadonlyArray<TableView>;
  activeSavedViewId: string | null;
  activePluginViewId?: string | null;
  viewMode: ActiveTableViewMode;
  isDirty: boolean;
  savingView: boolean;
  onSelectSavedView: (view: TableView) => void;
  onSelectBuiltInMode: (mode: ActiveTableViewMode) => void;
  onSelectPluginView?: (contributionId: string) => void;
  onCreateView: (input: { name: string; kind: ActiveTableViewMode }) => Promise<void>;
  onSaveCurrentView: () => Promise<void>;
  onOpenSaveAsDialog: () => void;
  onRenameView: (view: TableView, nextName: string) => Promise<void>;
  onDuplicateView: (view: TableView) => Promise<void>;
  onDeleteView: (view: TableView) => void;
}

function ViewKindIcon({ kind, className }: { kind: string; className?: string }) {
  const cls = toneCn("h-3.5 w-3.5 shrink-0", className);
  if (kind === "kanban") {
    return <Columns3 className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  if (kind === "calendar") {
    return <CalendarDays className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  if (kind === "form") {
    return <FileInput className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  if (kind === "gallery") {
    return <LayoutGrid className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  if (kind === "gantt") {
    return <GanttChart className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  if (kind === "dashboard") {
    return <BarChart3 className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  return <Table2 className={cls} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
}

export function TableViewBar({
  savedViews,
  activeSavedViewId,
  activePluginViewId = null,
  viewMode,
  isDirty,
  savingView,
  onSelectSavedView,
  onSelectBuiltInMode,
  onSelectPluginView,
  onCreateView,
  onSaveCurrentView,
  onOpenSaveAsDialog,
  onRenameView,
  onDuplicateView,
  onDeleteView,
}: TableViewBarProps) {
  const { toneLocale, t } = useI18n();
  const pluginViews = useTablePluginSlots("table.view");

  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<ActiveTableViewMode>("grid");
  const [creating, setCreating] = useState(false);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const imeComposingRef = useRef(false);
  const imeEndAtRef = useRef(0);

  const hasSavedGrid = savedViews.some((v) => v.kind === "grid");
  const hasSavedKanban = savedViews.some((v) => v.kind === "kanban");
  const hasSavedCalendar = savedViews.some((v) => v.kind === "calendar");
  const hasSavedGallery = savedViews.some((v) => v.kind === "gallery");
  const hasSavedGantt = savedViews.some((v) => v.kind === "gantt");
  const hasSavedForm = savedViews.some((v) => v.kind === "form");
  const hasSavedDashboard = savedViews.some((v) => v.kind === "dashboard");

  async function submitCreate() {
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      await onCreateView({ name: trimmed, kind: newKind });
      setNewName("");
      setNewOpen(false);
    } finally {
      setCreating(false);
    }
  }

  async function commitRename(view: TableView) {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === view.name) return;
    await onRenameView(view, trimmed);
  }

  const kindOptions: Array<{ kind: ActiveTableViewMode; label: string }> = [
    { kind: "grid", label: t("tables.view.grid") },
    { kind: "kanban", label: t("tables.view.kanban") },
    { kind: "calendar", label: t("tables.view.calendar") },
    { kind: "gallery", label: t("tables.view.gallery") },
    { kind: "gantt", label: t("tables.view.gantt") },
    { kind: "form", label: t("tables.view.form") },
    { kind: "dashboard", label: t("tables.view.dashboard") },
  ];

  const builtInFallbacks: Array<{ mode: ActiveTableViewMode; label: string }> = [
    ...(!hasSavedGrid ? [{ mode: "grid" as const, label: t("tables.view.grid") }] : []),
    ...(!hasSavedKanban ? [{ mode: "kanban" as const, label: t("tables.view.kanban") }] : []),
    ...(!hasSavedCalendar ? [{ mode: "calendar" as const, label: t("tables.view.calendar") }] : []),
    ...(!hasSavedGallery ? [{ mode: "gallery" as const, label: t("tables.view.gallery") }] : []),
    ...(!hasSavedGantt ? [{ mode: "gantt" as const, label: t("tables.view.gantt") }] : []),
    ...(!hasSavedForm ? [{ mode: "form" as const, label: t("tables.view.form") }] : []),
    ...(!hasSavedDashboard
      ? [{ mode: "dashboard" as const, label: t("tables.view.dashboard") }]
      : []),
  ];

  const activeSavedView = savedViews.find((v) => v.id === activeSavedViewId) ?? null;

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] pb-1.5">
      <ToneScrollArea
        orientation="horizontal"
        fadeEdges
        className="min-w-0 flex-1"
        viewportClassName="flex items-center gap-1"
      >
        <div
          role="tablist"
          aria-label={t("tables.ext.currentView")}
          className="flex items-center gap-1"
        >
          {savedViews.map((view) => {
            const isActive = !activePluginViewId && activeSavedViewId === view.id;
            const isRenaming = renamingId === view.id;
            const viewMenuItems: ToneDropdownMenuItem[] = [
              ...(isActive && isDirty
                ? [
                    {
                      id: "save-view-changes",
                      label: t("tables.ext.saveViewChanges"),
                      icon: (
                        <Save
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ),
                      onSelect: () => void onSaveCurrentView(),
                    },
                  ]
                : []),
              {
                id: "rename-view",
                label: t("tables.ext.renameView"),
                icon: (
                  <Pencil
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
                onSelect: () => {
                  setRenamingId(view.id);
                  setRenameDraft(view.name);
                },
              },
              {
                id: "duplicate-view",
                label: t("tables.ext.duplicateView"),
                icon: (
                  <Copy
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
                onSelect: () => void onDuplicateView(view),
              },
              { type: "separator" },
              {
                id: "delete-view",
                label: t("tables.ext.deleteView"),
                destructive: true,
                disabled: savedViews.length <= 1,
                icon: (
                  <Trash2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
                onSelect: () => onDeleteView(view),
              },
            ];

            if (isRenaming) {
              return (
                <div key={view.id} className="flex shrink-0 items-center gap-1 px-1">
                  <ToneInput
                    size="sm"
                    autoFocus
                    value={renameDraft}
                    onCompositionStart={() => {
                      imeComposingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      imeComposingRef.current = false;
                      imeEndAtRef.current = Date.now();
                    }}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => void commitRename(view)}
                    onKeyDown={(e) => {
                      if (
                        e.nativeEvent.isComposing ||
                        e.keyCode === 229 ||
                        shouldIgnoreEnterForIME(e, imeComposingRef.current, imeEndAtRef.current)
                      ) {
                        return;
                      }
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitRename(view);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setRenamingId(null);
                      }
                    }}
                    className="h-7 w-36 sm:text-[length:var(--tone-text-xs)]"
                  />
                </div>
              );
            }

            return (
              <div
                key={view.id}
                className={toneCn(
                  "group relative flex shrink-0 items-center rounded-[var(--tone-radius-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                  isActive
                    ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                )}
              >
                <ToneButton
                  variant="ghost"
                  size="xs"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => onSelectSavedView(view)}
                  onDoubleClick={() => {
                    setRenamingId(view.id);
                    setRenameDraft(view.name);
                  }}
                  className="tone-touch-target h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)] font-medium whitespace-nowrap text-current hover:bg-transparent sm:h-7"
                >
                  <ViewKindIcon
                    kind={view.kind as TableViewKindExtended}
                    className={isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]"}
                  />
                  <span className="max-w-[160px] truncate">{view.name}</span>
                  {isActive && isDirty && (
                    <ToneTooltip content={t("tables.ext.viewDirtyHint")}>
                      <span
                        aria-label={t("tables.ext.viewDirtyHint")}
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-accent-solid)]"
                      />
                    </ToneTooltip>
                  )}
                </ToneButton>

                <ToneDropdownMenu
                  items={viewMenuItems}
                  locale={toneLocale}
                  align="start"
                  trigger={
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${view.name} ${t("vault.ext.moreActions")}`}
                      className={toneCn(
                        "mr-0.5 h-6 w-5 text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]",
                        !isActive && "invisible group-hover:visible focus-visible:visible",
                      )}
                    >
                      <MoreHorizontal
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  }
                />
              </div>
            );
          })}

          {builtInFallbacks.length > 0 && savedViews.length > 0 && (
            <ToneSeparator orientation="vertical" className="mx-1 h-4 shrink-0" />
          )}

          {builtInFallbacks.map((item) => {
            const isActive =
              !activePluginViewId && activeSavedViewId === null && viewMode === item.mode;
            return (
              <ToneButton
                key={item.mode}
                variant="ghost"
                size="xs"
                role="tab"
                aria-selected={isActive}
                onClick={() => onSelectBuiltInMode(item.mode)}
                className={toneCn(
                  "tone-touch-target h-8 shrink-0 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)] font-medium whitespace-nowrap sm:h-7",
                  isActive
                    ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
                )}
              >
                <ViewKindIcon
                  kind={item.mode}
                  className={isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]"}
                />
                <span>{item.label}</span>
              </ToneButton>
            );
          })}

          {pluginViews.length > 0 && (
            <>
              <ToneSeparator orientation="vertical" className="mx-1 h-4 shrink-0" />
              {pluginViews.map((pluginView) => {
                const isActive = activePluginViewId === pluginView.id;
                return (
                  <ToneButton
                    key={pluginView.id}
                    variant="ghost"
                    size="xs"
                    role="tab"
                    aria-selected={isActive}
                    data-table-plugin-view-tab={pluginView.id}
                    onClick={() => onSelectPluginView?.(pluginView.id)}
                    className={toneCn(
                      "tone-touch-target h-8 shrink-0 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)] font-medium whitespace-nowrap sm:h-7",
                      isActive
                        ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    <Blocks
                      className={toneCn(
                        "h-3.5 w-3.5 shrink-0",
                        isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                      )}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span className="max-w-[140px] truncate">{pluginView.label}</span>
                  </ToneButton>
                );
              })}
            </>
          )}

          <TonePopover
            open={newOpen}
            onOpenChange={(open) => {
              setNewOpen(open);
              if (!open) setNewName("");
            }}
            locale={toneLocale}
            align="start"
            title={t("tables.ext.newView")}
            className="w-72 max-w-[calc(100vw-1.5rem)]"
            trigger={
              <ToneButton
                variant="ghost"
                size="xs"
                aria-label={t("tables.ext.newView")}
                className="tone-touch-target h-8 shrink-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] sm:h-7"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span className="hidden sm:inline">{t("tables.ext.newView")}</span>
              </ToneButton>
            }
          >
            <div className="space-y-3">
              <div className="space-y-1.5">
                <ToneLabel>{t("tables.ext.viewType")}</ToneLabel>
                <div className="grid grid-cols-2 gap-1.5">
                  {kindOptions.map((opt) => (
                    <ToneButton
                      key={opt.kind}
                      variant="secondary"
                      size="sm"
                      onClick={() => setNewKind(opt.kind)}
                      className={toneCn(
                        "h-auto flex-col gap-1 px-2 py-2 text-[length:var(--tone-text-xs)] font-medium shadow-none",
                        newKind === opt.kind
                          ? "border-[var(--tone-ink)] bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-secondary)]",
                      )}
                    >
                      <ViewKindIcon kind={opt.kind} />
                      <span>{opt.label}</span>
                    </ToneButton>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <ToneLabel htmlFor="quick-new-view-name" required>
                  {t("tables.ext.viewName")}
                </ToneLabel>
                <ToneInput
                  id="quick-new-view-name"
                  size="sm"
                  autoFocus
                  value={newName}
                  onCompositionStart={() => {
                    imeComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    imeComposingRef.current = false;
                    imeEndAtRef.current = Date.now();
                  }}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (shouldIgnoreEnterForIME(e, imeComposingRef.current, imeEndAtRef.current)) {
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void submitCreate();
                    }
                  }}
                  placeholder={t("tables.ext.viewNamePlaceholder")}
                />
              </div>

              <div className="flex justify-end gap-2">
                <ToneButton
                  variant="secondary"
                  size="xs"
                  disabled={creating}
                  onClick={() => setNewOpen(false)}
                >
                  {t("common.cancel")}
                </ToneButton>
                <ToneButton
                  variant="primary"
                  size="xs"
                  loading={creating}
                  disabled={!newName.trim()}
                  onClick={() => void submitCreate()}
                >
                  <Check
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.ext.createView")}
                </ToneButton>
              </div>
            </div>
          </TonePopover>
        </div>
      </ToneScrollArea>

      {/* Inline Save / Save As when view config is dirty */}
      {(isDirty || (!activeSavedView && viewMode !== "grid")) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {activeSavedView && isDirty && (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={savingView}
              onClick={() => void onSaveCurrentView()}
            >
              <Save className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.ext.saveViewChanges")}
            </ToneButton>
          )}
          <ToneButton variant="ghost" size="xs" onClick={onOpenSaveAsDialog}>
            <BookmarkPlus className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span className="hidden sm:inline">{t("tables.ext.saveViewAs")}</span>
          </ToneButton>
        </div>
      )}
    </div>
  );
}
