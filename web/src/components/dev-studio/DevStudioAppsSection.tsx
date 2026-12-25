import { Box, History, LayoutGrid, Plus, RotateCcw, Terminal, Trash2, Upload } from "lucide-react";
import { Suspense, lazy } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTooltip } from "@/components/ui/tooltip";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useI18n } from "@/lib/i18n";
import type { DevAppItem } from "@/types";

import { appKindLabelKey, extractL1DocFromApp, nextSemver } from "./devstudio-view-helpers";
import type { ToneBlocksDocument } from "./L1BlockComposer";

const LazyL1BlockComposer = lazy(() =>
  import("./L1BlockComposer").then((mod) => ({ default: mod.L1BlockComposer })),
);

export interface DevStudioAppsSectionProps {
  apps: DevAppItem[];
  rollingBackId: string | null;
  editingL1App: DevAppItem | null;
  onOpenNewApp: (prefillDoc?: ToneBlocksDocument) => void;
  onEditL1App: (app: DevAppItem | null) => void;
  onOpenWorkbench: (app: DevAppItem) => void;
  onOpenPublish: (
    app: DevAppItem,
    version: string,
    manifestDraft?: Record<string, unknown>,
  ) => void;
  onOpenReleases: (app: DevAppItem) => void;
  onOpenRollback: (app: DevAppItem) => void;
  onOpenDeleteApp: (app: DevAppItem) => void;
}

export function DevStudioAppsSection({
  apps,
  rollingBackId,
  editingL1App,
  onOpenNewApp,
  onEditL1App,
  onOpenWorkbench,
  onOpenPublish,
  onOpenReleases,
  onOpenRollback,
  onOpenDeleteApp,
}: DevStudioAppsSectionProps) {
  const { t } = useI18n();

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            <Box
              className="h-4 w-4 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("devStudio.apps.title")}
          </h2>
          <ToneButton variant="primary" size="sm" onClick={() => onOpenNewApp()}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("devStudio.apps.newBtn")}
          </ToneButton>
        </div>

        {apps.length === 0 ? (
          <ToneEmptyState
            compact
            illustration={<DevstudioBlocksIllustration size="md" animated />}
            title={t("devStudio.apps.emptyTitle")}
            description={t("devStudio.apps.emptyGuide")}
          />
        ) : (
          <ToneCard className="overflow-hidden">
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {apps.map((app) => {
                const hasRelease = (app.releases?.length ?? 0) > 0;
                const plannedVer =
                  typeof app.manifest_json?.initial_version === "string" &&
                  app.manifest_json.initial_version.trim()
                    ? app.manifest_json.initial_version.trim()
                    : "";
                const currentVer = hasRelease
                  ? app.current_version || app.version || "v1.0.0"
                  : plannedVer || "v1.0.0";
                const isRollingBack = rollingBackId === app.id;
                const canRollback =
                  Boolean(app.previous_version) || (app.releases?.length ?? 0) >= 2;
                const isolationMode = (app as DevAppItem & { isolation_mode?: string })
                  .isolation_mode;
                const metaParts = [
                  app.slug,
                  app.previous_version
                    ? `${t("devStudio.apps.prevVer")}: ${app.previous_version}`
                    : null,
                  app.upstream_url || null,
                ].filter(Boolean);

                return (
                  <div
                    key={app.id}
                    className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                          {app.name}
                        </span>
                        <ToneBadge tone="neutral" className="tone-tabular font-mono">
                          {currentVer}
                        </ToneBadge>
                        {!hasRelease && (
                          <ToneBadge tone="warning">{t("ops.devStudio.apps.draftBadge")}</ToneBadge>
                        )}
                        {isolationMode && isolationMode !== "none" && (
                          <ToneBadge tone="info" className="font-mono text-xs">
                            PG:{isolationMode}
                          </ToneBadge>
                        )}
                        <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                          {t(appKindLabelKey(app.kind))}
                        </span>
                      </div>
                      <p className="break-all font-sans tone-tabular text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)] sm:truncate">
                        {metaParts.join(" · ")}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
                      {app.kind === "view_app" ? (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          className="tone-touch-target"
                          onClick={() => {
                            onEditL1App(app);
                            document
                              .getElementById("l1-block-composer")
                              ?.scrollIntoView({ behavior: "smooth", block: "start" });
                          }}
                        >
                          <LayoutGrid
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("ops.devStudio.l1.editBlocks")}
                        </ToneButton>
                      ) : (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          className="tone-touch-target"
                          onClick={() => onOpenWorkbench(app)}
                        >
                          <Terminal
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("devStudio.apps.workbenchBtn")}
                        </ToneButton>
                      )}
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        className="tone-touch-target"
                        onClick={() =>
                          onOpenPublish(app, hasRelease ? nextSemver(currentVer) : currentVer)
                        }
                      >
                        <Upload
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("devStudio.apps.publishBtn")}
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        className="tone-touch-target"
                        onClick={() => onOpenReleases(app)}
                      >
                        <History
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("devStudio.apps.releasesBtn")}
                      </ToneButton>
                      <ToneTooltip
                        content={
                          canRollback
                            ? t("devStudio.apps.rollbackBtn")
                            : t("devStudio.apps.rollbackNoHistory")
                        }
                      >
                        <span className="inline-flex">
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            className="tone-touch-target"
                            loading={isRollingBack}
                            disabled={!canRollback || Boolean(rollingBackId)}
                            onClick={() => onOpenRollback(app)}
                          >
                            <RotateCcw
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("devStudio.apps.rollbackBtn")}
                          </ToneButton>
                        </span>
                      </ToneTooltip>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        className="tone-touch-target"
                        onClick={() => onOpenDeleteApp(app)}
                        aria-label={t("devStudio.apps.deleteAria")}
                      >
                        <Trash2
                          className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  </div>
                );
              })}
            </div>
          </ToneCard>
        )}
      </section>

      {/* Lazy-Loaded L1 Visual Block Composer */}
      <Suspense
        fallback={
          <div className="flex min-h-[140px] items-center justify-center">
            <ToneSpinner size="sm" label={t("common.loading")} />
          </div>
        }
      >
        <LazyL1BlockComposer
          key={
            editingL1App
              ? `${editingL1App.id}:${editingL1App.current_version ?? ""}:${editingL1App.releases?.length ?? 0}`
              : "l1-draft"
          }
          editingApp={editingL1App}
          initialDoc={editingL1App ? extractL1DocFromApp(editingL1App) : null}
          onSaveAsApp={(doc) => onOpenNewApp(doc)}
          onPublishAppUpdate={(app, doc) => {
            const hasRel = (app.releases?.length ?? 0) > 0;
            const baseVer = app.current_version || app.version || "v1.0.0";
            onOpenPublish(
              app,
              hasRel ? nextSemver(baseVer) : baseVer,
              doc as unknown as Record<string, unknown>,
            );
          }}
          onExitEditing={() => onEditL1App(null)}
        />
      </Suspense>
    </div>
  );
}
