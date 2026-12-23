import {
  Check,
  ExternalLink,
  KeyRound,
  Laptop,
  LogOut,
  Monitor,
  Plus,
  Save,
  Shield,
  Smartphone,
  Trash2,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "@/api";
import { ToneApiKeyList, type ToneApiKeyItem } from "@/components/tone/api-key-list";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneNumberField } from "@/components/ui/number-field";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { apiOps, type PersonalAccessTokenItem, useOpsT } from "@/lib/api-ops";
import { formatRoleLabel } from "@/lib/api-settings-ops";
import type { AppLocale } from "@/lib/brand";
import { isFDBaseDesktop } from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { buildTimezoneOptions } from "@/lib/locale-defaults";
import { type ColorModePreference, useToneColorMode } from "@/lib/theme";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type {
  AuthMeResponse,
  AuthSessionItem,
  AuthUser,
  ComputeNodeItem,
  PairCodeResponse,
} from "@/types";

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

const MIN_PASSWORD_LENGTH = 8;

function summarizeUserAgent(session: AuthSessionItem): string {
  if (session.client_label?.trim()) return session.client_label.trim();
  const ua = session.user_agent || "";
  if (!ua) return "Session";
  const client = /FDBaseDesktop|Electron/i.test(ua)
    ? "FDBase Desktop"
    : /Edg\//i.test(ua)
      ? "Edge"
      : /Chrome\//i.test(ua)
        ? "Chrome"
        : /Firefox\//i.test(ua)
          ? "Firefox"
          : /Safari\//i.test(ua)
            ? "Safari"
            : "Client";
  const os = /iPhone|iPad/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/i.test(ua)
        ? "macOS"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : "";
  return os ? `${client} · ${os}` : client;
}

function formatScopeLabel(scopes?: string[]): string {
  if (!scopes || scopes.length === 0 || scopes.includes("*")) return "Full";
  const labels = scopes.map((s) => {
    const lower = s.toLowerCase();
    if (lower === "cli") return "CLI";
    if (lower === "mcp") return "MCP";
    if (lower === "read") return "Read";
    return s;
  });
  return labels.join(" · ");
}

function isSsoOnlyPasswordError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  const hay = `${err.code || ""} ${err.message || ""} ${err.detail || ""}`.toLowerCase();
  return (
    err.status === 400 &&
    (hay.includes("sso") ||
      hay.includes("password_not_configured") ||
      hay.includes("no local password") ||
      hay.includes("not configured"))
  );
}

