import { RotateCcw } from "lucide-react";
import type { KeyboardEvent } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTextarea } from "@/components/ui/textarea";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import type { AppReleaseItem } from "@/lib/api-workflows-studio";
import { useI18n } from "@/lib/i18n";
import type { DevAppItem, DevAppKind } from "@/types";

export interface DevStudioAppDialogsProps {
  appDialogOpen: boolean;
  onCloseAppDialog: () => void;
  creatingApp: boolean;
  appDialogError: string | null;
  onDismissAppDialogError: () => void;
  appSlug: string;
  onAppSlugChange: (val: string) => void;
  appName: string;
  onAppNameChange: (val: string) => void;
  appKind: DevAppKind;
  onAppKindChange: (val: DevAppKind) => void;
  appKindOptions: ReadonlyArray<ToneSelectOption>;
  appVersion: string;
  onAppVersionChange: (val: string) => void;
  appUpstream: string;
  onAppUpstreamChange: (val: string) => void;
  onCreateAppKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onCreateApp: () => void;

  publishTarget: DevAppItem | null;
  onClosePublish: () => void;
  publishingApp: boolean;
  publishError: string | null;
  onDismissPublishError: () => void;
  publishVersion: string;
  onPublishVersionChange: (val: string) => void;
  publishNotes: string;
  onPublishNotesChange: (val: string) => void;
  onPublishKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onPublishApp: () => void;

  rollbackTarget: DevAppItem | null;
  rollingBackId: string | null;
  onCloseRollback: () => void;
  onRollbackApp: () => Promise<void>;

  releasesTarget: DevAppItem | null;
  releasesList: AppReleaseItem[];
  releasesLoading: boolean;
  onCloseReleases: () => void;
  onRollbackToVersion: (app: DevAppItem, targetVersion: string) => void;

  deleteAppTarget: DevAppItem | null;
  deletingApp: boolean;
  onCloseDeleteApp: () => void;
  onDeleteApp: () => void;
}

