import type { KeyboardEvent } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { ComputeNodeEnrollResponse } from "@/types";

import { buildComputeNodeWsCommand } from "./runtimes-utils";

export interface RuntimesEnrollDialogProps {
  open: boolean;
  enrolling: boolean;
  enrollSlug: string;
  enrollName: string;
  enrollScope: "personal" | "org";
  enrollError: string | null;
  enrollResult: ComputeNodeEnrollResponse | null;
  canEnrollOrgNode: boolean;
  scopeOptions: ReadonlyArray<ToneSegmentedOption<"personal" | "org">>;
  onClose: () => void;
  onEnrollSlugChange: (val: string) => void;
  onEnrollNameChange: (val: string) => void;
  onEnrollScopeChange: (val: "personal" | "org") => void;
  onDismissError: () => void;
  onSubmit: () => void;
}

export function RuntimesEnrollDialog({
  open,
  enrolling,
  enrollSlug,
  enrollName,
  enrollScope,
  enrollError,
  enrollResult,
  canEnrollOrgNode,
  scopeOptions,
  onClose,
  onEnrollSlugChange,
  onEnrollNameChange,
  onEnrollScopeChange,
  onDismissError,
  onSubmit,
}: RuntimesEnrollDialogProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  function handleEnrollKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (enrollSlug.trim()) {
        onSubmit();
      }
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!enrolling) onClose();
      }}
      closeDisabled={enrolling}
      title={t("fabric.engines.enrollTitle")}
      maxWidth="md"
      locale={toneLocale}
      footer={
        enrollResult ? (
          <ToneButton variant="primary" size="sm" onClick={onClose}>
            {t("common.close")}
          </ToneButton>
        ) : (
          <>
            <ToneButton variant="secondary" size="sm" disabled={enrolling} onClick={onClose}>
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={enrolling}
              disabled={!enrollSlug.trim()}
              onClick={onSubmit}
            >
              {t("fabric.engines.enrollSubmit")}
            </ToneButton>
          </>
        )
      }
    >
      {enrollResult ? (
        <div className="space-y-3.5">
          <ToneCallout tone="warning" title={null} locale={toneLocale}>
            {t("fabric.engines.enrollTokenNotice")}
          </ToneCallout>

          <ToneField label={tOps("ops.settings.runtimes.nodeTokenLabel")}>
            <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                {enrollResult.node_token}
              </code>
              <div className="shrink-0">
                <ToneCopyButton
                  value={enrollResult.node_token}
                  label={t("settings.ops.copy")}
                  copiedLabel={t("settings.ops.copied")}
                  size="sm"
                  locale={toneLocale}
                />
              </div>
            </div>
          </ToneField>

          {(() => {
            const { fullWsUrl, cliCmd } = buildComputeNodeWsCommand(
              enrollResult.ws_path,
              enrollResult.node_token,
              typeof window !== "undefined" ? window.location : undefined,
            );
            return (
              <>
                <ToneField label={tOps("ops.settings.runtimes.fullWsUrlLabel")}>
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                    <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                      {fullWsUrl}
                    </code>
                    <div className="shrink-0">
                      <ToneCopyButton
                        value={fullWsUrl}
                        label={t("settings.ops.copy")}
                        copiedLabel={t("settings.ops.copied")}
                        size="sm"
                        locale={toneLocale}
                      />
                    </div>
                  </div>
                </ToneField>

                <ToneField label={tOps("ops.settings.runtimes.cliCommandLabel")}>
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                    <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {cliCmd}
                    </code>
                    <div className="shrink-0">
                      <ToneCopyButton
                        value={cliCmd}
                        label={t("settings.ops.copy")}
                        copiedLabel={t("settings.ops.copied")}
                        size="sm"
                        locale={toneLocale}
                      />
                    </div>
                  </div>
                </ToneField>
              </>
            );
          })()}
        </div>
      ) : (
        <div className="space-y-3.5">
          {enrollError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "节点注册失败" : "Node enrollment failed"}
              dismissible
              onDismiss={onDismissError}
            >
              {enrollError}
            </ToneAlert>
          )}

          <ToneField controlId="enroll-slug" label={t("fabric.engines.enrollSlug")} required>
            <ToneInput
              id="enroll-slug"
              size="sm"
              value={enrollSlug}
              onChange={(e) => onEnrollSlugChange(e.target.value)}
              onKeyDown={handleEnrollKeyDown}
              placeholder={t("fabric.engines.enrollSlugPlaceholder")}
              className="font-mono"
            />
          </ToneField>

          <ToneField controlId="enroll-name" label={t("fabric.engines.enrollName")}>
            <ToneInput
              id="enroll-name"
              size="sm"
              value={enrollName}
              onChange={(e) => onEnrollNameChange(e.target.value)}
              onKeyDown={handleEnrollKeyDown}
              placeholder={t("fabric.engines.enrollNamePlaceholder")}
            />
          </ToneField>

          {canEnrollOrgNode && (
            <ToneField label={t("fabric.engines.enrollScope")}>
              <ToneSegmentedControl
                aria-label={t("fabric.engines.enrollScope")}
                size="sm"
                options={scopeOptions}
                value={enrollScope}
                onChange={onEnrollScopeChange}
              />
            </ToneField>
          )}
        </div>
      )}
    </ToneDialog>
  );
}
