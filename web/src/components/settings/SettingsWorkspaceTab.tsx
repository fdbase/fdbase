import { Building2, Globe, Save, ShieldCheck } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { RegionPreferenceFields } from "@/components/RegionPreferenceFields";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { type ToneDescriptionItem, ToneDescriptions } from "@/components/ui/descriptions";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { formatRoleLabel, type OpsHealthOverview } from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { detectBrowserTimezone } from "@/lib/locale-defaults";
import { shellPluginRegistry, useShellCapabilities } from "@/shell/plugin-registry";
import { useOptionalShellAuth } from "@/shell/shell-hooks";
import type { AuthMeResponse, AuthOrg, OrgMode } from "@/types";

export interface SettingsWorkspaceTabProps {
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  healthOverview?: OpsHealthOverview | null;
  onOrgUpdated?: (org: AuthOrg) => void;
}

export function SettingsWorkspaceTab({
  auth,
  authDisabled,
  healthOverview,
  onOrgUpdated,
}: SettingsWorkspaceTabProps) {
  const { locale, toneLocale, brand, brandName, brandTagline, t } = useI18n();
  const isZh = locale === "zh-CN";
  const shellAuth = useOptionalShellAuth();
  const shellCapabilities = useShellCapabilities();

  const [orgNameDraft, setOrgNameDraft] = useState<string | null>(null);
  const [orgModeDraft, setOrgModeDraft] = useState<OrgMode | null>(null);
  const [orgCurrencyDraft, setOrgCurrencyDraft] = useState<string | null>(null);
  const [orgTimezoneDraft, setOrgTimezoneDraft] = useState<string | null>(null);
  const [savingOrgPrefs, setSavingOrgPrefs] = useState(false);
  const [orgPrefsError, setOrgPrefsError] = useState<string | null>(null);
  const [downgradeConfirmOpen, setDowngradeConfirmOpen] = useState(false);

  const savedOrgName = auth?.org.name || "";
  const savedOrgMode: OrgMode = auth?.org.mode || "opc";
  const savedOrgCurrency = auth?.org.base_currency || "USD";
  const savedOrgTimezone = auth?.org.default_timezone || "UTC";

  const orgName = orgNameDraft ?? savedOrgName;
  const orgMode = orgModeDraft ?? savedOrgMode;
  const orgCurrency = orgCurrencyDraft ?? savedOrgCurrency;
  const orgTimezone = orgTimezoneDraft ?? savedOrgTimezone;

  const browserTimezone = useMemo(() => detectBrowserTimezone(), []);
  const isOwner = authDisabled || auth?.user.role === "owner";
  const isOpcMode = shellAuth ? shellAuth.isPersonalMode : Boolean(auth && auth.org.mode === "opc");
  const approvalsNavPinned = shellCapabilities.isPersonalNavEnabled("approvals");
  const dashboardNavPinned = shellCapabilities.isPersonalNavEnabled("dashboard");

  const orgPrefsDirty =
    Boolean(auth) &&
    (orgName.trim() !== savedOrgName ||
      orgMode !== savedOrgMode ||
      orgCurrency !== savedOrgCurrency ||
      orgTimezone !== savedOrgTimezone);

  const modeSegmentOptions = useMemo<ReadonlyArray<ToneSegmentedOption<OrgMode>>>(
    () => [
      { value: "opc", label: t("setup.mode.opc.title") },
      { value: "enterprise", label: t("setup.mode.enterprise.title") },
    ],
    [t],
  );

  const metaItems = useMemo<ReadonlyArray<ToneDescriptionItem>>(() => {
    const items: ToneDescriptionItem[] = [];
    const orgSlug = (auth?.org as (AuthOrg & { slug?: string }) | undefined)?.slug;
    if (orgSlug) {
      items.push({
        id: "org-slug",
        label: isZh ? "组织标识" : "Org Slug",
        value: orgSlug,
        mono: true,
      });
    }
    if (auth?.org.id) {
      items.push({
        id: "org-id",
        label: isZh ? "租户 ID" : "Tenant ID",
        value: auth.org.id.slice(0, 13) + "…",
        mono: true,
      });
    }
    if (auth?.user.role) {
      items.push({
        id: "actor-role",
        label: isZh ? "当前权限" : "Your Role",
        value: formatRoleLabel(auth.user.role, isZh),
      });
    }
    if (healthOverview?.runtime.version) {
      items.push({
        id: "server-ver",
        label: isZh ? "控制面版本" : "Control Plane",
        value: healthOverview.runtime.version,
        mono: true,
      });
    }
    return items;
  }, [auth, healthOverview, isZh]);

  async function handleSaveOrgPrefs(modeOverride?: OrgMode, confirmedDowngrade = false) {
    const nextMode = modeOverride ?? orgMode;
    if (!auth) return;
    if (!modeOverride && !orgPrefsDirty) return;
    if (isOwner && savedOrgMode === "enterprise" && nextMode === "opc" && !confirmedDowngrade) {
      setDowngradeConfirmOpen(true);
      return;
    }
    setSavingOrgPrefs(true);
    setOrgPrefsError(null);
    try {
      const updated = await api.updateOrganization({
        ...(orgName.trim() && orgName.trim() !== savedOrgName ? { name: orgName.trim() } : {}),
        ...(isOwner && nextMode !== savedOrgMode ? { mode: nextMode } : {}),
        base_currency: orgCurrency,
        default_timezone: orgTimezone,
      });
      setOrgNameDraft(null);
      setOrgModeDraft(null);
      setOrgCurrencyDraft(null);
      setOrgTimezoneDraft(null);
      setDowngradeConfirmOpen(false);
      onOrgUpdated?.(updated.org);
      toneToast.success(t("settings.account.prefsSaved"));
    } catch (err) {
      setOrgPrefsError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setSavingOrgPrefs(false);
    }
  }

  return (
    <div className="min-w-0 space-y-6">
      <ToneSettingsSection
        title={brandName}
        hint={`${brandTagline} · ${brand.ecosystem}`}
        status={
          authDisabled ? (
            <ToneBadge tone="neutral">{t("common.devMode")}</ToneBadge>
          ) : (
            <ToneBadge tone={savedOrgMode === "enterprise" ? "info" : "neutral"}>
              {savedOrgMode === "enterprise"
                ? t("setup.mode.enterprise.title")
                : t("setup.mode.opc.title")}
            </ToneBadge>
          )
        }
        footer={
          auth ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              {isOpcMode && isOwner ? (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  loading={savingOrgPrefs}
                  onClick={() => void handleSaveOrgPrefs("enterprise")}
                >
                  {t("ops.settings.workspace.upgradeEnterprise")}
                </ToneButton>
              ) : (
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {orgPrefsDirty
                    ? isZh
                      ? "有未保存的工作台更改"
                      : "Unsaved workspace changes"
                    : isZh
                      ? "所有工作台偏好已同步"
                      : "Workspace preferences synced"}
                </span>
              )}
              <ToneStatefulButton
                variant="primary"
                size="sm"
                locale={toneLocale}
                status={savingOrgPrefs ? "loading" : orgPrefsError ? "error" : "idle"}
                disabled={!orgPrefsDirty}
                idleIcon={
                  <Save
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                idleLabel={t("settings.account.savePrefs")}
                loadingLabel={t("settings.account.savePrefs")}
                errorLabel={t("settings.account.savePrefs")}
                onClick={() => void handleSaveOrgPrefs()}
              />
            </div>
          ) : undefined
        }
      >
        {auth && (
          <div className="space-y-4">
            {orgPrefsError && (
              <ToneAlert
                tone="destructive"
                title={isZh ? "保存工作区偏好失败" : "Failed to save workspace preferences"}
                dismissible
                onDismiss={() => setOrgPrefsError(null)}
              >
                {orgPrefsError}
              </ToneAlert>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <ToneField controlId="settings-org-name" label={t("ops.settings.workspace.orgName")}>
                <ToneInput
                  id="settings-org-name"
                  size="sm"
                  value={orgName}
                  onChange={(e) => {
                    setOrgNameDraft(e.target.value);
                    setOrgPrefsError(null);
                  }}
                />
              </ToneField>

              <ToneField label={t("ops.settings.workspace.mode")}>
                {isOwner ? (
                  <ToneSegmentedControl
                    size="sm"
                    options={modeSegmentOptions}
                    value={orgMode}
                    onChange={(next) => {
                      setOrgModeDraft(next);
                      setOrgPrefsError(null);
                    }}
                    aria-label={t("ops.settings.workspace.mode")}
                  />
                ) : (
                  <div className="pt-1">
                    <ToneBadge tone="neutral">
                      {savedOrgMode === "opc"
                        ? t("setup.mode.opc.title")
                        : t("setup.mode.enterprise.title")}
                    </ToneBadge>
                  </div>
                )}
              </ToneField>
            </div>

            {browserTimezone !== orgTimezone && (
              <div className="flex justify-end">
                <ToneButton
                  variant="ghost"
                  size="xs"
                  disabled={savingOrgPrefs}
                  onClick={() => {
                    setOrgTimezoneDraft(browserTimezone);
                    setOrgPrefsError(null);
                  }}
                >
                  <Globe
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("settings.account.useBrowserTz")}
                </ToneButton>
              </div>
            )}

            <RegionPreferenceFields
              idPrefix="settings-org"
              layout="row"
              currency={orgCurrency}
              timezone={orgTimezone}
              onCurrencyChange={(next) => {
                setOrgCurrencyDraft(next);
                setOrgPrefsError(null);
              }}
              onTimezoneChange={(next) => {
                setOrgTimezoneDraft(next);
                setOrgPrefsError(null);
              }}
              currencyLabel={t("settings.account.currency")}
              timezoneLabel={t("settings.account.timezone")}
              locale={locale}
            />
          </div>
        )}
      </ToneSettingsSection>

      {/* Personal mode quiet sidebar opt-in toggles */}
      {isOpcMode && (
        <ToneSettingsSection
          title={t("ops.settings.workspace.personalNavTitle")}
          hint={t("ops.settings.workspace.personalNavHint")}
          bordered
        >
          <div className="space-y-4">
            <ToneSwitch
              checked={approvalsNavPinned}
              onCheckedChange={(checked) =>
                shellPluginRegistry.setPersonalNavEnabled("approvals", checked)
              }
              label={t("ops.settings.workspace.showApprovalsNav")}
              description={t("ops.settings.workspace.showApprovalsNavDesc")}
              size="sm"
              locale={toneLocale}
            />
            <ToneSwitch
              checked={dashboardNavPinned}
              onCheckedChange={(checked) =>
                shellPluginRegistry.setPersonalNavEnabled("dashboard", checked)
              }
              label={t("ops.settings.workspace.showDashboardNav")}
              description={t("ops.settings.workspace.showDashboardNavDesc")}
              size="sm"
              locale={toneLocale}
            />
          </div>
        </ToneSettingsSection>
      )}

      {/* Organization Identity & Deployment Posture (enterprise mode only — hidden in personal mode) */}
      {!isOpcMode && metaItems.length > 0 && (
        <ToneSettingsSection title={isZh ? "实例与租户信息" : "Tenant & Instance Posture"} bordered>
          <div className="space-y-3">
            <ToneDescriptions bordered={false} columns={4} items={metaItems} />
            <div className="flex flex-wrap items-center gap-3 border-t border-[var(--tone-border-subtle)] pt-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <Building2
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {savedOrgMode === "enterprise"
                  ? t("ops.settings.workspace.enterpriseHint")
                  : t("ops.settings.workspace.personalHint")}
              </span>
              {healthOverview && (
                <span className="tone-tabular inline-flex items-center gap-1.5">
                  <ShieldCheck
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-success)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {healthOverview.database.connected
                    ? isZh
                      ? `PostgreSQL 正常 (${healthOverview.database.latency_ms}ms)`
                      : `PostgreSQL healthy (${healthOverview.database.latency_ms}ms)`
                    : isZh
                      ? "本地轻量模式"
                      : "Local store mode"}
                </span>
              )}
            </div>
          </div>
        </ToneSettingsSection>
      )}

      <ToneConfirmDialog
        open={downgradeConfirmOpen}
        onClose={() => {
          if (!savingOrgPrefs) setDowngradeConfirmOpen(false);
        }}
        onConfirm={() => void handleSaveOrgPrefs(undefined, true)}
        title={t("ops.settings.workspace.downgradeTitle")}
        message={t("ops.settings.workspace.downgradeConfirm")}
        confirmLabel={t("ops.settings.workspace.downgradeBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={savingOrgPrefs}
        locale={toneLocale}
      />
    </div>
  );
}

export default SettingsWorkspaceTab;