export function AccountSecurityView({
  auth,
  authDisabled,
  refreshTick = 0,
  onSignOut,
  onUserUpdated,
}: AccountSecurityViewProps) {
  const { locale, setLocale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();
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
      { value: "light", label: tOps("ops.settings.appearance.light") },
      { value: "dark", label: tOps("ops.settings.appearance.dark") },
      { value: "system", label: tOps("ops.settings.appearance.system") },
    ],
    [tOps],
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
      toneToast.success(tOps("ops.settings.tokens.createdToast"));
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
      toneToast.success(tOps("ops.settings.tokens.revokedToast"));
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
          ? tOps("ops.settings.tokens.createdAt", { date: createdDate })
          : undefined,
        lastUsed: lastUsedDate
          ? tOps("ops.settings.tokens.lastUsedAt", { date: lastUsedDate })
          : tOps("ops.settings.tokens.neverUsed"),
        expiresAt,
        status,
      };
    });
  }, [nowMs, tOps, tokens, toneLocale]);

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

  const newPasswordMet = newPassword.length >= MIN_PASSWORD_LENGTH;

  return (
    <div className="min-w-0 space-y-7">
      {/* 1. Profile & Roaming Preferences */}
      <ToneSettingsSection
        title={t("account.profileTitle")}
        status={
          authDisabled ? (
            <ToneBadge tone="neutral">{t("common.devMode")}</ToneBadge>
          ) : auth ? (
            <ToneBadge tone="neutral">{formatRoleLabel(auth.user.role, isZh)}</ToneBadge>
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
              {tOps("ops.settings.appearance.theme")}
            </span>
            <div className="flex w-full min-w-0 sm:w-auto sm:shrink-0 sm:justify-end">
              <ToneSegmentedControl
                size="sm"
                options={themeOptions}
                value={colorMode}
                onChange={setColorMode}
                aria-label={tOps("ops.settings.appearance.theme")}
              />
            </div>
          </div>

          <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="min-w-0 text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]">
              {tOps("ops.settings.appearance.language")}
            </span>
            <div className="flex w-full min-w-0 sm:w-auto sm:shrink-0 sm:justify-end">
              <ToneSegmentedControl
                size="sm"
                options={LOCALE_OPTIONS}
                value={locale}
                onChange={(next) => void handleLocaleChange(next)}
                aria-label={tOps("ops.settings.appearance.language")}
              />
            </div>
          </div>

          {auth && !authDisabled && (
            <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <label
                htmlFor="account-timezone"
                className="min-w-0 cursor-pointer text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]"
              >
                {isZh ? "个人时区" : "Personal Timezone"}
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
                  aria-label={isZh ? "个人时区" : "Personal Timezone"}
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
                <span
                  aria-hidden="true"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]"
                >
                  <KeyRound
                    className="h-4 w-4 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </span>
                <span className="min-w-0 text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]">
                  {isZh ? "本地账号密码" : "Local password"}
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

      {/* 3. Active Sessions */}
      {!authDisabled && (
        <ToneSettingsSection
          title={t("account.sessionsTitle")}
          bordered
          contentClassName="p-0"
          action={
            otherSessionsCount > 0 || !inDesktop ? (
              <>
                {!inDesktop && (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={creatingPair}
                    onClick={() => void handleOpenInDesktop()}
                  >
                    <ExternalLink
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("account.openInDesktop")}
                  </ToneButton>
                )}
                {otherSessionsCount > 0 && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    loading={revokingOthers}
                    className="text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                    onClick={() => setConfirmRevokeOthersOpen(true)}
                  >
                    {t("account.revokeOthers")}
                  </ToneButton>
                )}
              </>
            ) : undefined
          }
        >
          {securityError && (
            <div className="p-4 pb-0">
              <ToneAlert
                tone="destructive"
                title={isZh ? "操作未能完成" : "Action failed"}
                dismissible
                locale={toneLocale}
                onDismiss={() => setSecurityError(null)}
              >
                {securityError}
              </ToneAlert>
            </div>
          )}

          {pairCode && !inDesktop && (
            <div className="p-4 pb-0">
              <ToneCallout
                tone="info"
                title={t("account.pairCodeReady")}
                action={
                  <ToneButton variant="ghost" size="xs" onClick={() => setPairCode(null)}>
                    {t("common.close")}
                  </ToneButton>
                }
                locale={toneLocale}
              >
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {pairCode.code}
                  </code>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <ToneCopyButton
                      value={pairCode.code}
                      label={t("settings.ops.copy")}
                      copiedLabel={t("settings.ops.copied")}
                      size="sm"
                      locale={toneLocale}
                    />
                    <ToneCopyButton
                      value={pairCode.pair_uri}
                      label={t("account.pairUriCopy")}
                      copiedLabel={t("settings.ops.copied")}
                      size="sm"
                      locale={toneLocale}
                    />
                  </div>
                </div>
              </ToneCallout>
            </div>
          )}

          {sessions.length === 0 ? (
            <p className="px-5 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("account.sessionsEmpty")}
            </p>
          ) : (
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {sessions.map((s) => {
                const isCurrent = Boolean(s.is_current || s.current);
                const Icon =
                  s.client_kind === "desktop"
                    ? Laptop
                    : s.client_kind === "mobile"
                      ? Smartphone
                      : Monitor;
                return (
                  <div
                    key={s.id}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]"
                      >
                        <Icon
                          className="h-4 w-4 shrink-0"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-words text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            {summarizeUserAgent(s)}
                          </span>
                          {isCurrent && (
                            <ToneBadge tone="success">{t("account.currentSession")}</ToneBadge>
                          )}
                        </div>
                        <div className="tone-tabular mt-0.5 break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {[s.ip_addr, formatTimestamp(s.last_seen_at || s.created_at)]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>
                    </div>
                    {!isCurrent && (
                      <div className="flex shrink-0 justify-end">
                        <ToneButton
                          variant="ghost"
                          size="xs"
                          loading={revokingSessionId === s.id}
                          className="tone-touch-target text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                          onClick={() => setRevokeSessionTarget(s)}
                        >
                          {t("account.revokeSession")}
                        </ToneButton>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </ToneSettingsSection>
      )}

      {/* 4. My Compute Devices */}
      {!authDisabled && (
        <ToneSettingsSection title={t("account.devicesTitle")} bordered contentClassName="p-0">
          {devices.length === 0 ? (
            <p className="px-5 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("account.devicesEmpty")}
            </p>
          ) : (
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {devices.map((node) => {
                const online = node.status === "online";
                return (
                  <div
                    key={node.slug}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]"
                      >
                        <Laptop
                          className="h-4 w-4 shrink-0"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-words text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            {node.name || node.slug}
                          </span>
                          <ToneBadge tone={online ? "success" : "neutral"}>
                            {online ? t("account.online") : t("account.offline")}
                          </ToneBadge>
                        </div>
                        {node.last_heartbeat_at && (
                          <div
                            title={`@${node.slug}`}
                            className="tone-tabular mt-0.5 break-words text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]"
                          >
                            {formatTimestamp(node.last_heartbeat_at)}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 justify-end">
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        className="tone-touch-target text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                        onClick={() => setDisconnectTarget(node)}
                      >
                        <Trash2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("account.deviceDisconnect")}
                      </ToneButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ToneSettingsSection>
      )}

      {/* 5. Personal Access Tokens (L2 Developer / External Tool Keys — collapsed by default) */}
      {!authDisabled && (
        <ToneL2Disclosure
          variant="bordered"
          label={tOps("ops.settings.tokens.title")}
          count={tokens.length > 0 ? tokens.length : undefined}
          defaultOpen={Boolean(newRawToken || tokensError)}
          locale={toneLocale}
        >
          <div className="space-y-3 pt-1">
            <div className="flex justify-end">
              <ToneButton
                variant="secondary"
                size="sm"
                onClick={() => {
                  setTokenFormError(null);
                  setTokenName("");
                  setTokenScope("cli_mcp");
                  setTokenExpiryDays("90");
                  setTokenDialogOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {tOps("ops.settings.tokens.newBtn")}
              </ToneButton>
            </div>
            {tokensError && (
              <ToneAlert
                tone="destructive"
                title={t("settings.loadFailed")}
                dismissible
                locale={toneLocale}
                onDismiss={() => setTokensError(null)}
                action={
                  <ToneButton variant="secondary" size="xs" onClick={loadAccountData}>
                    {t("common.retry")}
                  </ToneButton>
                }
              >
                {tokensError}
              </ToneAlert>
            )}

            {newRawToken && (
              <ToneCallout
                tone="success"
                title={tOps("ops.settings.tokens.createdBanner")}
                action={
                  <ToneButton variant="ghost" size="xs" onClick={() => setNewRawToken(null)}>
                    {t("common.close")}
                  </ToneButton>
                }
                locale={toneLocale}
              >
                <div className="mt-1 flex items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {newRawToken}
                  </code>
                  <div className="shrink-0">
                    <ToneCopyButton
                      value={newRawToken}
                      label={t("settings.ops.copy")}
                      copiedLabel={t("settings.ops.copied")}
                      size="sm"
                      locale={toneLocale}
                    />
                  </div>
                </div>
              </ToneCallout>
            )}

            <ToneApiKeyList
              items={apiKeyItems}
              onRevoke={(id) => void handleRevokeTokenById(id)}
              locale={toneLocale}
            />
          </div>
        </ToneL2Disclosure>
      )}

      {/* Change Password Dialog */}
      <ToneDialog
        open={pwDialogOpen}
        onClose={() => {
          if (!changingPassword) setPwDialogOpen(false);
        }}
        closeDisabled={changingPassword}
        title={t("auth.changePasswordBtn")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={changingPassword}
              onClick={() => setPwDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={changingPassword}
              disabled={!currentPassword || !newPasswordMet || newPassword !== confirmPassword}
              onClick={() => void handleChangePassword()}
            >
              {t("auth.changePasswordBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {pwError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "修改密码失败" : "Password Update Failed"}
              dismissible
              onDismiss={() => setPwError(null)}
            >
              {pwError}
            </ToneAlert>
          )}

          <ToneField controlId="acct-cur-pw" label={t("auth.currentPassword")} required>
            <ToneInput
              id="acct-cur-pw"
              type="password"
              togglePassword
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                if (pwError) setPwError(null);
              }}
              onKeyDown={handlePasswordKeyDown}
            />
          </ToneField>

          <div className="space-y-1.5">
            <ToneField controlId="acct-new-pw" label={t("auth.newPassword")} required>
              <ToneInput
                id="acct-new-pw"
                type="password"
                togglePassword
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (pwError) setPwError(null);
                }}
                onKeyDown={handlePasswordKeyDown}
              />
            </ToneField>
            <div
              className={toneCn(
                "tone-tabular flex items-center gap-1.5 text-[length:var(--tone-text-xs)]",
                newPasswordMet ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
              )}
            >
              <Check
                className={toneCn(
                  "h-3.5 w-3.5 shrink-0",
                  newPasswordMet ? "text-[var(--tone-success)]" : "text-[var(--tone-ink-faint)]",
                )}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>
                {newPasswordMet
                  ? t("setup.passwordRuleMet")
                  : t("setup.passwordRuleProgress", {
                      count: Math.min(newPassword.length, MIN_PASSWORD_LENGTH),
                    })}
              </span>
            </div>
          </div>

          <ToneField controlId="acct-confirm-pw" label={t("auth.confirmPassword")} required>
            <ToneInput
              id="acct-confirm-pw"
              type="password"
              togglePassword
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (pwError) setPwError(null);
              }}
              onKeyDown={handlePasswordKeyDown}
            />
          </ToneField>

          <ToneCheckbox
            checked={revokeTokensAndNodes}
            onCheckedChange={setRevokeTokensAndNodes}
            label={t("auth.revokeTokensAndNodes")}
            locale={toneLocale}
          />
        </div>
      </ToneDialog>

      {/* Revoke Single Session Confirm */}
      <ToneConfirmDialog
        open={revokeSessionTarget !== null}
        onClose={() => {
          if (!revokingSessionId) setRevokeSessionTarget(null);
        }}
        onConfirm={() => {
          if (revokeSessionTarget) void handleRevokeSession(revokeSessionTarget.id);
        }}
        title={t("account.revokeSessionTitle")}
        message={
          revokeSessionTarget
            ? t("account.revokeSessionConfirm", { name: summarizeUserAgent(revokeSessionTarget) })
            : undefined
        }
        confirmLabel={t("account.revokeSession")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={Boolean(revokingSessionId)}
        locale={toneLocale}
      />

      {/* Revoke Other Sessions Confirm */}
      <ToneConfirmDialog
        open={confirmRevokeOthersOpen}
        onClose={() => {
          if (!revokingOthers) setConfirmRevokeOthersOpen(false);
        }}
        onConfirm={() => void handleRevokeOtherSessions()}
        title={t("account.revokeOthersTitle")}
        message={t("account.revokeOthersConfirm", { count: otherSessionsCount })}
        confirmLabel={t("account.revokeOthers")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={revokingOthers}
        locale={toneLocale}
      />

      {/* Disconnect Compute Node Confirm */}
      <ToneConfirmDialog
        open={disconnectTarget !== null}
        onClose={() => {
          if (!disconnectingDevice) setDisconnectTarget(null);
        }}
        onConfirm={() => void handleDisconnectDevice()}
        title={t("account.deviceDisconnect")}
        message={
          disconnectTarget
            ? t("account.deviceDisconnectConfirm", {
                name: disconnectTarget.name || disconnectTarget.slug,
              })
            : undefined
        }
        confirmLabel={t("account.deviceDisconnect")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={disconnectingDevice}
        locale={toneLocale}
      />

      {/* Create Personal Access Token Dialog */}
      <ToneDialog
        open={tokenDialogOpen}
        onClose={() => {
          if (!creatingToken) setTokenDialogOpen(false);
        }}
        closeDisabled={creatingToken}
        title={tOps("ops.settings.tokens.newBtn")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingToken}
              onClick={() => setTokenDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingToken}
              disabled={!tokenName.trim()}
              onClick={() => void handleCreateToken()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {tokenFormError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "创建访问令牌失败" : "Unable to create access token"}
              dismissible
              onDismiss={() => setTokenFormError(null)}
            >
              {tokenFormError}
            </ToneAlert>
          )}
          <ToneField controlId="pat-name" label={tOps("ops.settings.tokens.name")} required>
            <ToneInput
              id="pat-name"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              onKeyDown={handleTokenKeyDown}
              placeholder={tOps("ops.settings.tokens.namePlaceholder")}
            />
          </ToneField>
          <div className="grid gap-3 sm:grid-cols-2">
            <ToneField controlId="pat-scope" label={t("account.tokenScope")}>
              <ToneSelect
                id="pat-scope"
                size="sm"
                value={tokenScope}
                onValueChange={(val) => setTokenScope(val as "full" | "cli_mcp" | "read")}
                options={scopeSelectOptions}
                aria-label={t("account.tokenScope")}
              />
            </ToneField>
            <ToneField
              controlId="pat-expiry"
              label={tOps("ops.settings.tokens.expiresDays")}
              optionalLabel={t("common.optional")}
            >
              <ToneNumberField
                id="pat-expiry"
                size="sm"
                layout="stacked"
                min={1}
                max={365}
                step={1}
                value={tokenExpiryDays.trim() ? Number(tokenExpiryDays) : null}
                onValueChange={(val) => setTokenExpiryDays(val === null ? "" : String(val))}
                locale={toneLocale}
              />
            </ToneField>
          </div>
        </div>
      </ToneDialog>
    </div>
  );
}

export default AccountSecurityView;
