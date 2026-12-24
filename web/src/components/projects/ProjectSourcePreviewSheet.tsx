import { ExternalLink } from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";

import type { InlineSourcePreviewState } from "./project-utils";

export interface ProjectSourcePreviewSheetProps {
  previewState: InlineSourcePreviewState | null;
  onClose: () => void;
  onNavigateUri?: FdbNavigateHandler;
  onOpenCitationUrl: (url?: string) => void;
}

export function ProjectSourcePreviewSheet({
  previewState,
  onClose,
  onNavigateUri,
  onOpenCitationUrl,
}: ProjectSourcePreviewSheetProps) {
  const { toneLocale } = useI18n();
  const td = useDataT();

  return (
    <ToneSheet
      open={previewState !== null}
      onClose={onClose}
      side="right"
      title={previewState?.title ?? td("projects.ext.previewSource")}
      locale={toneLocale}
      className="w-full max-w-full sm:max-w-xl"
      footer={
        previewState && onNavigateUri ? (
          <ToneButton
            variant="secondary"
            size="sm"
            onClick={() => {
              const uri = previewState.uri;
              onClose();
              onOpenCitationUrl(uri);
            }}
          >
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {td("projects.ext.openOriginal")}
          </ToneButton>
        ) : undefined
      }
    >
      {previewState && (
        <div className="min-w-0 space-y-4">
          <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {previewState.uri}
          </div>
          {previewState.kind === "loading" ? (
            <ToneSkeleton variant="text" lines={6} />
          ) : previewState.kind === "error" ? (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "无法预览来源" : "Source preview unavailable"}
            >
              {previewState.message}
            </ToneAlert>
          ) : previewState.kind === "markdown" ? (
            <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
              <SafeMarkdown
                content={previewState.file.content}
                onNavigateUri={onNavigateUri}
                compact
              />
            </div>
          ) : previewState.kind === "text" ? (
            <ToneCodeBlock
              code={previewState.file.content}
              title={previewState.title}
              showLineNumbers
              maxHeight="65dvh"
              locale={toneLocale}
            />
          ) : previewState.kind === "sheet" ? (
            <ToneTable density="compact" stickyHeader wrapperClassName="max-h-[65dvh]">
              <ToneTableHeader>
                <ToneTableRow>
                  {previewState.sheet.headers.map((h, i) => (
                    <ToneTableHead key={i} className="text-[length:var(--tone-text-xs)]">
                      {h}
                    </ToneTableHead>
                  ))}
                </ToneTableRow>
              </ToneTableHeader>
              <ToneTableBody>
                {previewState.sheet.rows.slice(0, 30).map((row, rIdx) => (
                  <ToneTableRow key={rIdx}>
                    {row.map((cell, cIdx) => (
                      <ToneTableCell key={cIdx} className="text-[length:var(--tone-text-xs)]">
                        {cell === null || cell === undefined ? "" : String(cell)}
                      </ToneTableCell>
                    ))}
                  </ToneTableRow>
                ))}
              </ToneTableBody>
            </ToneTable>
          ) : previewState.kind === "table" ? (
            <ToneCard variant="subtle" radius="md" className="space-y-2 p-3.5">
              <p className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {previewState.table.name}
              </p>
              {previewState.table.description && (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                  {previewState.table.description}
                </p>
              )}
              <div className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {previewState.table.slug}
              </div>
            </ToneCard>
          ) : (
            <ToneEmptyState
              compact
              illustration="empty"
              title={td("projects.ext.previewUnsupported")}
            />
          )}
        </div>
      )}
    </ToneSheet>
  );
}
