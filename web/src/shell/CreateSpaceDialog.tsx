import { useMemo, useState } from "react";

import { shellApi } from "@/api/shell";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { SpaceKind, SpaceSummary } from "@/types";

export interface CreateSpaceDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (created: SpaceSummary) => Promise<void> | void;
}

/**
 * Lazy-loaded Create Space dialog: keeps ToneDialog, ToneSelect, ToneField, ToneInput,
 * ToneAlert, and their `@base-ui/react/{dialog,alert-dialog,select,field}` & `useAnimate`
 * dependencies completely out of the initial entry shell bundle.
 */
export function CreateSpaceDialog({ open, onClose, onCreated }: CreateSpaceDialogProps) {
  const { t, toneLocale } = useI18n();
  const [newSlug, setNewSlug] = useState("");
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<SpaceKind>("department");
  const [newDesc, setNewDesc] = useState("");
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const spaceKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "department", label: t("space.kindOption.department") },
      { value: "enterprise", label: t("space.kindOption.enterprise") },
      { value: "project", label: t("space.kindOption.project") },
      { value: "personal", label: t("space.kindOption.personal") },
    ],
    [t],
  );

  async function handleCreateSpace() {
    if (creatingSpace) return;
    const slug = newSlug.trim();
    const name = newName.trim();
    if (!slug || !name) {
      setCreateError(t("space.dialog.requiredError"));
      return;
    }
    setCreatingSpace(true);
    setCreateError(null);
    try {
      const created = await shellApi.createSpace({
        slug,
        name,
        kind: newKind,
        description: newDesc.trim(),
      });
      setNewSlug("");
      setNewName("");
      setNewDesc("");
      setNewKind("department");
      onClose();
      await onCreated(created);
      toneToast.success(t("space.dialog.createdToast", { name: created.name }));
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t("space.dialog.createFailed"));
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
            {createError}
          </ToneAlert>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <ToneField
            htmlFor="space-slug"
            label={t("space.dialog.slug")}
            required
            invalid={Boolean(createError && !newSlug.trim())}
          >
            <ToneInput
              id="space-slug"
              value={newSlug}
              onChange={(e) => {
                setNewSlug(e.target.value);
                if (createError) setCreateError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void handleCreateSpace();
                }
              }}
              placeholder={t("space.dialog.slugPlaceholder")}
              className="font-mono"
              error={Boolean(createError && !newSlug.trim())}
            />
          </ToneField>

          <ToneField
            htmlFor="space-name"
            label={t("space.dialog.name")}
            required
            invalid={Boolean(createError && !newName.trim())}
          >
            <ToneInput
              id="space-name"
              value={newName}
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
        </div>

        <ToneField htmlFor="space-kind" label={t("space.dialog.kind")}>
          <ToneSelect
            id="space-kind"
            value={newKind}
            onValueChange={(val) => setNewKind(val as SpaceKind)}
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
      </div>
    </ToneDialog>
  );
}
