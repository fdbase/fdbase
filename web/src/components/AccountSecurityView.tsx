import { KeyRound, LogOut, Save, Shield } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import type { ToneApiKeyItem } from "@/components/tone/api-key-list";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { apiOps, type PersonalAccessTokenItem } from "@/lib/api-ops";
import { formatRoleLabel } from "@/lib/api-settings-ops";
import type { AppLocale } from "@/lib/brand";
import { isFDBaseDesktop } from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { buildTimezoneOptions } from "@/lib/locale-defaults";
import { type ColorModePreference, useToneColorMode } from "@/lib/theme";
import { isImeComposing } from "@/lib/tone-runtime";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type {
  AuthMeResponse,
  AuthSessionItem,
  AuthUser,
  ComputeNodeItem,
  PairCodeResponse,
} from "@/types";

import {
  AccountSecurityDialogs,
  formatScopeLabel,
  isSsoOnlyPasswordError,
  MIN_PASSWORD_LENGTH,
} from "./account/AccountSecurityDialogs";
import { AccountSessionsAndDevicesSection } from "./account/AccountSessionsAndDevicesSection";

export interface AccountSecurityViewProps {
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  refreshTick?: number;
  onSignOut: () => void;
  onUserUpdated?: (user: AuthUser) => void;
}

const LOCALE_OPTIONS: ReadonlyArray<ToneSegmentedOption<AppLocale>> = [
  { value: "zh-CN", label: "简体中文" },
  { value: "en", label: "English" },
];

