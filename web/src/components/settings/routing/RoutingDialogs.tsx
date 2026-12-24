import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";

export interface RoutingDialogsProps {
  addAliasOpen: boolean;
  newAliasName: string;
  sanitizedNewAlias: string;
  onNewAliasNameChange: (val: string) => void;
  onCloseAddAlias: () => void;
  onConfirmAddAlias: () => void;
  pendingDeleteAlias: string | null;
  deletingAlias: string | null;
  slotLabel: (key: string) => string;
  onCloseDeleteAlias: () => void;
  onConfirmDeleteAlias: () => void;
}

export function RoutingDialogs({
  addAliasOpen,
  newAliasName,
  sanitizedNewAlias,
  onNewAliasNameChange,
  onCloseAddAlias,
  onConfirmAddAlias,
  pendingDeleteAlias,
  deletingAlias,
  slotLabel,
  onCloseDeleteAlias,
  onConfirmDeleteAlias,
}: RoutingDialogsProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  return (
    <>
      <ToneDialog
        open={addAliasOpen}
        onClose={onCloseAddAlias}
        title={t("fabric.routing.addCustomAlias")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneDialogAction variant="secondary" size="sm" onClick={onCloseAddAlias}>
              {t("common.cancel")}
            </ToneDialogAction>
            <ToneDialogAction
              variant="primary"
              size="sm"
              disabled={!sanitizedNewAlias}
              onClick={onConfirmAddAlias}
            >
              {t("common.create")}
            </ToneDialogAction>
          </>
        }
      >
        <ToneField
          controlId="routing-custom-alias-input"
          label={t("fabric.routing.customAliasLabel")}
        >
          <ToneInput
            id="routing-custom-alias-input"
            size="sm"
            autoFocus
            value={newAliasName}
            onChange={(e) => onNewAliasNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                onConfirmAddAlias();
              }
            }}
            placeholder={t("fabric.routing.customAliasPlaceholder")}
            className="font-mono"
          />
        </ToneField>
      </ToneDialog>

      <ToneConfirmDialog
        open={pendingDeleteAlias !== null}
        onClose={onCloseDeleteAlias}
        onConfirm={onConfirmDeleteAlias}
        title={t("fabric.routing.deleteAlias")}
        message={
          pendingDeleteAlias
            ? tOps("ops.settings.aliases.deleteConfirm", {
                label: slotLabel(pendingDeleteAlias),
                alias: pendingDeleteAlias,
              })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingAlias !== null}
        locale={toneLocale}
      />
    </>
  );
}
