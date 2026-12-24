import { CatalogPickerDialog } from "@/components/CatalogPickerDialog";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { CatalogEntry, ModelProvider } from "@/types";

export interface GatewayDialogsProps {
  catalogOpen: boolean;
  onCloseCatalog: () => void;
  onSelectCatalogEntry: (entry: CatalogEntry) => void;
  onSelectCustomProvider: () => void;
  pendingSwitchOpen: boolean;
  onCloseSwitchConfirm: () => void;
  onConfirmSwitch: () => void;
  pendingDelete: ModelProvider | null;
  deleting: boolean;
  onCloseDelete: () => void;
  onConfirmDelete: () => void;
}

export function GatewayDialogs({
  catalogOpen,
  onCloseCatalog,
  onSelectCatalogEntry,
  onSelectCustomProvider,
  pendingSwitchOpen,
  onCloseSwitchConfirm,
  onConfirmSwitch,
  pendingDelete,
  deleting,
  onCloseDelete,
  onConfirmDelete,
}: GatewayDialogsProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  return (
    <>
      <CatalogPickerDialog
        open={catalogOpen}
        onClose={onCloseCatalog}
        onSelect={onSelectCatalogEntry}
        onSelectCustom={onSelectCustomProvider}
      />

      <ToneConfirmDialog
        open={pendingSwitchOpen}
        onClose={onCloseSwitchConfirm}
        onConfirm={onConfirmSwitch}
        title={tOps("ops.settings.providers.unsavedTitle")}
        message={tOps("ops.settings.providers.unsavedMessage")}
        confirmLabel={tOps("ops.settings.providers.discardBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={pendingDelete !== null}
        onClose={onCloseDelete}
        onConfirm={onConfirmDelete}
        title={t("settings.providers.deleteTitle")}
        message={
          pendingDelete
            ? t("settings.providers.deleteConfirm", {
                name: pendingDelete.name || pendingDelete.slug,
              })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />
    </>
  );
}
