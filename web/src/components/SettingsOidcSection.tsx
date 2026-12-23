import { Activity, Pencil, Plus, Trash2 } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { useOpsT } from "@/lib/api-ops";
import { apiSettingsOps, type OIDCDiscoveryTestResult } from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { OIDCProviderItem } from "@/types";

export interface SettingsOidcSectionProps {
  refreshTick?: number;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function deriveOidcSlug(displayName: string): string {
  const ascii = displayName
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  if (ascii && SLUG_RE.test(ascii)) return ascii;
  let hash = 0;
  for (let i = 0; i < displayName.length; i += 1) {
    hash = (hash * 31 + displayName.charCodeAt(i)) >>> 0;
  }
  const suffix = hash ? hash.toString(36).slice(0, 6) : "corp";
  return `sso-${suffix}`;
}

function buildOidcCallbackUrl(slug: string): string {
  const safeSlug = encodeURIComponent(slug.trim() || "<slug>");
  if (typeof window === "undefined") {
    return `http://127.0.0.1:8080/api/v1/auth/oidc/${safeSlug}/callback`;
  }
  return `${window.location.origin}/api/v1/auth/oidc/${safeSlug}/callback`;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && Boolean(parsed.host);
  } catch {
    return false;
  }
}

export function SettingsOidcSection({ refreshTick = 0 }: SettingsOidcSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  const [oidcProviders, setOidcProviders] = useState<OIDCProviderItem[]>([]);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const effectiveTick = refreshTick + localRefreshTick;
  const [loadedTick, setLoadedTick] = useState(-1);
  const loading = loadedTick !== effectiveTick;
  const [error, setError] = useState<string | null>(null);
  const [oidcDialogOpen, setOidcDialogOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<OIDCProviderItem | null>(null);
  const [savingOidc, setSavingOidc] = useState(false);
  const [oidcFormError, setOidcFormError] = useState<string | null>(null);
  const [oidcSlug, setOidcSlug] = useState("");
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [dialogAdvancedOpen, setDialogAdvancedOpen] = useState(false);
  const [oidcDisplayName, setOidcDisplayName] = useState("");
  const [oidcIssuerUrl, setOidcIssuerUrl] = useState("");
  const [oidcClientId, setOidcClientId] = useState("");
  const [oidcClientSecret, setOidcClientSecret] = useState("");
  const [oidcClearSecret, setOidcClearSecret] = useState(false);
  const [oidcScopes, setOidcScopes] = useState("openid profile email");
  const [oidcDefaultRole, setOidcDefaultRole] = useState("member");
  const [oidcAutoProvision, setOidcAutoProvision] = useState(true);
  const [oidcEnabled, setOidcEnabled] = useState(true);
  const [togglingOidcSlug, setTogglingOidcSlug] = useState<string | null>(null);
  const [deleteOidcTarget, setDeleteOidcTarget] = useState<OIDCProviderItem | null>(null);
  const [deletingOidc, setDeletingOidc] = useState(false);
  const [testingDialogOidc, setTestingDialogOidc] = useState(false);
  const [dialogTestResult, setDialogTestResult] = useState<OIDCDiscoveryTestResult | null>(null);
  const [testingRowSlug, setTestingRowSlug] = useState<string | null>(null);
  const [rowTestResults, setRowTestResults] = useState<Record<string, OIDCDiscoveryTestResult>>({});

  const defaultRoleOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "member", label: tOps("ops.settings.team.role.member") },
      { value: "fde", label: tOps("ops.settings.team.role.fde") },
      { value: "admin", label: tOps("ops.settings.team.role.admin") },
    ],
    [tOps],
  );

  useEffect(() => {
    let active = true;
    const tick = effectiveTick;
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
          setError(formatHumanError(err, t, "settings.loadFailed").message);
        }
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [effectiveTick, t]);

  function openNewOidcDialog() {
    setEditingProvider(null);
    setOidcFormError(null);
    setDialogTestResult(null);
    setOidcSlug("");
    setSlugManuallyEdited(false);
    setDialogAdvancedOpen(false);
    setOidcDisplayName("");
    setOidcIssuerUrl("");
    setOidcClientId("");
    setOidcClientSecret("");
    setOidcClearSecret(false);
    setOidcScopes("openid profile email");
    setOidcDefaultRole("member");
    setOidcAutoProvision(true);
    setOidcEnabled(true);
    setOidcDialogOpen(true);
  }

  function openEditOidcDialog(provider: OIDCProviderItem) {
    setEditingProvider(provider);
    setOidcFormError(null);
    setDialogTestResult(null);
    setOidcSlug(provider.slug);
    setSlugManuallyEdited(true);
    setDialogAdvancedOpen(false);
    setOidcDisplayName(provider.display_name || provider.slug);
    setOidcIssuerUrl(provider.issuer_url || "");
    setOidcClientId(provider.client_id || "");
    setOidcClientSecret("");
    setOidcClearSecret(false);
    setOidcScopes(
      provider.scopes && provider.scopes.length > 0
        ? provider.scopes.join(" ")
        : "openid profile email",
    );
    setOidcDefaultRole(provider.default_role || "member");
    setOidcAutoProvision(Boolean(provider.auto_provision));
    setOidcEnabled(provider.enabled);
    setOidcDialogOpen(true);
  }

  async function handleTestDialogOidc() {
    const issuer = oidcIssuerUrl.trim();
    if (!isValidHttpUrl(issuer)) {
      setOidcFormError(tOps("ops.settings.oidc.invalidIssuer"));
      return;
    }
    setTestingDialogOidc(true);
    setOidcFormError(null);
    try {
      const res = await apiSettingsOps.testOIDCProvider(issuer);
      setDialogTestResult(res);
      if (res.ok) {
        toneToast.success(isZh ? "单点登录连接校验通过" : "SSO connection verified");
      } else {
        toneToast.error(res.error || (isZh ? "单点登录连接校验失败" : "SSO verification failed"));
      }
    } catch (err) {
      setDialogTestResult({
        ok: false,
        latency_ms: 0,
        jwks_key_count: 0,
        pkce_s256_supported: false,
        error: formatHumanError(err, t).message,
      });
    } finally {
      setTestingDialogOidc(false);
    }
  }

  async function handleTestRowOidc(provider: OIDCProviderItem) {
    if (!provider.issuer_url || testingRowSlug) return;
    setTestingRowSlug(provider.slug);
    try {
      const res = await apiSettingsOps.testOIDCProvider(provider.issuer_url);
      setRowTestResults((prev) => ({ ...prev, [provider.slug]: res }));
      if (res.ok) {
        toneToast.success(
          isZh ? `${provider.display_name} 连接正常` : `${provider.display_name} verified`,
        );
      } else {
        toneToast.error(res.error || (isZh ? "连接校验失败" : "Verification failed"));
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setTestingRowSlug(null);
    }
  }

  async function handleSaveOidc() {
    if (savingOidc) return;
    const displayName = oidcDisplayName.trim();
    const derivedSlug =
      oidcSlug.trim().toLowerCase() || (displayName ? deriveOidcSlug(displayName) : "");
    const slug = derivedSlug;
    const issuerUrl = oidcIssuerUrl.trim();
    const clientId = oidcClientId.trim();
    if (!slug || !displayName || !issuerUrl || !clientId) {
      setOidcFormError(t("settings.ops.oidc.requiredError"));
      return;
    }
    if (!SLUG_RE.test(slug)) {
      setDialogAdvancedOpen(true);
      setOidcFormError(tOps("ops.settings.oidc.invalidSlug"));
      return;
    }
    if (!isValidHttpUrl(issuerUrl)) {
      setOidcFormError(tOps("ops.settings.oidc.invalidIssuer"));
      return;
    }

    const parsedScopes = oidcScopes
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    setSavingOidc(true);
    setOidcFormError(null);
    try {
      const saved = await api.upsertOIDCProvider({
        slug,
        display_name: displayName,
        issuer_url: issuerUrl,
        client_id: clientId,
        ...(oidcClearSecret
          ? { clear_client_secret: true }
          : oidcClientSecret.trim()
            ? { client_secret: oidcClientSecret.trim() }
            : {}),
        ...(parsedScopes.length > 0 ? { scopes: parsedScopes } : {}),
        default_role: oidcDefaultRole,
        auto_provision: oidcAutoProvision,
        enabled: oidcEnabled,
      });
      setOidcProviders((prev) => {
        const exists = prev.some((p) => p.slug === saved.slug);
        return exists ? prev.map((p) => (p.slug === saved.slug ? saved : p)) : [saved, ...prev];
      });
      setOidcClientSecret("");
      setOidcClearSecret(false);
      setOidcDialogOpen(false);
      toneToast.success(t("settings.ops.oidc.savedToast", { name: saved.display_name }));
    } catch (err) {
      setOidcFormError(formatHumanError(err, t, "settings.saveFailed").message);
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
        scopes: provider.scopes && provider.scopes.length > 0 ? provider.scopes : undefined,
        auto_provision: provider.auto_provision ?? false,
        default_role: provider.default_role,
        enabled: !provider.enabled,
      });
      setOidcProviders((prev) => prev.map((p) => (p.slug === provider.slug ? updated : p)));
      toneToast.success(t("settings.ops.oidc.toggledToast", { name: updated.display_name }));
    } catch (err) {
      setError(formatHumanError(err, t, "settings.saveFailed").message);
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
      const msg = formatHumanError(err, t, "settings.deleteFailed").message;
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

  const effectiveDialogSlug =
    oidcSlug.trim() || (oidcDisplayName.trim() ? deriveOidcSlug(oidcDisplayName) : "");
  const dialogCallbackUrl = useMemo(
    () => buildOidcCallbackUrl(effectiveDialogSlug),
    [effectiveDialogSlug],
  );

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
            <ToneAlert
              tone="destructive"
              title={isZh ? "SSO / OIDC 操作失败" : "SSO / OIDC Operation Failed"}
              dismissible
              onDismiss={() => setError(null)}
              action={
                <ToneButton
                  size="xs"
                  variant="secondary"
                  onClick={() => setLocalRefreshTick((n) => n + 1)}
                >
                  {isZh ? "重试" : "Retry"}
                </ToneButton>
              }
            >
              {error}
            </ToneAlert>
          </div>
        )}
        {loading && oidcProviders.length === 0 ? (
          <div className="flex min-h-[100px] items-center justify-center">
            <ToneSpinner size="sm" label={t("common.loading")} />
          </div>
        ) : oidcProviders.length === 0 ? (
          <p className="px-5 py-5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("settings.ops.oidc.empty")}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {oidcProviders.map((provider) => {
              const callbackUrl = buildOidcCallbackUrl(provider.slug);
              return (
                <div key={provider.slug} className="space-y-2.5 px-4 py-3.5 sm:px-5">
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                          {provider.display_name}
                        </span>
                        <ToneBadge tone={provider.enabled ? "success" : "neutral"}>
                          {provider.enabled ? t("common.enabled") : t("common.disabled")}
                        </ToneBadge>
                        {provider.auto_provision && (
                          <ToneBadge tone="neutral">
                            {t("settings.ops.oidc.autoProvisionBadge")}
                          </ToneBadge>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      {provider.issuer_url && (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          loading={testingRowSlug === provider.slug}
                          onClick={() => void handleTestRowOidc(provider)}
                        >
                          <Activity
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {isZh ? "测试连接" : "Verify"}
                        </ToneButton>
                      )}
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
                        aria-label={`${tOps("ops.settings.oidc.editBtn")} ${provider.display_name}`}
                        className="tone-touch-target text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                        onClick={() => openEditOidcDialog(provider)}
                      >
                        <Pencil
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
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
                    </div>
                  </div>

                  {rowTestResults[provider.slug] && (
                    <ToneCallout
                      tone={rowTestResults[provider.slug].ok ? "success" : "warning"}
                      title={null}
                      locale={toneLocale}
                    >
                      {rowTestResults[provider.slug].ok ? (
                        <div className="space-y-1.5">
                          <div>{isZh ? "单点登录服务连接正常" : "SSO provider reachable"}</div>
                          <ToneCollapsible
                            trigger={
                              <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                                {isZh ? "查看协议校验详情" : "View protocol verification details"}
                              </span>
                            }
                          >
                            <div className="space-y-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              <div>
                                JWKS: {rowTestResults[provider.slug].jwks_key_count}{" "}
                                {isZh ? "个签名密钥" : "keys"}
                              </div>
                              <div>
                                PKCE S256:{" "}
                                {rowTestResults[provider.slug].pkce_s256_supported
                                  ? isZh
                                    ? "支持"
                                    : "Supported"
                                  : isZh
                                    ? "未声明"
                                    : "Unspecified"}
                              </div>
                              <div>
                                {isZh ? "响应耗时" : "Latency"}:{" "}
                                {rowTestResults[provider.slug].latency_ms}ms
                              </div>
                            </div>
                          </ToneCollapsible>
                        </div>
                      ) : (
                        rowTestResults[provider.slug].error ||
                        (isZh ? "连接校验失败" : "Verification failed")
                      )}
                    </ToneCallout>
                  )}

                  {/* L2 Collapsible: Protocol & Callback Details */}
                  <ToneCollapsible
                    trigger={
                      <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {isZh
                          ? "连接与协议详情（回调地址 / 标识 / 客户端参数）"
                          : "Connection & Protocol Details (Callback URL / Slug / Client ID)"}
                      </span>
                    }
                  >
                    <div className="space-y-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        <span>slug: {provider.slug}</span>
                        {provider.has_client_secret && (
                          <ToneBadge tone="neutral">
                            {t("settings.ops.oidc.secretConfigured")}
                          </ToneBadge>
                        )}
                      </div>
                      {provider.issuer_url && (
                        <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          Issuer: {provider.issuer_url}
                        </div>
                      )}
                      {provider.client_id && (
                        <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          Client ID: {provider.client_id}
                        </div>
                      )}
                      <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                        <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                          {callbackUrl}
                        </code>
                        <div className="shrink-0">
                          <ToneCopyButton
                            value={callbackUrl}
                            label={tOps("ops.settings.oidc.callbackUrl")}
                            copiedLabel={t("settings.ops.copied")}
                            size="sm"
                            locale={toneLocale}
                          />
                        </div>
                      </div>
                    </div>
                  </ToneCollapsible>
                </div>
              );
            })}
          </div>
        )}
      </ToneSettingsSection>

      <ToneDialog
        open={oidcDialogOpen}
        onClose={() => {
          if (!savingOidc) setOidcDialogOpen(false);
        }}
        closeDisabled={savingOidc}
        title={
          editingProvider ? tOps("ops.settings.oidc.editTitle") : t("settings.ops.oidc.addBtn")
        }
        maxWidth="md"
        locale={toneLocale}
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
          {oidcFormError && (
            <ToneAlert
              tone="destructive"
              title={isZh ? "保存 OIDC 配置失败" : "Unable to save OIDC provider"}
              dismissible
              onDismiss={() => setOidcFormError(null)}
            >
              {oidcFormError}
            </ToneAlert>
          )}
          {/* L0 Core Required Settings */}
          <ToneField
            controlId="oidc-display-name"
            label={t("settings.ops.oidc.displayName")}
            required
          >
            <ToneInput
              id="oidc-display-name"
              value={oidcDisplayName}
              onChange={(e) => {
                const nextName = e.target.value;
                setOidcDisplayName(nextName);
                if (!editingProvider && !slugManuallyEdited) {
                  setOidcSlug(nextName.trim() ? deriveOidcSlug(nextName) : "");
                }
                if (oidcFormError) setOidcFormError(null);
              }}
              onKeyDown={handleOidcKeyDown}
              placeholder={t("settings.ops.oidc.displayNamePlaceholder")}
            />
          </ToneField>

          <ToneField
            controlId="oidc-issuer"
            label={isZh ? "登录服务地址" : "Identity Provider URL"}
            required
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <ToneInput
                  id="oidc-issuer"
                  value={oidcIssuerUrl}
                  onChange={(e) => {
                    setOidcIssuerUrl(e.target.value);
                    setDialogTestResult(null);
                    if (oidcFormError) setOidcFormError(null);
                  }}
                  onKeyDown={handleOidcKeyDown}
                  placeholder={t("settings.ops.oidc.issuerPlaceholder")}
                  className="font-mono"
                />
              </div>
              <ToneButton
                variant="secondary"
                size="sm"
                className="w-full shrink-0 sm:w-auto"
                loading={testingDialogOidc}
                disabled={!oidcIssuerUrl.trim()}
                onClick={() => void handleTestDialogOidc()}
              >
                <Activity
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "测试连接" : "Test Connection"}
              </ToneButton>
            </div>
          </ToneField>

          {dialogTestResult && (
            <ToneCallout
              tone={dialogTestResult.ok ? "success" : "warning"}
              title={
                dialogTestResult.ok
                  ? isZh
                    ? "登录服务连接校验通过"
                    : "Connection Verified"
                  : isZh
                    ? "连接校验未通过"
                    : "Connection Verification Failed"
              }
              locale={toneLocale}
            >
              {dialogTestResult.ok ? (
                <ToneCollapsible
                  trigger={
                    <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {isZh ? "查看协议校验详情 (JWKS / PKCE)" : "Protocol details (JWKS / PKCE)"}
                    </span>
                  }
                >
                  <div className="space-y-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <div>
                      JWKS: {dialogTestResult.jwks_key_count} keys |{" "}
                      {dialogTestResult.pkce_s256_supported ? "PKCE S256 ✓" : "PKCE S256 ?"} |{" "}
                      {dialogTestResult.latency_ms}ms
                    </div>
                    {dialogTestResult.authorization_endpoint && (
                      <div className="truncate">
                        Auth: {dialogTestResult.authorization_endpoint}
                      </div>
                    )}
                  </div>
                </ToneCollapsible>
              ) : (
                <span>{dialogTestResult.error}</span>
              )}
            </ToneCallout>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField
              controlId="oidc-client-id"
              label={isZh ? "应用 ID (Client ID)" : t("settings.ops.oidc.clientId")}
              required
            >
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
              label={isZh ? "应用密钥 (Client Secret)" : t("settings.ops.oidc.clientSecret")}
              optionalLabel={t("common.optional")}
            >
              <ToneInput
                id="oidc-client-secret"
                type="password"
                togglePassword
                autoComplete="off"
                disabled={oidcClearSecret}
                value={oidcClientSecret}
                onChange={(e) => setOidcClientSecret(e.target.value)}
                onKeyDown={handleOidcKeyDown}
                placeholder={t("settings.ops.oidc.clientSecretPlaceholder")}
                className="font-mono"
              />
            </ToneField>
          </div>

          {editingProvider?.has_client_secret && (
            <ToneCheckbox
              checked={oidcClearSecret}
              onCheckedChange={(checked) => {
                setOidcClearSecret(checked);
                if (checked) setOidcClientSecret("");
              }}
              label={tOps("ops.settings.oidc.clearSecret")}
              locale={toneLocale}
            />
          )}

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

          {/* L2 Collapsible: Advanced Protocol & Connection Parameters */}
          <ToneCollapsible
            variant="bordered"
            open={dialogAdvancedOpen}
            onOpenChange={setDialogAdvancedOpen}
            trigger={
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "高级协议与连接参数（回调地址 / 标识 / Scopes / 默认角色）"
                  : "Advanced Protocol & Connection Settings (Callback URL / Slug / Scopes / Role)"}
              </span>
            }
          >
            <div className="space-y-4 pt-2">
              <ToneField
                label={tOps("ops.settings.oidc.callbackUrl")}
                description={tOps("ops.settings.oidc.callbackHint")}
              >
                <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {dialogCallbackUrl}
                  </code>
                  <div className="shrink-0">
                    <ToneCopyButton
                      value={dialogCallbackUrl}
                      label={t("settings.ops.copy")}
                      copiedLabel={t("settings.ops.copied")}
                      size="sm"
                      locale={toneLocale}
                    />
                  </div>
                </div>
              </ToneField>

              <ToneField
                controlId="oidc-slug"
                label={t("settings.ops.oidc.slug")}
                description={
                  isZh
                    ? "已根据展示名称自动生成，也可按需自定义。"
                    : "Auto-derived from display name; customize if needed."
                }
              >
                <ToneInput
                  id="oidc-slug"
                  value={oidcSlug}
                  disabled={editingProvider !== null}
                  onChange={(e) => {
                    setSlugManuallyEdited(true);
                    setOidcSlug(e.target.value);
                    if (oidcFormError) setOidcFormError(null);
                  }}
                  onKeyDown={handleOidcKeyDown}
                  placeholder={t("settings.ops.oidc.slugPlaceholder")}
                  className="font-mono"
                />
              </ToneField>

              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField
                  controlId="oidc-scopes"
                  label={tOps("ops.settings.oidc.scopes")}
                  optionalLabel={t("common.optional")}
                >
                  <ToneInput
                    id="oidc-scopes"
                    value={oidcScopes}
                    onChange={(e) => setOidcScopes(e.target.value)}
                    onKeyDown={handleOidcKeyDown}
                    placeholder={tOps("ops.settings.oidc.scopesPlaceholder")}
                    className="font-mono"
                  />
                </ToneField>
                <ToneField
                  controlId="oidc-default-role"
                  label={tOps("ops.settings.oidc.defaultRole")}
                >
                  <ToneSelect
                    id="oidc-default-role"
                    value={oidcDefaultRole}
                    onValueChange={setOidcDefaultRole}
                    options={defaultRoleOptions}
                    aria-label={tOps("ops.settings.oidc.defaultRole")}
                  />
                </ToneField>
              </div>
            </div>
          </ToneCollapsible>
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
