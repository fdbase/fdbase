import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTextarea } from "@/components/ui/textarea";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ProjectVisibility } from "@/types";

import { PROJECT_SLUG_RE, slugifyNameClient } from "./project-utils";

export interface ProjectCreateDialogProps {
  open: boolean;
  creatingProject: boolean;
  createError: string | null;
  newName: string;
  newSlug: string;
  slugTouched: boolean;
  newVisibility: ProjectVisibility;
  newBrief: string;
  visibilityOptions: ReadonlyArray<ToneSegmentedOption<ProjectVisibility>>;
  onClose: () => void;
  onClearError: () => void;
  onChangeName: (name: string) => void;
  onChangeSlug: (slug: string, touched?: boolean) => void;
  onChangeVisibility: (vis: ProjectVisibility) => void;
  onChangeBrief: (brief: string) => void;
  onConfirm: () => void;
}

export function ProjectCreateDialog({
  open,
  creatingProject,
  createError,
  newName,
  newSlug,
  slugTouched,
  newVisibility,
  newBrief,
  visibilityOptions,
  onClose,
  onClearError,
  onChangeName,
  onChangeSlug,
  onChangeVisibility,
  onChangeBrief,
  onConfirm,
}: ProjectCreateDialogProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!creatingProject) onClose();
      }}
      closeDisabled={creatingProject}
      title={t("projects.dialog.createTitle")}
      maxWidth="md"
      locale={toneLocale}
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={creatingProject} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton variant="primary" size="sm" loading={creatingProject} onClick={onConfirm}>
            {t("common.create")}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-4">
        {createError && (
          <ToneAlert
            tone="destructive"
            title={toneLocale === "zh" ? "创建项目失败" : "Could not create project"}
            dismissible
            onDismiss={onClearError}
          >
            {createError}
          </ToneAlert>
        )}

        <div className="space-y-3">
          <ToneField
            htmlFor="proj-name"
            label={t("projects.dialog.name")}
            required
            invalid={Boolean(createError && !newName.trim())}
          >
            <ToneInput
              id="proj-name"
              value={newName}
              onChange={(e) => {
                const val = e.target.value;
                onChangeName(val);
                if (!slugTouched) {
                  onChangeSlug(slugifyNameClient(val), false);
                }
                if (createError) onClearError();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  onConfirm();
                }
              }}
              placeholder={t("projects.dialog.namePlaceholder")}
              error={Boolean(createError && !newName.trim())}
            />
          </ToneField>

          <ToneL2Disclosure
            label={t("l2.advancedIdentifier")}
            count={slugTouched && newSlug.trim() ? 1 : undefined}
            open={Boolean(newSlug.trim() && !PROJECT_SLUG_RE.test(newSlug.trim())) || undefined}
            locale={toneLocale}
          >
            <ToneField
              htmlFor="proj-slug"
              label={t("projects.dialog.slug")}
              optionalLabel={t("common.optional")}
              description={td("projects.ext.slugAutoHint")}
              invalid={Boolean(newSlug.trim() && !PROJECT_SLUG_RE.test(newSlug.trim()))}
            >
              <ToneInput
                id="proj-slug"
                value={newSlug}
                onChange={(e) => {
                  onChangeSlug(e.target.value, true);
                  if (createError) onClearError();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    onConfirm();
                  }
                }}
                placeholder={t("projects.dialog.slugPlaceholder")}
                className="font-mono"
                error={Boolean(newSlug.trim() && !PROJECT_SLUG_RE.test(newSlug.trim()))}
              />
            </ToneField>
          </ToneL2Disclosure>
        </div>

        <div className="space-y-1.5">
          <ToneLabel>{t("projects.dialog.visibility")}</ToneLabel>
          <ToneSegmentedControl
            aria-label={t("projects.dialog.visibility")}
            size="sm"
            options={visibilityOptions}
            value={newVisibility}
            onChange={onChangeVisibility}
          />
        </div>

        <ToneSeparator />

        <div className="space-y-1.5">
          <ToneLabel htmlFor="proj-brief" optionalLabel={t("common.optional")}>
            {t("projects.dialog.brief")}
          </ToneLabel>
          <ToneTextarea
            id="proj-brief"
            rows={4}
            value={newBrief}
            onChange={(e) => onChangeBrief(e.target.value)}
            placeholder={t("projects.briefPlaceholder")}
          />
        </div>
      </div>
    </ToneDialog>
  );
}
