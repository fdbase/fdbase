import { useMemo, useState } from "react";

import { shellApi } from "@/api/shell";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { deriveSafeSlug, formatHumanError, isConflictError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import { useOptionalShellAuth } from "@/shell/shell-hooks";
import type { SpaceKind, SpaceSummary } from "@/types";

export interface CreateSpaceDialogProps {
  open: boolean;
  isPersonalMode?: boolean;
  onClose: () => void;
  onCreated: (created: SpaceSummary) => Promise<void> | void;
}

/**
 * Lazy-loaded Create Space dialog: keeps ToneDialog, ToneSelect, ToneField, ToneInput,
 * ToneAlert, and their `@base-ui/react/{dialog,alert-dialog,select,field}` & `useAnimate`
 * dependencies completely out of the initial entry shell bundle.
 */
export function CreateSpaceDialog({
  open,
  isPersonalMode,
  onClose,
  onCreated,
}: CreateSpaceDialogProps) {
  const { t, toneLocale } = useI18n();
  const shellAuth = useOptionalShellAuth();
  const isPersonal = isPersonalMode ?? shellAuth?.isPersonalMode ?? false;
  const defaultKind: SpaceKind = isPersonal ? "personal" : "department";
  const [newName, setNewName] = useState("");
  const [customSlug, setCustomSlug] = useState("");
  const [selectedKind, setSelectedKind] = useState<SpaceKind | null>(null);
  const newKind: SpaceKind =
    selectedKind &&
    (!isPersonal || (selectedKind !== "department" && selectedKind !== "enterprise"))
      ? selectedKind
      : defaultKind;
  const [newDesc, setNewDesc] = useState("");
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [createError, setCreateError] = useState<{
    message: string;
    technicalDetail?: string;
  } | null>(null);

  const spaceKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      isPersonal
        ? [
            { value: "personal", label: t("space.kindOption.personal") },
            { value: "project", label: t("space.kindOption.project") },
          ]
        : [
            { value: "department", label: t("space.kindOption.department") },
            { value: "enterprise", label: t("space.kindOption.enterprise") },
            { value: "project", label: t("space.kindOption.project") },
            { value: "personal", label: t("space.kindOption.personal") },
          ],
    [isPersonal, t],
  );

  const autoSlugPreview = useMemo(
    () => (newName.trim() ? deriveSafeSlug(newName, "space") : ""),
    [newName],
  );

  async function handleCreateSpace() {
    if (creatingSpace) return;
    const name = newName.trim();
    const manualSlug = customSlug.trim();
    if (!name) {
      setCreateError({ message: t("space.dialog.requiredError") });
      return;
    }
    setCreatingSpace(true);
    setCreateError(null);
    try {
      let created: SpaceSummary | null = null;
      const maxAttempts = manualSlug ? 1 : 3;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const candidateSlug = manualSlug || deriveSafeSlug(name, "space", attempt);
        try {
          created = await shellApi.createSpace({
            slug: candidateSlug,
            name,
            kind: newKind,
            description: newDesc.trim(),
          });
          break;
        } catch (err) {
          if (!manualSlug && isConflictError(err) && attempt < maxAttempts - 1) {
            continue;
          }
          throw err;
        }
      }
      if (!created) return;
      setCustomSlug("");
      setNewName("");
      setNewDesc("");
      setSelectedKind(null);
      onClose();
      await onCreated(created);
      toneToast.success(t("space.dialog.createdToast", { name: created.name }));
    } catch (err) {
      const presented = formatHumanError(err, t, "space.dialog.createFailed");
      setCreateError({
        message: presented.message,
        technicalDetail: presented.technicalDetail,
      });
    } finally {
      setCreatingSpace(false);
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!creatingSpace) {
          setCreateError(null);
          onClose();
        }
      }}
      closeDisabled={creatingSpace}
      title={t("space.dialog.title")}
      locale={toneLocale}
      maxWidth="md"
      footer={
        <>
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={creatingSpace}
            onClick={() => {
              setCreateError(null);
              onClose();
            }}
          >
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            loading={creatingSpace}
            onClick={() => void handleCreateSpace()}
          >
            {t("space.dialog.submit")}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-4">
        {createError && (
          <ToneAlert
            tone="destructive"
            title={t("space.dialog.createFailed")}
            locale={toneLocale}
            dismissible
            onDismiss={() => setCreateError(null)}
          >
            <div className="space-y-2">
              <p>{createError.message}</p>
              {createError.technicalDetail && (
                <ToneL2Disclosure
                  label={t("l2.technicalDetails")}
                  copyValue={createError.technicalDetail}
                  copyLabel={t("l2.copyDiagnostics")}
                  locale={toneLocale}
                >
                  <pre className="whitespace-pre-wrap break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {createError.technicalDetail}
                  </pre>
                </ToneL2Disclosure>
              )}
            </div>
          </ToneAlert>
        )}

        <ToneField
          htmlFor="space-name"
          label={t("space.dialog.name")}
          required
          invalid={Boolean(createError && !newName.trim())}
        >
          <ToneInput
            id="space-name"
            value={newName}
            autoFocus
            onChange={(e) => {
              setNewName(e.target.value);
              if (createError) setCreateError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                void handleCreateSpace();
              }
            }}
            placeholder={t("space.dialog.namePlaceholder")}
            error={Boolean(createError && !newName.trim())}
          />
        </ToneField>

        <ToneField htmlFor="space-kind" label={t("space.dialog.kind")}>
          <ToneSelect
            id="space-kind"
            value={newKind}
            onValueChange={(val) => setSelectedKind(val as SpaceKind)}
            options={spaceKindOptions}
            aria-label={t("space.dialog.kind")}
          />
        </ToneField>

        <ToneField
          htmlFor="space-desc"
          label={t("space.dialog.desc")}
          optionalLabel={t("common.optional")}
        >
          <ToneInput
            id="space-desc"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                void handleCreateSpace();
              }
            }}
            placeholder={t("space.dialog.descPlaceholder")}
          />
        </ToneField>

        <ToneL2Disclosure
          label={t("l2.advancedIdentifier")}
          count={customSlug.trim() ? 1 : undefined}
          locale={toneLocale}
        >
          <ToneField
            htmlFor="space-slug"
            label={t("space.dialog.slug")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="space-slug"
              value={customSlug}
              onChange={(e) => {
                setCustomSlug(e.target.value);
                if (createError) setCreateError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void handleCreateSpace();
                }
              }}
              placeholder={autoSlugPreview || t("space.dialog.slugPlaceholder")}
              className="font-mono"
            />
          </ToneField>
        </ToneL2Disclosure>
      </div>
    </ToneDialog>
  );
}
