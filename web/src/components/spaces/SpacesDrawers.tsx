import { RotateCcw } from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { type FileVersionItem, type TrashedFileItem, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { formatBytes } from "./space-utils";
import { formatVersionTimelineDetail } from "./spaces-view-helpers";

export interface SpacesDrawersProps {
  versionsPath: string | null;
  versionsList: FileVersionItem[];
  loadingVersions: boolean;
  versionsError: string | null;
  restoringVersionId: string | null;
  onCloseVersions: () => void;
  onRefreshVersions: (relPath: string) => void;
  onRestoreVersion: (version: FileVersionItem) => void;

  trashOpen: boolean;
  trashedFiles: TrashedFileItem[];
  loadingTrash: boolean;
  trashError: string | null;
  restoringTrashId: string | null;
  onCloseTrash: () => void;
  onRefreshTrash: () => void;
  onRestoreTrashedFile: (item: TrashedFileItem) => void;
}

export function SpacesDrawers({
  versionsPath,
  versionsList,
  loadingVersions,
  versionsError,
  restoringVersionId,
  onCloseVersions,
  onRefreshVersions,
  onRestoreVersion,
  trashOpen,
  trashedFiles,
  loadingTrash,
  trashError,
  restoringTrashId,
  onCloseTrash,
  onRefreshTrash,
  onRestoreTrashedFile,
}: SpacesDrawersProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const isZh = toneLocale === "zh";

  return (
    <>
      {/* File Versions Drawer */}
      <ToneSheet
        open={versionsPath !== null}
        onClose={onCloseVersions}
        side="right"
        title={versionsPath ? `${td("vault.ext.versions")} · ${versionsPath}` : ""}
        locale={toneLocale}
      >
        {loadingVersions ? (
          <div className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : versionsError ? (
          <ToneAlert
            tone="destructive"
            title={isZh ? "版本历史加载失败" : "Could not load versions"}
            action={
              versionsPath ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => onRefreshVersions(versionsPath)}
                >
                  {t("common.refresh")}
                </ToneButton>
              ) : undefined
            }
          >
            {versionsError}
          </ToneAlert>
        ) : versionsList.length === 0 ? (
          <ToneEmptyState compact illustration="empty" title={td("vault.ext.versionsEmpty")} />
        ) : (
          <ToneTimeline
            items={versionsList.map((ver, idx): ToneTimelineItem => {
              const vid = ver.id || `v-${idx}`;
              return {
                id: vid,
                title: `v${ver.version_no}`,
                time: ver.created_at
                  ? new Date(ver.created_at).toLocaleString(toneLocale === "zh" ? "zh-CN" : "en-US")
                  : "",
                detail: formatVersionTimelineDetail(ver.note, ver.size_bytes),
                meta: (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={restoringVersionId === vid}
                    onClick={() => onRestoreVersion(ver)}
                  >
                    <RotateCcw
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("vault.ext.restoreVersion")}
                  </ToneButton>
                ),
              };
            })}
          />
        )}
      </ToneSheet>

      {/* Trash Drawer */}
      <ToneSheet
        open={trashOpen}
        onClose={onCloseTrash}
        side="right"
        title={td("vault.ext.trashTitle")}
        locale={toneLocale}
      >
        {loadingTrash ? (
          <div className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : trashError ? (
          <ToneAlert
            tone="destructive"
            title={isZh ? "回收站加载失败" : "Could not load trash"}
            action={
              <ToneButton variant="secondary" size="xs" onClick={onRefreshTrash}>
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {trashError}
          </ToneAlert>
        ) : trashedFiles.length === 0 ? (
          <ToneEmptyState compact illustration="empty" title={td("vault.ext.trashEmpty")} />
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {trashedFiles.map((item) => (
              <div key={item.id} className="flex items-center justify-between gap-2 py-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="truncate font-mono text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                    {item.rel_path}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <span className="tone-tabular">{formatBytes(item.size_bytes)}</span>
                    {item.deleted_at && (
                      <span className="tone-tabular">
                        ·{" "}
                        {new Date(item.deleted_at).toLocaleString(
                          toneLocale === "zh" ? "zh-CN" : "en-US",
                        )}
                      </span>
                    )}
                  </div>
                </div>
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={restoringTrashId === item.id}
                  onClick={() => onRestoreTrashedFile(item)}
                >
                  <RotateCcw
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("vault.ext.restoreVersion")}
                </ToneButton>
              </div>
            ))}
          </div>
        )}
      </ToneSheet>
    </>
  );
}