export function DevStudioAppDialogs({
  appDialogOpen,
  onCloseAppDialog,
  creatingApp,
  appDialogError,
  onDismissAppDialogError,
  appSlug,
  onAppSlugChange,
  appName,
  onAppNameChange,
  appKind,
  onAppKindChange,
  appKindOptions,
  appVersion,
  onAppVersionChange,
  appUpstream,
  onAppUpstreamChange,
  onCreateAppKeyDown,
  onCreateApp,
  publishTarget,
  onClosePublish,
  publishingApp,
  publishError,
  onDismissPublishError,
  publishVersion,
  onPublishVersionChange,
  publishNotes,
  onPublishNotesChange,
  onPublishKeyDown,
  onPublishApp,
  rollbackTarget,
  rollingBackId,
  onCloseRollback,
  onRollbackApp,
  releasesTarget,
  releasesList,
  releasesLoading,
  onCloseReleases,
  onRollbackToVersion,
  deleteAppTarget,
  deletingApp,
  onCloseDeleteApp,
  onDeleteApp,
}: DevStudioAppDialogsProps) {
  const { toneLocale, t } = useI18n();

  return (
    <>
      {/* Create App Dialog */}
      <ToneDialog
        open={appDialogOpen}
        onClose={() => {
          if (!creatingApp) onCloseAppDialog();
        }}
        closeDisabled={creatingApp}
        title={t("devStudio.apps.dialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingApp}
              onClick={onCloseAppDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton variant="primary" size="sm" loading={creatingApp} onClick={onCreateApp}>
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {appDialogError && (
            <ToneAlert
              tone="destructive"
              title={t("devStudio.apps.createFailedTitle")}
              dismissible
              onDismiss={onDismissAppDialogError}
            >
              {appDialogError}
            </ToneAlert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="dev-app-slug" label={t("devStudio.apps.dialog.slug")} required>
              <ToneInput
                id="dev-app-slug"
                value={appSlug}
                onChange={(e) => onAppSlugChange(e.target.value)}
                onKeyDown={onCreateAppKeyDown}
                placeholder={t("devStudio.apps.dialog.slugPlaceholder")}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="dev-app-name" label={t("devStudio.apps.dialog.name")} required>
              <ToneInput
                id="dev-app-name"
                value={appName}
                onChange={(e) => onAppNameChange(e.target.value)}
                onKeyDown={onCreateAppKeyDown}
                placeholder={t("devStudio.apps.dialog.namePlaceholder")}
              />
            </ToneField>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="dev-app-kind" label={t("devStudio.apps.dialog.kind")}>
              <ToneSelect
                id="dev-app-kind"
                value={appKind}
                onValueChange={(v) => onAppKindChange(v as DevAppKind)}
                options={appKindOptions}
                aria-label={t("devStudio.apps.dialog.kind")}
              />
            </ToneField>
            <ToneField controlId="dev-app-ver" label={t("devStudio.apps.dialog.version")}>
              <ToneInput
                id="dev-app-ver"
                value={appVersion}
                onChange={(e) => onAppVersionChange(e.target.value)}
                onKeyDown={onCreateAppKeyDown}
                className="font-mono"
              />
            </ToneField>
          </div>
          <ToneField
            controlId="dev-app-upstream"
            label={t("devStudio.apps.dialog.upstreamUrl")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="dev-app-upstream"
              value={appUpstream}
              onChange={(e) => onAppUpstreamChange(e.target.value)}
              onKeyDown={onCreateAppKeyDown}
              placeholder="http://my-app:3000"
              className="font-mono"
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Publish Release Dialog */}
      <ToneDialog
        open={publishTarget !== null}
        onClose={() => {
          if (!publishingApp) onClosePublish();
        }}
        closeDisabled={publishingApp}
        title={
          publishTarget ? t("devStudio.apps.publishDialog.title", { name: publishTarget.name }) : ""
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={publishingApp}
              onClick={onClosePublish}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={publishingApp}
              disabled={!publishVersion.trim()}
              onClick={onPublishApp}
            >
              {t("devStudio.apps.publishDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {publishError && (
            <ToneAlert
              tone="destructive"
              title={t("devStudio.apps.publishFailedTitle")}
              dismissible
              onDismiss={onDismissPublishError}
            >
              {publishError}
            </ToneAlert>
          )}
          <ToneField
            controlId="publish-ver"
            label={t("devStudio.apps.publishDialog.version")}
            required
          >
            <ToneInput
              id="publish-ver"
              value={publishVersion}
              onChange={(e) => onPublishVersionChange(e.target.value)}
              onKeyDown={onPublishKeyDown}
              placeholder={t("devStudio.apps.publishDialog.versionPlaceholder")}
              className="font-mono"
            />
          </ToneField>
          <ToneField
            controlId="publish-notes"
            label={t("devStudio.apps.publishDialog.notes")}
            optionalLabel={t("common.optional")}
          >
            <ToneTextarea
              id="publish-notes"
              rows={3}
              value={publishNotes}
              onChange={(e) => onPublishNotesChange(e.target.value)}
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Rollback App Slide-to-Confirm Dialog */}
      <ToneDialog
        open={rollbackTarget !== null}
        onClose={() => {
          if (!rollingBackId) onCloseRollback();
        }}
        closeDisabled={rollingBackId !== null}
        title={t("devStudio.apps.rollbackBtn")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={rollingBackId !== null}
            onClick={onCloseRollback}
          >
            {t("common.cancel")}
          </ToneButton>
        }
      >
        <div className="space-y-4">
          {rollbackTarget && (
            <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {t("devStudio.apps.rollbackConfirm", {
                name: rollbackTarget.name,
                current: rollbackTarget.current_version || rollbackTarget.version || "v1.0.0",
                target: rollbackTarget.previous_version || t("devStudio.apps.rollbackPrevFallback"),
              })}
            </p>
          )}
          <ToneSlideToConfirm
            size="md"
            disabled={rollingBackId !== null}
            locale={toneLocale}
            ariaLabel={t("devStudio.apps.rollbackBtn")}
            label={t("devStudio.apps.rollbackSlideLabel")}
            onConfirm={onRollbackApp}
          />
        </div>
      </ToneDialog>

      {/* Release History & Arbitrary-Version Rollback Dialog */}
      <ToneDialog
        open={releasesTarget !== null}
        onClose={onCloseReleases}
        title={
          releasesTarget ? t("devStudio.apps.releasesTitle", { name: releasesTarget.name }) : ""
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <ToneButton variant="secondary" size="sm" onClick={onCloseReleases}>
            {t("common.close")}
          </ToneButton>
        }
      >
        {releasesLoading ? (
          <div className="flex min-h-[120px] items-center justify-center">
            <ToneSpinner size="sm" />
          </div>
        ) : releasesList.length === 0 ? (
          <ToneEmptyState
            compact
            illustration={<DevstudioBlocksIllustration size="sm" animated />}
            title={t("devStudio.apps.releasesEmpty")}
          />
        ) : (
          <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
            {releasesList.map((rel) => {
              const isActive = rel.version === releasesTarget?.current_version;
              return (
                <div
                  key={rel.id}
                  className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-[var(--tone-ink)]">
                        {rel.version}
                      </span>
                      <ToneBadge tone={isActive ? "success" : "neutral"} className="text-xs">
                        {isActive ? t("devStudio.apps.releaseActive") : rel.status}
                      </ToneBadge>
                    </div>
                    {rel.notes && (
                      <p className="break-words text-sm text-[var(--tone-ink-muted)]">
                        {rel.notes}
                      </p>
                    )}
                    <p className="tone-tabular break-all font-mono text-sm text-[var(--tone-ink-muted)]">
                      {new Date(rel.created_at).toLocaleString()}
                      {rel.artifact_sha256 ? ` · sha256:${rel.artifact_sha256.slice(0, 12)}` : ""}
                    </p>
                  </div>
                  {!isActive && releasesTarget && (
                    <ToneButton
                      size="xs"
                      variant="secondary"
                      className="tone-touch-target shrink-0 self-start sm:self-center"
                      loading={rollingBackId === releasesTarget.id}
                      onClick={() => onRollbackToVersion(releasesTarget, rel.version)}
                    >
                      <RotateCcw className="mr-1 h-3 w-3" />
                      {t("devStudio.apps.rollbackToVersionBtn")}
                    </ToneButton>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </ToneDialog>

      {/* Delete App Confirm Dialog */}
      <ToneConfirmDialog
        open={Boolean(deleteAppTarget)}
        onClose={onCloseDeleteApp}
        title={t("devStudio.apps.deleteConfirmTitle")}
        message={
          deleteAppTarget
            ? t("devStudio.apps.deleteConfirmMessage", {
                name: deleteAppTarget.name,
                slug: deleteAppTarget.slug,
              })
            : ""
        }
        confirmLabel={deletingApp ? t("common.deleting") : t("devStudio.apps.deleteConfirmBtn")}
        destructive
        loading={deletingApp}
        locale={toneLocale}
        onConfirm={onDeleteApp}
      />
    </>
  );
}
