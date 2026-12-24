import {
  Code2,
  ExternalLink,
  Hammer,
  Maximize2,
  Minimize2,
  RefreshCw,
  WrapText,
} from "lucide-react";
import type { KeyboardEvent } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTabs } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneToggle } from "@/components/ui/toggle";
import {
  ToneToolbar,
  ToneToolbarButton,
  ToneToolbarLink,
  ToneToolbarSeparator,
} from "@/components/ui/toolbar";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { DevAppItem, L2BuildResult } from "@/types";

import {
  type EditorFileTab,
  formatArtifactBytes,
  L2_FILE_TAB_OPTIONS,
  type L2StarterKind,
} from "./devstudio-l2l3-helpers";

export interface DevStudioL2PaneProps {
  app: DevAppItem;
  l2Version: string;
  onL2VersionChange: (val: string) => void;
  l2Notes: string;
  onL2NotesChange: (val: string) => void;
  entryHtml: string;
  activeFile: EditorFileTab;
  onActiveFileChange: (tab: EditorFileTab) => void;
  activeFileValue: string;
  onActiveFileValueChange: (val: string) => void;
  activeFileLabel: string;
  activeLangLabel: string;
  activeLineCount: number;
  codeWrap: boolean;
  onCodeWrapChange: (wrap: boolean) => void;
  buildingL2: boolean;
  l2Error: string | null;
  onClearL2Error: () => void;
  l2Result: L2BuildResult | null;
  showPreviewFrame: boolean;
  sandboxBaseUrl: string;
  sandboxPreviewUrl: string;
  previewTick: number;
  onReloadPreview: () => void;
  expandedPreview: boolean;
  onToggleExpandedPreview: () => void;
  onApplyStarter: (kind: L2StarterKind) => void;
  onBuildL2: () => void;
  onInputKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
}

