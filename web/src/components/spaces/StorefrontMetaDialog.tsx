import { ToneAlert } from "@/components/ui/alert";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { useI18n } from "@/lib/i18n";

export interface StorefrontMetaDialogProps {
  open: boolean;
  saving: boolean;
  error: string | null;
  title: string;
  summary: string;
  portalVisible: boolean;
  storefrontFilePath: string;
  onClose: () => void;
  onDismissError: () => void;
  onChangeTitle: (val: string) => void;
  onChangeSummary: (val: string) => void;
  onChangePortalVisible: (val: boolean) => void;
  onChangeStorefrontFilePath: (val: string) => void;
  onSave: () => void;
}

export function StorefrontMetaDialog({
  open,
  saving,
  error,
  title,
  summary,
  portalVisible,
  storefrontFilePath,
  onClose,
  onDismissError,
  onChangeTitle,
  onChangeSummary,
  onChangePortalVisible,
  onChangeStorefrontFilePath,
  onSave,
}: StorefrontMetaDialogProps) {
  const { t, toneLocale } = useI18n();

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      closeDisabled={saving}
      title={t("kbLiving.storefront.editMeta")}
      maxWidth="sm"
      locale={toneLocale}
      footer={
        <>
          <ToneDialogAction variant="ghost" disabled={saving} onClick={onClose}>
            {t("common.cancel")}
          </ToneDialogAction>
          <ToneDialogAction variant="primary" loading={saving} onClick={onSave}>
            {t("kbLiving.storefront.saveMeta")}
          </ToneDialogAction>
        </>
      }
    >
      <div className="space-y-3.5">
        {error && (
          <ToneAlert tone="destructive" dismissible onDismiss={onDismissError}>
            {error}
          </ToneAlert>
        )}
        <div className="space-y-1.5">
          <ToneLabel htmlFor="folder-meta-title">{t("kbLiving.storefront.titleLabel")}</ToneLabel>
          <ToneInput
            id="folder-meta-title"
            disabled={saving}
            value={title}
            onChange={(e) => onChangeTitle(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <ToneLabel htmlFor="folder-meta-summary">
            {t("kbLiving.storefront.summaryLabel")}
          </ToneLabel>
          <ToneTextarea
            id="folder-meta-summary"
            rows={3}
            disabled={saving}
            value={summary}
            placeholder={t("kbLiving.storefront.summaryPlaceholder")}
            onChange={(e) => onChangeSummary(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <ToneLabel htmlFor="folder-meta-storefront-path">
            {t("kbLiving.storefront.storefrontPathLabel")}
          </ToneLabel>
          <ToneInput
            id="folder-meta-storefront-path"
            size="sm"
            disabled={saving}
            value={storefrontFilePath}
            placeholder={t("kbLiving.storefront.storefrontPathPlaceholder")}
            onChange={(e) => onChangeStorefrontFilePath(e.target.value)}
            className="font-mono"
          />
        </div>
        <div className="space-y-1 pt-1">
          <ToneSwitch
            checked={portalVisible}
            disabled={saving}
            onCheckedChange={onChangePortalVisible}
            label={t("kbLiving.storefront.portalVisibleLabel")}
          />
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("kbLiving.storefront.portalVisibleHint")}
          </p>
        </div>
      </div>
    </ToneDialog>
  );
}