export function AccountSecurityView({
  auth,
  authDisabled,
  refreshTick = 0,
  onSignOut,
  onUserUpdated,
}: AccountSecurityViewProps) {
  const { locale, setLocale, toneLocale, t } = useI18n();
  const isZhLocale = locale === "zh-CN";
  const { preference: colorMode, setPreference: setColorMode } = useToneColorMode();
  const inDesktop = isFDBaseDesktop();

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  // Profile & Roaming Timezone
  const savedDisplayName = auth?.user.display_name ?? "";
  const savedTimezone = auth?.user.timezone || auth?.org.default_timezone || "UTC";
  const [displayNameDraft, setDisplayNameDraft] = useState<string | null>(null);
  const [timezoneDraft, setTimezoneDraft] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const displayName = displayNameDraft ?? savedDisplayName;
  const userTimezone = timezoneDraft ?? savedTimezone;
  const timezoneOptions = useMemo(
    () => buildTimezoneOptions(userTimezone, locale),
    [locale, userTimezone],
  );
  const profileDirty =
    Boolean(auth && !authDisabled) &&
    (displayName.trim() !== savedDisplayName || userTimezone !== savedTimezone);

  // Password change dialog
  const [ssoOnlyDetected, setSsoOnlyDetected] = useState(false);
  const isSsoOnly = auth?.user.has_password === false || ssoOnlyDetected;
  const [pwDialogOpen, setPwDialogOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeTokensAndNodes, setRevokeTokensAndNodes] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  // Sessions & Devices
  const [sessions, setSessions] = useState<AuthSessionItem[]>([]);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [revokeSessionTarget, setRevokeSessionTarget] = useState<AuthSessionItem | null>(null);
  const [confirmRevokeOthersOpen, setConfirmRevokeOthersOpen] = useState(false);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [devices, setDevices] = useState<ComputeNodeItem[]>([]);
  const [disconnectTarget, setDisconnectTarget] = useState<ComputeNodeItem | null>(null);
  const [disconnectingDevice, setDisconnectingDevice] = useState(false);
  const [creatingPair, setCreatingPair] = useState(false);
  const [pairCode, setPairCode] = useState<PairCodeResponse | null>(null);
  const [securityError, setSecurityError] = useState<string | null>(null);

  // Personal Access Tokens
  const [tokens, setTokens] = useState<PersonalAccessTokenItem[]>([]);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [tokenScope, setTokenScope] = useState<"full" | "cli_mcp" | "read">("cli_mcp");
  const [tokenExpiryDays, setTokenExpiryDays] = useState("90");
  const [creatingToken, setCreatingToken] = useState(false);
  const [tokenFormError, setTokenFormError] = useState<string | null>(null);
  const [newRawToken, setNewRawToken] = useState<string | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [nowMs] = useState(() => Date.now());

  const effectiveTick = refreshTick + localRefreshTick;
  const loadAccountData = useCallback(() => {
    setLocalRefreshTick((n) => n + 1);
  }, []);

  const { isExtensionEnabled } = useShellCapabilities();
  const devStudioEnabled = isExtensionEnabled("mod-dev-studio", [
    "ext-dev-studio",
    "dev-studio",
    "dev_studio",
    "devstudio",
  ]);

  useEffect(() => {
    if (authDisabled) return;
    let active = true;
    void Promise.allSettled([
      api.listAuthSessions(),
      devStudioEnabled ? api.listComputeNodes() : Promise.resolve([]),
      apiOps.listAuthTokens(),
    ]).then(([sessionsRes, nodesRes, tokensRes]) => {
      if (!active) return;
      if (sessionsRes.status === "fulfilled") {
        setSessions(sessionsRes.value);
      }
      if (nodesRes.status === "fulfilled") {
        const userId = auth?.user.id;
        const personal = nodesRes.value.filter(
          (n) =>
            (n.owner_user_id && userId && n.owner_user_id === userId) || n.scope === "personal",
        );
        setDevices(personal);
      }
      if (tokensRes.status === "fulfilled") {
        setTokens(tokensRes.value);
        setTokensError(null);
      } else {
        setTokensError(
          formatHumanError(tokensRes.reason, tRef.current, "settings.loadFailed").message,
        );
      }
    });
    return () => {
      active = false;
    };
  }, [auth?.user.id, authDisabled, devStudioEnabled, effectiveTick]);

  const themeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<ColorModePreference>>>(
    () => [
      { value: "light", label: t("ops.settings.appearance.light") },
      { value: "dark", label: t("ops.settings.appearance.dark") },
      { value: "system", label: t("ops.settings.appearance.system") },
    ],
    [t],
  );

  const scopeSelectOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "cli_mcp", label: t("account.scopeCliMcp") },
      { value: "read", label: t("account.scopeRead") },
      { value: "full", label: t("account.scopeFull") },
    ],
    [t],
  );

  async function handleLocaleChange(next: AppLocale) {
    setLocale(next, true);
    if (auth && !authDisabled) {
      try {
        const res = await api.updateMe({ locale: next });
        onUserUpdated?.(res.user);
      } catch {
        // Keep instant localStorage cache even if offline.
      }
    }
  }

  async function handleSaveProfile() {
    if (!profileDirty || savingProfile) return;
    setSavingProfile(true);
    setProfileError(null);
    try {
      const res = await api.updateMe({
        display_name: displayName.trim(),
        locale,
        timezone: userTimezone,
      });
      setDisplayNameDraft(null);
      setTimezoneDraft(null);
      onUserUpdated?.(res.user);
      toneToast.success(t("account.savedToast"));
    } catch (err) {
      setProfileError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleChangePassword() {
    if (changingPassword) return;
    if (!currentPassword || !newPassword) {
      setPwError(t("login.requiredError"));
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setPwError(t("setup.error.passwordLength"));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError(t("auth.passwordMismatch"));
      return;
    }

    setChangingPassword(true);
    setPwError(null);
    try {
      await api.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
        revoke_other_sessions: true,
        revoke_tokens_and_nodes: revokeTokensAndNodes,
      });
      setPwDialogOpen(false);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setRevokeTokensAndNodes(false);
      toneToast.success(t("auth.passwordChanged"));
      loadAccountData();
    } catch (err) {
      if (isSsoOnlyPasswordError(err)) {
        setSsoOnlyDetected(true);
        setPwDialogOpen(false);
        return;
      }
      setPwError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setChangingPassword(false);
    }
  }

  async function handleRevokeSession(id: string) {
    if (revokingSessionId) return;
    setRevokingSessionId(id);
    setSecurityError(null);
    try {
      await api.revokeSession(id);
      setSessions((prev) => prev.filter((s) => s.id !== id));
      setRevokeSessionTarget(null);
      toneToast.success(t("account.sessionRevokedToast"));
    } catch (err) {
      setSecurityError(formatHumanError(err, t, "settings.deleteFailed").message);
      setRevokeSessionTarget(null);
    } finally {
      setRevokingSessionId(null);
    }
  }

  async function handleRevokeOtherSessions() {
    if (revokingOthers) return;
    setRevokingOthers(true);
    setSecurityError(null);
    try {
      await api.revokeOtherSessions();
      setSessions((prev) => prev.filter((s) => s.is_current || s.current));
      setConfirmRevokeOthersOpen(false);
      toneToast.success(t("account.otherSessionsRevokedToast"));
    } catch (err) {
      setSecurityError(formatHumanError(err, t, "settings.deleteFailed").message);
      setConfirmRevokeOthersOpen(false);
    } finally {
      setRevokingOthers(false);
    }
  }

  async function handleDisconnectDevice() {
    if (!disconnectTarget || disconnectingDevice) return;
    const target = disconnectTarget;
    setDisconnectingDevice(true);
    setSecurityError(null);
    try {
      await api.deleteComputeNode(target.slug);
      setDevices((prev) => prev.filter((d) => d.slug !== target.slug));
      setDisconnectTarget(null);
      toneToast.success(t("account.deviceRemovedToast", { name: target.name || target.slug }));
    } catch (err) {
      setSecurityError(formatHumanError(err, t, "settings.deleteFailed").message);
      setDisconnectTarget(null);
    } finally {
      setDisconnectingDevice(false);
    }
  }

  async function handleOpenInDesktop() {
    if (creatingPair) return;
    setCreatingPair(true);
    setSecurityError(null);
    try {
      const created = await api.createPairCode();
      setPairCode(created);
      if (created.pair_uri && typeof window !== "undefined") {
        window.location.assign(created.pair_uri);
      }
    } catch (err) {
      setSecurityError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setCreatingPair(false);
    }
  }

  async function handleCreateToken() {
    if (creatingToken || !tokenName.trim()) return;
    setCreatingToken(true);
    setTokenFormError(null);
    try {
      const days = Number(tokenExpiryDays);
      const scopes =
        tokenScope === "cli_mcp" ? ["cli", "mcp"] : tokenScope === "read" ? ["read"] : ["*"];
      const created = await apiOps.createAuthToken({
        name: tokenName.trim(),
        scopes,
        ...(Number.isFinite(days) && days > 0 ? { expires_in_days: days } : {}),
      });
      setTokens((prev) => [created.token, ...prev]);
      setNewRawToken(created.raw_token);
      setTokenDialogOpen(false);
      setTokenName("");
      toneToast.success(t("ops.settings.tokens.createdToast"));
    } catch (err) {
      setTokenFormError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setCreatingToken(false);
    }
  }

  async function handleRevokeTokenById(id: string) {
    if (revokingTokenId) return;
    setRevokingTokenId(id);
    try {
      await apiOps.deleteAuthToken(id);
      setTokens((prev) => prev.filter((item) => item.id !== id));
      toneToast.success(t("ops.settings.tokens.revokedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "settings.deleteFailed").message;
      setTokensError(msg);
      toneToast.error(msg);
    } finally {
      setRevokingTokenId(null);
    }
  }

  const apiKeyItems = useMemo<ReadonlyArray<ToneApiKeyItem>>(() => {
    const expiringThresholdMs = 7 * 24 * 60 * 60 * 1000;
    const dateLocale = toneLocale === "zh" ? "zh-CN" : "en-US";
    const fmtDate = (iso?: string | null): string | undefined => {
      if (!iso) return undefined;
      const ms = new Date(iso).getTime();
      return Number.isFinite(ms) ? new Date(ms).toLocaleDateString(dateLocale) : undefined;
    };
    return tokens.map((tok) => {
      let status: ToneApiKeyItem["status"] = "active";
      let expiresAt: string | undefined;
      if (tok.expires_at) {
        const expTime = new Date(tok.expires_at).getTime();
        if (Number.isFinite(expTime)) {
          expiresAt = new Date(expTime).toLocaleDateString(dateLocale);
          if (expTime <= nowMs) status = "expired";
          else if (expTime - nowMs <= expiringThresholdMs) status = "expiring";
        }
      }
      const createdDate = fmtDate(tok.created_at);
      const lastUsedDate = fmtDate(tok.last_used_at);
      return {
        id: tok.id,
        name: tok.name,
        prefix: tok.token_prefix,
        scope: formatScopeLabel(tok.scopes),
        createdAt: createdDate
          ? t("ops.settings.tokens.createdAt", { date: createdDate })
          : undefined,
        lastUsed: lastUsedDate
          ? t("ops.settings.tokens.lastUsedAt", { date: lastUsedDate })
          : t("ops.settings.tokens.neverUsed"),
        expiresAt,
        status,
      };
    });
  }, [nowMs, t, tokens, toneLocale]);

  const otherSessionsCount = useMemo(
    () => sessions.filter((s) => !(s.is_current || s.current)).length,
    [sessions],
  );

  const dateLocale = toneLocale === "zh" ? "zh-CN" : "en-US";
  const formatTimestamp = (iso?: string) => {
    if (!iso) return "";
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? new Date(ms).toLocaleString(dateLocale) : iso;
  };

  function handlePasswordKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !isImeComposing(e)) {
      e.preventDefault();
      void handleChangePassword();
    }
  }

  function handleTokenKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !isImeComposing(e)) {
      e.preventDefault();
      void handleCreateToken();
    }
  }

  return (
    <div className="min-w-0 space-y-7">
      {/* 1. Profile & Roaming Preferences */}
      <ToneSettingsSection
        title={t("account.profileTitle")}
        status={
          authDisabled ? (
            <ToneBadge tone="neutral">{t("common.devMode")}</ToneBadge>
          ) : auth ? (
            <ToneBadge tone="neutral">{formatRoleLabel(auth.user.role, isZhLocale)}</ToneBadge>
          ) : undefined
        }
        action={
          !authDisabled ? (
            <ToneButton variant="ghost" size="sm" onClick={onSignOut}>
              <LogOut className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("common.signOut")}
            </ToneButton>
          ) : undefined
        }
        contentClassName="p-0"
        footer={
          auth && !authDisabled && profileDirty ? (
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              <ToneButton
                variant="ghost"
                size="sm"
                disabled={savingProfile}
                onClick={() => {
                  setDisplayNameDraft(null);
                  setTimezoneDraft(null);
                  setProfileError(null);
                }}
              >
                {t("common.cancel")}
              </ToneButton>
              <ToneButton
                variant="primary"
                size="sm"
                loading={savingProfile}
                onClick={() => void handleSaveProfile()}
              >
                <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("common.save")}
              </ToneButton>
            </div>
          ) : undefined
        }
      >
        <div className="divide-y divide-[var(--tone-border-subtle)]">
          {profileError && (
            <div className="p-4">
              <ToneAlert
                tone="destructive"
                title={t("settings.saveFailed")}
                dismissible
                locale={toneLocale}
                onDismiss={() => setProfileError(null)}
                action={
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={savingProfile}
                    onClick={() => void handleSaveProfile()}
                  >
                    {t("common.retry")}
                  </ToneButton>
                }
              >
                {profileError}
              </ToneAlert>
            </div>
          )}

          {auth && (
            <div className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="flex min-w-0 items-center gap-3">
                <ToneAvatar
                  name={displayName || auth.user.username}
                  seed={auth.user.username}
                  size="sm"
                />
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="account-display-name"
                    className="block cursor-pointer text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]"
                  >
                    {t("account.displayName")}
                  </label>
                  <div className="mt-0.5 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    @{auth.user.username}
                    {auth.user.email ? ` · ${auth.user.email}` : ""}
                  </div>
                </div>
              </div>
              <div className="w-full sm:w-[260px] sm:shrink-0">
                <ToneInput
                  id="account-display-name"
                  size="sm"
                  value={displayName}
                  onChange={(e) => {
                    setDisplayNameDraft(e.target.value);
                    if (profileError) setProfileError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e) && profileDirty && !savingProfile) {
                      e.preventDefault();
                      void handleSaveProfile();
                    }
                  }}
                  placeholder={auth.user.username}
                />
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="min-w-0 text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]">
              {t("ops.settings.appearance.theme")}
            </span>
            <div className="flex w-full min-w-0 sm:w-auto sm:shrink-0 sm:justify-end">
              <ToneSegmentedControl
                size="sm"
                options={themeOptions}
                value={colorMode}
                onChange={setColorMode}
                aria-label={t("ops.settings.appearance.theme")}
              />
            </div>
          </div>

          <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="min-w-0 text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]">
              {t("ops.settings.appearance.language")}
            </span>
            <div className="flex w-full min-w-0 sm:w-auto sm:shrink-0 sm:justify-end">
              <ToneSegmentedControl
                size="sm"
                options={LOCALE_OPTIONS}
                value={locale}
                onChange={(next) => void handleLocaleChange(next)}
                aria-label={t("ops.settings.appearance.language")}
              />
            </div>
          </div>

          {auth && !authDisabled && (
            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <label
                htmlFor="account-timezone"
                className="min-w-0 cursor-pointer text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]"
              >
                {t("account.personalTimezone")}
              </label>
              <div className="w-full sm:w-[260px] sm:shrink-0">
                <ToneSelect
                  id="account-timezone"
                  size="sm"
                  value={userTimezone}
                  onValueChange={(next) => {
                    setTimezoneDraft(next);
                    if (profileError) setProfileError(null);
                  }}
                  options={timezoneOptions}
                  aria-label={t("account.personalTimezone")}
                />
              </div>
            </div>
          )}
        </div>
      </ToneSettingsSection>

      {/* 2. Password & Login Security */}
      {!authDisabled && auth && (
        <ToneSettingsSection title={t("account.securityTitle")} bordered contentClassName="p-0">
          {isSsoOnly ? (
            <ToneListCell
              showChevron={false}
              wrap
              leadingIcon={
                <Shield
                  className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
              title={t("auth.ssoManagedPassword")}
            />
          ) : (
            <div className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <KeyRound
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="min-w-0 text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]">
                  {t("account.localPassword")}
                </span>
              </div>
              <div className="flex shrink-0 sm:justify-end">
                <ToneButton
                  variant="secondary"
                  size="sm"
                  className="w-full sm:w-auto"
                  onClick={() => {
                    setPwError(null);
                    setCurrentPassword("");
                    setNewPassword("");
                    setConfirmPassword("");
                    setRevokeTokensAndNodes(false);
                    setPwDialogOpen(true);
                  }}
                >
                  {t("auth.changePasswordBtn")}
                </ToneButton>
              </div>
            </div>
          )}
        </ToneSettingsSection>
      )}

      {!authDisabled && (
        <AccountSessionsAndDevicesSection
          inDesktop={inDesktop}
          sessions={sessions}
          otherSessionsCount={otherSessionsCount}
          creatingPair={creatingPair}
          pairCode={pairCode}
          revokingSessionId={revokingSessionId}
          revokingOthers={revokingOthers}
          securityError={securityError}
          devices={devices}
          tokensCount={tokens.length}
          tokensError={tokensError}
          newRawToken={newRawToken}
          apiKeyItems={apiKeyItems}
          formatTimestamp={formatTimestamp}
          onOpenInDesktop={() => void handleOpenInDesktop()}
          onOpenRevokeOthers={() => setConfirmRevokeOthersOpen(true)}
          onDismissSecurityError={() => setSecurityError(null)}
          onClearPairCode={() => setPairCode(null)}
          onRequestRevokeSession={setRevokeSessionTarget}
          onRequestDisconnectDevice={setDisconnectTarget}
          onOpenNewTokenDialog={() => {
            setTokenFormError(null);
            setTokenName("");
            setTokenScope("cli_mcp");
            setTokenExpiryDays("90");
            setTokenDialogOpen(true);
          }}
          onDismissTokensError={() => setTokensError(null)}
          onReloadAccountData={loadAccountData}
          onClearNewRawToken={() => setNewRawToken(null)}
          onRevokeToken={(id) => void handleRevokeTokenById(id)}
        />
      )}

      <AccountSecurityDialogs
        pwDialogOpen={pwDialogOpen}
        onClosePwDialog={() => setPwDialogOpen(false)}
        changingPassword={changingPassword}
        pwError={pwError}
        onDismissPwError={() => setPwError(null)}
        currentPassword={currentPassword}
        onCurrentPasswordChange={setCurrentPassword}
        newPassword={newPassword}
        onNewPasswordChange={setNewPassword}
        confirmPassword={confirmPassword}
        onConfirmPasswordChange={setConfirmPassword}
        revokeTokensAndNodes={revokeTokensAndNodes}
        onRevokeTokensAndNodesChange={setRevokeTokensAndNodes}
        onPasswordKeyDown={handlePasswordKeyDown}
        onChangePassword={() => void handleChangePassword()}
        revokeSessionTarget={revokeSessionTarget}
        revokingSessionId={revokingSessionId}
        onCloseRevokeSession={() => setRevokeSessionTarget(null)}
        onConfirmRevokeSession={(id) => void handleRevokeSession(id)}
        confirmRevokeOthersOpen={confirmRevokeOthersOpen}
        otherSessionsCount={otherSessionsCount}
        revokingOthers={revokingOthers}
        onCloseRevokeOthers={() => setConfirmRevokeOthersOpen(false)}
        onConfirmRevokeOthers={() => void handleRevokeOtherSessions()}
        disconnectTarget={disconnectTarget}
        disconnectingDevice={disconnectingDevice}
        onCloseDisconnect={() => setDisconnectTarget(null)}
        onConfirmDisconnect={() => void handleDisconnectDevice()}
        tokenDialogOpen={tokenDialogOpen}
        onCloseTokenDialog={() => setTokenDialogOpen(false)}
        creatingToken={creatingToken}
        tokenFormError={tokenFormError}
        onDismissTokenFormError={() => setTokenFormError(null)}
        tokenName={tokenName}
        onTokenNameChange={setTokenName}
        tokenScope={tokenScope}
        onTokenScopeChange={setTokenScope}
        scopeSelectOptions={scopeSelectOptions}
        tokenExpiryDays={tokenExpiryDays}
        onTokenExpiryDaysChange={setTokenExpiryDays}
        onTokenKeyDown={handleTokenKeyDown}
        onCreateToken={() => void handleCreateToken()}
      />
    </div>
  );
}

export default AccountSecurityView;
