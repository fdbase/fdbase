import { Plus, Trash2 } from "lucide-react";
import { type KeyboardEvent, useEffect, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { OIDCProviderItem } from "@/types";

export interface SettingsOidcSectionProps {
  refreshTick?: number;
}

export function SettingsOidcSection({ refreshTick = 0 }: SettingsOidcSectionProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  const [oidcProviders, setOidcProviders] = useState<OIDCProviderItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [oidcDialogOpen, setOidcDialogOpen] = useState(false);
  const [savingOidc, setSavingOidc] = useState(false);
  const [oidcFormError, setOidcFormError] = useState<string | null>(null);
  const [oidcSlug, setOidcSlug] = useState("");
  const [oidcDisplayName, setOidcDisplayName] = useState("");
  const [oidcIssuerUrl, setOidcIssuerUrl] = useState("");
  const [oidcClientId, setOidcClientId] = useState("");
  const [oidcClientSecret, setOidcClientSecret] = useState("");
  const [oidcAutoProvision, setOidcAutoProvision] = useState(true);
  const [oidcEnabled, setOidcEnabled] = useState(true);
  const [togglingOidcSlug, setTogglingOidcSlug] = useState<string | null>(null);
  const [deleteOidcTarget, setDeleteOidcTarget] = useState<OIDCProviderItem | null>(null);
  const [deletingOidc, setDeletingOidc] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .listPublicOIDCProviders(true)
      .then((list) => {
        if (active) {
          setOidcProviders(list);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      active = false;
    };
  }, [refreshTick]);

  function openNewOidcDialog() {
    setOidcFormError(null);
    setOidcSlug("");
    setOidcDisplayName("");
    setOidcIssuerUrl("");
    setOidcClientId("");
    setOidcClientSecret("");
    setOidcAutoProvision(true);
    setOidcEnabled(true);
    setOidcDialogOpen(true);
  }

  async function handleSaveOidc() {
    if (savingOidc) return;
    const slug = oidcSlug.trim();
    const displayName = oidcDisplayName.trim();
    const issuerUrl = oidcIssuerUrl.trim();
    const clientId = oidcClientId.trim();
    if (!slug || !displayName || !issuerUrl || !clientId) {
      setOidcFormError(t("settings.ops.oidc.requiredError"));
      return;
    }

    setSavingOidc(true);
    setOidcFormError(null);
    try {
      const saved = await api.upsertOIDCProvider({
        slug,
        display_name: displayName,
        issuer_url: issuerUrl,
        client_id: clientId,
        ...(oidcClientSecret.trim() ? { client_secret: oidcClientSecret.trim() } : {}),
        auto_provision: oidcAutoProvision,
        enabled: oidcEnabled,
      });
      setOidcProviders((prev) => {
        const exists = prev.some((p) => p.slug === saved.slug);
        return exists ? prev.map((p) => (p.slug === saved.slug ? saved : p)) : [saved, ...prev];
      });
      setOidcClientSecret("");
      setOidcDialogOpen(false);
      toneToast.success(t("settings.ops.oidc.savedToast", { name: saved.display_name }));
    } catch (err) {
      setOidcFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingOidc(false);
    }
  }

  async function handleToggleOidc(provider: OIDCProviderItem) {
    if (togglingOidcSlug) return;
    setTogglingOidcSlug(provider.slug);
    setError(null);
    try {
      const updated = await api.upsertOIDCProvider({
        slug: provider.slug,
        display_name: provider.display_name,
        issuer_url: provider.issuer_url || "",
        client_id: provider.client_id || "",
        auto_provision: provider.auto_provision ?? false,
        default_role: provider.default_role,
        enabled: !provider.enabled,
      });
      setOidcProviders((prev) => prev.map((p) => (p.slug === provider.slug ? updated : p)));
      toneToast.success(t("settings.ops.oidc.toggledToast", { name: updated.display_name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingOidcSlug(null);
    }
  }

  async function handleDeleteOidc() {
    if (!deleteOidcTarget || deletingOidc) return;
    setDeletingOidc(true);
    setError(null);
    try {
      await api.deleteOIDCProvider(deleteOidcTarget.slug);
      setOidcProviders((prev) => prev.filter((p) => p.slug !== deleteOidcTarget.slug));
      toneToast.success(
        t("settings.ops.oidc.deletedToast", { name: deleteOidcTarget.display_name }),
      );
      setDeleteOidcTarget(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toneToast.error(msg);
      setDeleteOidcTarget(null);
    } finally {
      setDeletingOidc(false);
    }
  }

  function handleOidcKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSaveOidc();
    }
  }

  return (
    <>
      <ToneSettingsSection
        title={t("settings.ops.oidc.title")}
        bordered
        contentClassName="p-0"
        footer={
          <div className="flex w-full justify-end">
            <ToneButton variant="primary" size="sm" onClick={openNewOidcDialog}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("settings.ops.oidc.addBtn")}
            </ToneButton>
          </div>
        }
      >
        {error && (
          <div className="p-4 pb-0">
            <ToneAlert tone="destructive" dismissible onDismiss={() => setError(null)}>
              {error}
            </ToneAlert>
          </div>
        )}
        {oidcProviders.length === 0 ? (
          <p className="px-5 py-5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("settings.ops.oidc.empty")}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {oidcProviders.map((provider) => (
              <ToneListCell
                key={provider.slug}
                showChevron={false}
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                      {provider.display_name}
                    </span>
                    <ToneBadge tone={provider.enabled ? "success" : "neutral"}>
                      {provider.enabled ? t("common.enabled") : t("common.disabled")}
                    </ToneBadge>
                    <span className="font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                      {provider.slug}
                      {provider.auto_provision
                        ? ` · ${t("settings.ops.oidc.autoProvisionBadge")}`
                        : ""}
                    </span>
                  </span>
                }
                description={
                  provider.issuer_url || provider.client_id ? (
                    <span className="font-mono text-[length:var(--tone-text-xs)]">
                      {provider.issuer_url}
                      {provider.client_id ? ` · client_id: ${provider.client_id}` : ""}
                    </span>
                  ) : undefined
                }
                trailing={
                  <span className="inline-flex items-center gap-2">
                    <ToneSwitch
                      tone="primary"
                      checked={provider.enabled}
                      disabled={togglingOidcSlug === provider.slug}
                      aria-label={
                        provider.enabled
                          ? tOps("ops.settings.ops.disableBtn")
                          : tOps("ops.settings.ops.enableBtn")
                      }
                      onCheckedChange={() => void handleToggleOidc(provider)}
                      locale={toneLocale}
                    />
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${t("common.delete")} ${provider.display_name}`}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                      onClick={() => setDeleteOidcTarget(provider)}
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </span>
                }
              />
            ))}
          </div>
        )}
      </ToneSettingsSection>

      <ToneDialog
        open={oidcDialogOpen}
        onClose={() => {
          if (!savingOidc) setOidcDialogOpen(false);
        }}
        closeDisabled={savingOidc}
        title={t("settings.ops.oidc.addBtn")}
        maxWidth="md"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingOidc}
              onClick={() => setOidcDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingOidc}
              onClick={() => void handleSaveOidc()}
            >
              {t("settings.ops.oidc.saveBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {oidcFormError && <ToneAlert tone="destructive">{oidcFormError}</ToneAlert>}
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="oidc-slug" label={t("settings.ops.oidc.slug")} required>
              <ToneInput
                id="oidc-slug"
                value={oidcSlug}
                onChange={(e) => {
                  setOidcSlug(e.target.value);
                  if (oidcFormError) setOidcFormError(null);
                }}
                onKeyDown={handleOidcKeyDown}
                placeholder={t("settings.ops.oidc.slugPlaceholder")}
                className="font-mono"
              />
            </ToneField>
            <ToneField
              controlId="oidc-display-name"
              label={t("settings.ops.oidc.displayName")}
              required
            >
              <ToneInput
                id="oidc-display-name"
                value={oidcDisplayName}
                onChange={(e) => {
                  setOidcDisplayName(e.target.value);
                  if (oidcFormError) setOidcFormError(null);
                }}
                onKeyDown={handleOidcKeyDown}
                placeholder={t("settings.ops.oidc.displayNamePlaceholder")}
              />
            </ToneField>
          </div>

          <ToneField controlId="oidc-issuer" label={t("settings.ops.oidc.issuerUrl")} required>
            <ToneInput
              id="oidc-issuer"
              value={oidcIssuerUrl}
              onChange={(e) => {
                setOidcIssuerUrl(e.target.value);
                if (oidcFormError) setOidcFormError(null);
              }}
              onKeyDown={handleOidcKeyDown}
              placeholder={t("settings.ops.oidc.issuerPlaceholder")}
              className="font-mono"
            />
          </ToneField>

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="oidc-client-id" label={t("settings.ops.oidc.clientId")} required>
              <ToneInput
                id="oidc-client-id"
                value={oidcClientId}
                onChange={(e) => {
                  setOidcClientId(e.target.value);
                  if (oidcFormError) setOidcFormError(null);
                }}
                onKeyDown={handleOidcKeyDown}
                className="font-mono"
              />
            </ToneField>
            <ToneField
              controlId="oidc-client-secret"
              label={t("settings.ops.oidc.clientSecret")}
              optionalLabel={t("common.optional")}
            >
              <ToneInput
                id="oidc-client-secret"
                type="password"
                togglePassword
                value={oidcClientSecret}
                onChange={(e) => setOidcClientSecret(e.target.value)}
                onKeyDown={handleOidcKeyDown}
                placeholder={t("settings.ops.oidc.clientSecretPlaceholder")}
                className="font-mono"
              />
            </ToneField>
          </div>

          <div className="flex flex-wrap items-center gap-6 pt-1">
            <ToneSwitch
              tone="primary"
              checked={oidcAutoProvision}
              onCheckedChange={setOidcAutoProvision}
              label={t("settings.ops.oidc.autoProvision")}
              locale={toneLocale}
            />
            <ToneSwitch
              tone="primary"
              checked={oidcEnabled}
              onCheckedChange={setOidcEnabled}
              label={t("settings.ops.oidc.enabledLabel")}
              locale={toneLocale}
            />
          </div>
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={deleteOidcTarget !== null}
        onClose={() => {
          if (!deletingOidc) setDeleteOidcTarget(null);
        }}
        onConfirm={() => void handleDeleteOidc()}
        title={t("settings.ops.oidc.deleteTitle")}
        message={
          deleteOidcTarget
            ? t("settings.ops.oidc.deleteConfirm", { name: deleteOidcTarget.display_name })
            : ""
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingOidc}
        locale={toneLocale}
      />
    </>
  );
}

export default SettingsOidcSection;