export function DevStudioL2Pane({
  app,
  l2Version,
  onL2VersionChange,
  l2Notes,
  onL2NotesChange,
  entryHtml,
  activeFile,
  onActiveFileChange,
  activeFileValue,
  onActiveFileValueChange,
  activeFileLabel,
  activeLangLabel,
  activeLineCount,
  codeWrap,
  onCodeWrapChange,
  buildingL2,
  l2Error,
  onClearL2Error,
  l2Result,
  showPreviewFrame,
  sandboxBaseUrl,
  sandboxPreviewUrl,
  previewTick,
  onReloadPreview,
  expandedPreview,
  onToggleExpandedPreview,
  onApplyStarter,
  onBuildL2,
  onInputKeyDown,
}: DevStudioL2PaneProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  return (
    <div className="space-y-4">
      {l2Error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "L2 构建失败" : "L2 Build Failed"}
          dismissible
          onDismiss={onClearL2Error}
          action={
            <ToneButton variant="secondary" size="xs" onClick={onBuildL2}>
              {t("common.retry")}
            </ToneButton>
          }
        >
          {l2Error}
        </ToneAlert>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <ToneField controlId="l2-build-version" label={t("devStudio.l2.version")}>
          <ToneInput
            id="l2-build-version"
            size="sm"
            value={l2Version}
            onChange={(e) => onL2VersionChange(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="v1.0.1"
            className="font-mono"
          />
        </ToneField>
        <ToneField
          controlId="l2-build-notes"
          label={t("devStudio.l2.notes")}
          optionalLabel={t("common.optional")}
        >
          <ToneInput
            id="l2-build-notes"
            size="sm"
            value={l2Notes}
            onChange={(e) => onL2NotesChange(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder={t("devStudio.l2.notesPlaceholder")}
          />
        </ToneField>
      </div>

      {/* L2 Quick Starter Templates */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-xs">
        <span className="font-medium text-[var(--tone-ink-secondary)]">
          {toneLocale === "zh" ? "快速起手模板：" : "Starter Templates:"}
        </span>
        <ToneButton variant="ghost" size="xs" onClick={() => onApplyStarter("dashboard")}>
          {toneLocale === "zh" ? "数据看板" : "Dashboard"}
        </ToneButton>
        <ToneButton variant="ghost" size="xs" onClick={() => onApplyStarter("form")}>
          {toneLocale === "zh" ? "表单收集器" : "Form Collector"}
        </ToneButton>
        <ToneButton variant="ghost" size="xs" onClick={() => onApplyStarter("widget")}>
          {toneLocale === "zh" ? "AI 伴随微件" : "AI Widget"}
        </ToneButton>
      </div>

      {/* Single Tabbed Code Editor */}
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
            <ToneTabs
              size="sm"
              items={L2_FILE_TAB_OPTIONS}
              value={activeFile}
              onChange={onActiveFileChange}
              aria-label={t("devStudio.l2.htmlLabel")}
              locale={toneLocale}
              rootClassName="max-w-full"
            />
          </div>
          <ToneButton
            variant="primary"
            size="sm"
            className="shrink-0"
            loading={buildingL2}
            disabled={!entryHtml.trim()}
            onClick={onBuildL2}
          >
            <Hammer className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {buildingL2 ? t("devStudio.l2.building") : t("devStudio.l2.buildBtn")}
          </ToneButton>
        </div>

        {/* Lightweight Code Header Bar (language, tabular line count, wrap toggle, copy) */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <span className="font-mono font-medium text-[var(--tone-ink)]">{activeLangLabel}</span>
            <span aria-hidden="true">·</span>
            <span className="font-sans tone-tabular">
              {t("devStudio.l2.linesCount", { count: activeLineCount })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <ToneToggle
              variant="outline"
              size="xs"
              className="tone-touch-target"
              pressed={codeWrap}
              onPressedChange={onCodeWrapChange}
            >
              <WrapText
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("devStudio.l2.wrapToggle")}
            </ToneToggle>
            <ToneCopyButton
              value={activeFileValue}
              label={t("settings.ops.copy")}
              copiedLabel={t("settings.ops.copied")}
              size="sm"
              locale={toneLocale}
            />
          </div>
        </div>

        <ToneTextarea
          id={`l2-editor-${activeFile}`}
          rows={10}
          wrap={codeWrap ? "soft" : "off"}
          value={activeFileValue}
          onChange={(e) => onActiveFileValueChange(e.target.value)}
          className={toneCn(
            "tone-scrollbar min-w-0 max-w-full font-mono! leading-relaxed sm:text-[length:var(--tone-text-xs)]",
            !codeWrap && "overflow-x-auto whitespace-pre",
          )}
          aria-label={activeFileLabel}
        />

        {l2Result && (
          <ToneDescriptions
            bordered={false}
            columns={3}
            items={[
              {
                id: "l2-ver",
                label: t("devStudio.l2.version"),
                value: (
                  <ToneBadge tone="neutral" className="tone-tabular font-mono">
                    {l2Result.version}
                  </ToneBadge>
                ),
              },
              {
                id: "l2-builder",
                label: t("devStudio.l2.builderLabel"),
                value: (
                  <span className="tone-tabular">
                    {t("devStudio.l2.builderBadge", { builder: l2Result.builder })} ·{" "}
                    {formatArtifactBytes(l2Result.size_bytes)}
                  </span>
                ),
                mono: true,
              },
              ...(l2Result.sha256
                ? [
                    {
                      id: "l2-sha",
                      label: "SHA-256",
                      value: l2Result.sha256.slice(0, 12),
                      mono: true,
                    },
                  ]
                : []),
            ]}
          />
        )}
      </div>

      <ToneSeparator />

      {/* Clean Sandboxed Live Preview Pane */}
      <div className="min-w-0 space-y-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            <Code2
              className="h-4 w-4 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("devStudio.l2.previewTitle")}
          </div>
          {showPreviewFrame && sandboxBaseUrl && (
            <ToneToolbar
              wrap
              aria-label={t("devStudio.l2.previewTitle")}
              locale={toneLocale}
              className="max-w-full"
            >
              <ToneToolbarButton active={expandedPreview} onClick={onToggleExpandedPreview}>
                {expandedPreview ? (
                  <Minimize2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : (
                  <Maximize2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
                {expandedPreview
                  ? tOps("ops.devStudio.l2.compactPreview")
                  : tOps("ops.devStudio.l2.expandPreview")}
              </ToneToolbarButton>
              <ToneToolbarButton onClick={onReloadPreview}>
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("devStudio.l2.reloadPreview")}
              </ToneToolbarButton>
              <ToneToolbarSeparator />
              <ToneToolbarLink href={sandboxBaseUrl} target="_blank" rel="noreferrer">
                {t("devStudio.l2.openNewTab")}
                <ExternalLink
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneToolbarLink>
            </ToneToolbar>
          )}
        </div>

        {showPreviewFrame ? (
          <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]">
            <iframe
              key={`${app.slug}-${previewTick}`}
              title={`${app.name} L2 Sandbox Preview`}
              src={sandboxPreviewUrl}
              sandbox="allow-scripts allow-forms"
              className={toneCn(
                "w-full border-0 bg-[var(--tone-bg-surface)]",
                expandedPreview ? "h-[460px] sm:h-[520px]" : "h-[260px] sm:h-[320px]",
              )}
            />
          </div>
        ) : (
          <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] py-6">
            <ToneEmptyState
              compact
              illustration="empty"
              title={tOps("ops.devStudio.l2.unbuiltTitle")}
              description={tOps("ops.devStudio.l2.unbuiltDesc")}
              action={
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={buildingL2}
                  disabled={!entryHtml.trim()}
                  onClick={onBuildL2}
                >
                  <Hammer
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {buildingL2 ? t("devStudio.l2.building") : tOps("ops.devStudio.l2.buildNowBtn")}
                </ToneButton>
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}
