import { AlertTriangle, KeyRound, Lock, LogIn, QrCode, User } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiGovOps, type PairCodePreviewResponse } from "@/lib/api-gov-ops";
import { getDesktopBridge, isFDBaseDesktop, needsMacTrafficLightInset } from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import { canBindDesktopVfsTokenForView } from "@/shell/app-shell-utils";
import type { AuthMeResponse, OIDCProviderItem } from "@/types";

import { LoginBrandPanel } from "./BrandVisuals";
import { FdbaseMark } from "./FdbaseMark";
import { ProviderLogo, hasBuiltinLogo } from "./ProviderLogo";

interface LoginViewProps {
  revokedNotice?: boolean;
  onDismissRevokedNotice?: () => void;
  onSuccess: (auth: AuthMeResponse) => void;
}

type LoginMethod = "password" | "pair_code";

export function LoginView({
  revokedNotice = false,
  onDismissRevokedNotice,
  onSuccess,
}: LoginViewProps) {
  const { locale, toneLocale, brandName, t } = useI18n();
  const isZh = locale === "zh-CN";
  const inDesktop = isFDBaseDesktop();
  const [desktopPlatform, setDesktopPlatform] = useState<string | undefined>(undefined);
  const [desktopHostname, setDesktopHostname] = useState<string | undefined>(undefined);
  const [desktopTopChrome, setDesktopTopChrome] = useState<{
    hasTopChrome?: boolean;
    showTopChrome?: boolean;
    isFullScreen?: boolean;
  }>({});
  const macDesktop = needsMacTrafficLightInset(
    desktopPlatform,
    desktopTopChrome.hasTopChrome ?? desktopTopChrome.showTopChrome,
    desktopTopChrome.isFullScreen,
  );

  const [loginMethod, setLoginMethod] = useState<LoginMethod>("password");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [passwordStatus, setPasswordStatus] = useState<ToneStatefulButtonStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [instanceStatus, setInstanceStatus] = useState<"online" | "offline" | null>(null);

  // Pair code login state
  const [pairCode, setPairCode] = useState("");
  const [pairPreview, setPairPreview] = useState<PairCodePreviewResponse | null>(null);
  const [redeemingPairCode, setRedeemingPairCode] = useState(false);
  const [pairStatus, setPairStatus] = useState<ToneStatefulButtonStatus>("idle");

  // OIDC state
  const [oidcProviders, setOidcProviders] = useState<OIDCProviderItem[]>([]);
  const [oidcLoadingSlug, setOidcLoadingSlug] = useState<string | null>(null);
  const [showManualOidc, setShowManualOidc] = useState(false);
  const [manualOidcCode, setManualOidcCode] = useState("");
  const [redeemingManualCode, setRedeemingManualCode] = useState(false);

  const usernameInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const imeGuardAtRef = useRef(0);
  const completingOidcRef = useRef(false);
  const oidcAttemptRef = useRef(0);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    if (typeof bridge.getAppInfo === "function") {
      bridge
        .getAppInfo()
        .then((info) => {
          if (!active || !info) return;
          if (info.platform) setDesktopPlatform(info.platform);
          if (info.hostname) setDesktopHostname(info.hostname);
          if (typeof info.hasTopChrome === "boolean" || typeof info.isFullScreen === "boolean") {
            setDesktopTopChrome({
              hasTopChrome: info.hasTopChrome,
              isFullScreen: info.isFullScreen,
            });
          }
        })
        .catch(() => {});
    }
    const unsubChrome =
      typeof bridge.onTopChromeChange === "function"
        ? bridge.onTopChromeChange((state) => {
            if (active && state) setDesktopTopChrome(state);
          })
        : undefined;
    return () => {
      active = false;
      unsubChrome?.();
    };
  }, []);

  useEffect(() => {
    let active = true;
    api
      .getSetupStatus()
      .then(() => {
        if (active) setInstanceStatus("online");
      })
      .catch(() => {
        if (active) setInstanceStatus("offline");
      });
    api
      .listPublicOIDCProviders()
      .then((items) => {
        if (active) setOidcProviders(items.filter((item) => item.enabled !== false));
      })
      .catch(() => {
        if (active) setOidcProviders([]);
      });
    return () => {
      active = false;
    };
  }, []);

  async function completeAuthReload() {
    if (completingOidcRef.current) return;
    completingOidcRef.current = true;
    try {
      const auth = await api.getMe();
      toneToast.success(
        t("login.welcomeToast", { name: auth.user.display_name || auth.user.username }),
      );
      onSuccess(auth);
    } finally {
      completingOidcRef.current = false;
    }
  }

  async function bindDesktopVfsTokenBestEffort(token?: string) {
    const trimmed = token?.trim();
    const bridge = getDesktopBridge();
    if (!trimmed || !bridge || typeof bridge.bindServerVfsToken !== "function") return;
    try {
      const windowOrigin = typeof window !== "undefined" ? window.location.origin : "";
      const serverMeta =
        typeof bridge.getServerMeta === "function"
          ? await bridge.getServerMeta().catch(() => null)
          : null;
      const activeServer =
        !serverMeta?.serverOrigin && typeof bridge.getActiveServer === "function"
          ? await bridge.getActiveServer().catch(() => null)
          : null;
      if (!canBindDesktopVfsTokenForView({ windowOrigin, serverMeta, activeServer })) {
        return;
      }
      await bridge.bindServerVfsToken(trimmed);
    } catch {
      // Non-fatal: fallback auto-bind also runs post-login in useShellKeyboardAndDesktop.
    }
  }

  function handleCancelDesktopOidc() {
    oidcAttemptRef.current += 1;
    setOidcLoadingSlug(null);
    setShowManualOidc(false);
    setManualOidcCode("");
    setError(null);
    const bridge = getDesktopBridge();
    if (bridge && typeof bridge.cancelOIDCLogin === "function") {
      void Promise.resolve(bridge.cancelOIDCLogin()).catch(() => {});
    }
  }

  async function handleDesktopOidcLogin(providerSlug: string) {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.startOIDCLogin !== "function") {
      window.location.assign(api.getOIDCLoginUrl(providerSlug));
      return;
    }
    const attemptId = oidcAttemptRef.current + 1;
    oidcAttemptRef.current = attemptId;
    setOidcLoadingSlug(providerSlug);
    setError(null);
    try {
      const res = await bridge.startOIDCLogin(providerSlug);
      if (attemptId !== oidcAttemptRef.current) return;
      if (res?.ok) {
        await completeAuthReload();
      } else if (res?.errorCode === "OIDC_CANCELLED" || res?.error === "OIDC_CANCELLED") {
        // User cancelled loopback sign-in; keep UI clean without an error alert.
      } else {
        setShowManualOidc(true);
        setError(t("login.oidcFailed"));
      }
    } catch (err) {
      if (attemptId !== oidcAttemptRef.current) return;
      setShowManualOidc(true);
      setError(formatHumanError(err, t, "login.oidcFailed").message);
    } finally {
      if (attemptId === oidcAttemptRef.current) {
        setOidcLoadingSlug(null);
      }
    }
  }

  async function handleRedeemManualOidcCode() {
    const code = manualOidcCode.trim();
    const bridge = getDesktopBridge();
    if (!code || !bridge || typeof bridge.redeemManualOidcCode !== "function") return;
    setRedeemingManualCode(true);
    setError(null);
    try {
      const res = await bridge.redeemManualOidcCode(code);
      if (res?.ok) {
        setManualOidcCode("");
        setShowManualOidc(false);
        await completeAuthReload();
      } else {
        setError(t("login.oidcFailed"));
      }
    } catch (err) {
      setError(formatHumanError(err, t, "login.oidcFailed").message);
    } finally {
      setRedeemingManualCode(false);
    }
  }

  async function handlePreviewPairCode() {
    const code = pairCode.trim();
    if (!code) return;
    setError(null);
    try {
      const res = await apiGovOps.previewPairCode(code);
      setPairPreview(res);
    } catch (err) {
      setPairPreview(null);
      setError(formatHumanError(err, t, "login.failed").message);
    }
  }

  async function handleRedeemPairCode() {
    const code = pairCode.trim();
    if (!code || redeemingPairCode) return;
    setRedeemingPairCode(true);
    setPairStatus("loading");
    setError(null);
    try {
      const redeemRes = await apiGovOps.redeemPairCode(
        code,
        desktopHostname || (inDesktop ? "FDBase Desktop" : "Web Browser"),
      );
      if (inDesktop && redeemRes?.desktop_token) {
        await bindDesktopVfsTokenBestEffort(redeemRes.desktop_token);
      }
      setPairStatus("success");
      await completeAuthReload();
    } catch (err) {
      setPairStatus("error");
      setError(formatHumanError(err, t, "login.failed").message);
    } finally {
      setRedeemingPairCode(false);
    }
  }

  async function handleSubmit() {
    if (submitting) return;
    const trimmedUser = username.trim();
    if (!trimmedUser) {
      setError(t("login.requiredError"));
      setPasswordStatus("error");
      usernameInputRef.current?.focus();
      return;
    }
    if (!password) {
      setError(t("login.requiredError"));
      setPasswordStatus("error");
      passwordInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setPasswordStatus("loading");
    setError(null);
    try {
      const auth = await api.login({
        username: trimmedUser,
        password,
        ...(inDesktop
          ? {
              issue_desktop_token: true,
              device_name: desktopHostname || "FDBase Desktop",
            }
          : {}),
      });
      if (inDesktop && auth.desktop_token) {
        await bindDesktopVfsTokenBestEffort(auth.desktop_token);
      }
      setPasswordStatus("success");
      toneToast.success(
        t("login.welcomeToast", { name: auth.user.display_name || auth.user.username }),
      );
      onSuccess(auth);
    } catch (err) {
      setPasswordStatus("error");
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setError(t("login.failed"));
      } else {
        setError(formatHumanError(err, t, "login.failed").message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  const methodOptions: ReadonlyArray<ToneSegmentedOption<LoginMethod>> = [
    { value: "password", label: isZh ? "账号密码" : "Password" },
    { value: "pair_code", label: isZh ? "配对码登录" : "Pair Code" },
  ];

  const showHeader = instanceStatus === "offline" || inDesktop;

  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)] lg:grid lg:h-dvh lg:grid-cols-12 lg:overflow-hidden"
    >
      <LoginBrandPanel
        brandName={brandName}
        locale={locale}
        macDesktop={macDesktop}
        className="rounded-none border-0 border-r border-[var(--tone-border)] lg:col-span-6 lg:min-h-0"
      />

      <div className="flex min-h-dvh flex-1 flex-col lg:col-span-6 lg:h-full lg:min-h-0 lg:overflow-y-auto">
        {showHeader && (
          <header
            className={toneCn(
              "flex items-center justify-end gap-2 px-4 pt-3.5 sm:px-6 lg:px-10",
              inDesktop && "desktop-drag-region min-h-10",
              macDesktop ? "pl-[84px] lg:pt-8" : "lg:pt-6",
            )}
          >
            {instanceStatus === "offline" && (
              <div className="desktop-no-drag flex items-center gap-2">
                <ToneBadge tone="destructive">
                  {isZh ? "暂时无法连接" : "Unable to connect"}
                </ToneBadge>
              </div>
            )}
          </header>
        )}

        <main
          className={toneCn(
            "flex flex-1 items-start justify-center px-4 pb-[max(2.5rem,calc(1.5rem+var(--tone-safe-bottom)))] sm:px-6 lg:px-12 lg:pt-[18vh] lg:pb-16",
            showHeader
              ? "pt-4 sm:pt-8"
              : "pt-[max(2.5rem,calc(1.5rem+var(--tone-safe-top)))] sm:pt-14",
          )}
        >
          <div className="tone-view-enter w-full max-w-md">
            <div className="mb-6 flex items-center gap-2.5 lg:hidden">
              <FdbaseMark
                size={26}
                tone="ink"
                animated
                state={
                  submitting || redeemingPairCode
                    ? "thinking"
                    : passwordStatus === "success" || pairStatus === "success"
                      ? "success"
                      : "idle"
                }
              />
              <span className="text-[length:var(--tone-text-lg)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {brandName}
              </span>
            </div>

            <ToneCard>
              <ToneCardContent className="space-y-5 p-5 sm:p-7">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h1 className="text-[length:var(--tone-text-lg)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                    {t("login.title")}
                  </h1>
                  <ToneSegmentedControl
                    size="sm"
                    options={methodOptions}
                    value={loginMethod}
                    onChange={(next) => {
                      setLoginMethod(next);
                      setError(null);
                    }}
                    aria-label={isZh ? "登录方式" : "Sign-in method"}
                  />
                </div>

                {revokedNotice && (
                  <ToneAlert
                    tone="warning"
                    title={isZh ? "登录状态已失效" : "Session expired"}
                    locale={toneLocale}
                    dismissible
                    onDismiss={onDismissRevokedNotice}
                  >
                    {t("login.sessionRevoked")}
                  </ToneAlert>
                )}

                {error && (
                  <ToneAlert
                    tone="destructive"
                    title={isZh ? "登录未完成" : "Sign-in failed"}
                    locale={toneLocale}
                    dismissible
                    onDismiss={() => setError(null)}
                  >
                    {error}
                  </ToneAlert>
                )}

                <ToneTransitionPanel
                  activeKey={loginMethod}
                  direction={loginMethod === "pair_code" ? 1 : -1}
                >
                  {loginMethod === "password" ? (
                    <form
                      className="space-y-4"
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false;
                        imeGuardAtRef.current = performance.now();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && isImeComposing(e)) {
                          e.preventDefault();
                          imeGuardAtRef.current = performance.now();
                        }
                      }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (composingRef.current || performance.now() - imeGuardAtRef.current < 80)
                          return;
                        void handleSubmit();
                      }}
                    >
                      <ToneField
                        htmlFor="login-username"
                        label={t("login.username")}
                        required
                        invalid={Boolean(error && !username.trim())}
                      >
                        <ToneInput
                          ref={usernameInputRef}
                          id="login-username"
                          value={username}
                          onChange={(e) => {
                            setUsername(e.target.value);
                            if (error) setError(null);
                            if (passwordStatus === "error") setPasswordStatus("idle");
                          }}
                          leadingIcon={
                            <User
                              className="h-4 w-4"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                          placeholder={t("login.usernamePlaceholder")}
                          autoComplete="username"
                          autoFocus
                        />
                      </ToneField>

                      <ToneField
                        htmlFor="login-password"
                        label={t("login.password")}
                        required
                        invalid={Boolean(error && !password)}
                      >
                        <ToneInput
                          ref={passwordInputRef}
                          id="login-password"
                          type="password"
                          togglePassword
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value);
                            if (error) setError(null);
                            if (passwordStatus === "error") setPasswordStatus("idle");
                          }}
                          onKeyUp={(e) => {
                            setCapsLockOn(e.getModifierState("CapsLock"));
                          }}
                          leadingIcon={
                            <Lock
                              className="h-4 w-4"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                          placeholder={t("login.passwordPlaceholder")}
                          autoComplete="current-password"
                        />
                        <ToneCollapse open={capsLockOn} unmountOnExit>
                          <div className="mt-1.5 flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
                            <AlertTriangle
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span>
                              {isZh ? "大写锁定 (Caps Lock) 已开启" : "Caps Lock is enabled"}
                            </span>
                          </div>
                        </ToneCollapse>
                      </ToneField>

                      <ToneStatefulButton
                        type="submit"
                        variant="primary"
                        size="md"
                        className="w-full"
                        status={passwordStatus}
                        locale={toneLocale}
                        idleIcon={
                          <LogIn
                            className="h-4 w-4"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        }
                        idleLabel={t("login.submit")}
                        loadingLabel={isZh ? "正在登录…" : "Signing in…"}
                        successLabel={isZh ? "已登录" : "Signed in"}
                        errorLabel={isZh ? "重新登录" : "Try again"}
                      />

                      <p className="text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                        {isZh
                          ? "忘记密码？请联系组织管理员在「成员与权限」中重置。"
                          : "Forgot password? Ask an org admin to reset it under Access & Governance."}
                      </p>
                    </form>
                  ) : (
                    <div className="space-y-4">
                      <ToneField
                        htmlFor="login-pair-code"
                        label={isZh ? "一次性设备配对码" : "One-time Device Pair Code"}
                        required
                      >
                        <div className="flex items-center gap-2">
                          <div className="min-w-0 flex-1">
                            <ToneInput
                              id="login-pair-code"
                              value={pairCode}
                              onChange={(e) => {
                                setPairCode(e.target.value);
                                setPairPreview(null);
                                if (error) setError(null);
                                if (pairStatus === "error") setPairStatus("idle");
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !isImeComposing(e) && pairCode.trim()) {
                                  e.preventDefault();
                                  void handleRedeemPairCode();
                                }
                              }}
                              leadingIcon={
                                <QrCode
                                  className="h-4 w-4"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              }
                              placeholder={
                                isZh ? "粘贴管理员或桌面端生成的配对码…" : "Paste pair code…"
                              }
                              className="font-mono"
                            />
                          </div>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            className="shrink-0"
                            disabled={!pairCode.trim()}
                            onClick={() => void handlePreviewPairCode()}
                          >
                            {isZh ? "校验" : "Verify"}
                          </ToneButton>
                        </div>
                      </ToneField>

                      <ToneCollapse open={Boolean(pairPreview)} unmountOnExit>
                        {pairPreview && (
                          <ToneCallout tone="success" title={null} locale={toneLocale}>
                            <div className="text-[length:var(--tone-text-xs)]">
                              {isZh
                                ? `有效配对码：${pairPreview.user_display_name || pairPreview.username || "授权账号"}${pairPreview.org_name ? ` · ${pairPreview.org_name}` : ""}`
                                : `Valid code for ${pairPreview.user_display_name || pairPreview.username || "authorized user"}${pairPreview.org_name ? ` · ${pairPreview.org_name}` : ""}`}
                            </div>
                          </ToneCallout>
                        )}
                      </ToneCollapse>

                      <ToneStatefulButton
                        variant="primary"
                        size="md"
                        className="w-full"
                        status={pairStatus}
                        locale={toneLocale}
                        disabled={!pairCode.trim()}
                        onClick={() => void handleRedeemPairCode()}
                        idleIcon={
                          <LogIn
                            className="h-4 w-4"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        }
                        idleLabel={isZh ? "使用配对码登录" : "Sign In with Pair Code"}
                        loadingLabel={isZh ? "正在验证配对码…" : "Verifying…"}
                        successLabel={isZh ? "已配对登录" : "Signed in"}
                        errorLabel={isZh ? "重试配对码" : "Retry code"}
                      />
                    </div>
                  )}
                </ToneTransitionPanel>

                {oidcProviders.length > 0 && (
                  <div className="space-y-3 pt-1">
                    <div className="flex items-center gap-3">
                      <ToneSeparator className="flex-1" />
                      <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("login.ssoDivider")}
                      </span>
                      <ToneSeparator className="flex-1" />
                    </div>

                    <div className="space-y-2">
                      {oidcProviders.map((provider) => {
                        const providerIcon =
                          hasBuiltinLogo(provider.slug) || hasBuiltinLogo(provider.display_name) ? (
                            <ProviderLogo
                              name={provider.display_name}
                              providerKey={provider.slug}
                              size={16}
                              variant="duotone"
                            />
                          ) : (
                            <KeyRound
                              className="h-4 w-4"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          );
                        return inDesktop ? (
                          <ToneButton
                            key={provider.slug}
                            variant="secondary"
                            size="md"
                            fullWidth
                            className="tone-pressable"
                            loading={oidcLoadingSlug === provider.slug}
                            disabled={oidcLoadingSlug !== null && oidcLoadingSlug !== provider.slug}
                            onClick={() => void handleDesktopOidcLogin(provider.slug)}
                          >
                            {providerIcon}
                            {t("login.ssoButton", { provider: provider.display_name })}
                          </ToneButton>
                        ) : (
                          <ToneButton
                            key={provider.slug}
                            variant="secondary"
                            size="md"
                            fullWidth
                            className="tone-pressable"
                            render={
                              <a href={provider.login_url || api.getOIDCLoginUrl(provider.slug)} />
                            }
                          >
                            {providerIcon}
                            {t("login.ssoButton", { provider: provider.display_name })}
                          </ToneButton>
                        );
                      })}
                    </div>

                    {inDesktop && oidcLoadingSlug && (
                      <ToneCallout tone="info" title={null} locale={toneLocale}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span>{t("login.oidcPending")}</span>
                          <div className="flex items-center gap-2">
                            <ToneButton
                              variant="link"
                              size="xs"
                              onClick={() => setShowManualOidc(true)}
                            >
                              {t("login.oidcManualToggle")}
                            </ToneButton>
                            <ToneButton
                              variant="secondary"
                              size="xs"
                              onClick={() => handleCancelDesktopOidc()}
                            >
                              {t("login.oidcCancel")}
                            </ToneButton>
                          </div>
                        </div>
                      </ToneCallout>
                    )}

                    <ToneCollapse open={Boolean(inDesktop && showManualOidc)} unmountOnExit>
                      <div className="flex items-center gap-2 pt-1">
                        <div className="min-w-0 flex-1">
                          <ToneInput
                            size="sm"
                            value={manualOidcCode}
                            onChange={(e) => setManualOidcCode(e.target.value)}
                            placeholder={t("login.oidcManualPlaceholder")}
                            aria-label={t("login.oidcManualPlaceholder")}
                            className="font-mono"
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !isImeComposing(e)) {
                                e.preventDefault();
                                void handleRedeemManualOidcCode();
                              }
                            }}
                          />
                        </div>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          className="shrink-0"
                          loading={redeemingManualCode}
                          disabled={!manualOidcCode.trim()}
                          onClick={() => void handleRedeemManualOidcCode()}
                        >
                          {t("login.oidcManualSubmit")}
                        </ToneButton>
                      </div>
                    </ToneCollapse>
                  </div>
                )}
              </ToneCardContent>
            </ToneCard>

            <div className="mt-4 flex items-center justify-center">
              <a
                href="https://fdbase.com"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:text-[var(--tone-ink)]"
              >
                Powered by FDBase
              </a>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
