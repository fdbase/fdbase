import { AlertTriangle, KeyRound, Lock, LogIn, QrCode, Server, User } from "lucide-react";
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
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { toneToast } from "@/components/ui/toaster";
import { apiGovOps, type PairCodePreviewResponse } from "@/lib/api-gov-ops";
import type { AppLocale } from "@/lib/brand";
import { getDesktopBridge, isFDBaseDesktop, needsMacTrafficLightInset } from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { AuthMeResponse, OIDCProviderItem } from "@/types";

import { LoginBrandPanel } from "./BrandVisuals";
import { FdbaseMark } from "./FdbaseMark";

interface LoginViewProps {
  revokedNotice?: boolean;
  onDismissRevokedNotice?: () => void;
  onSuccess: (auth: AuthMeResponse) => void;
}

const LOCALE_OPTIONS: ReadonlyArray<ToneSegmentedOption<AppLocale>> = [
  { value: "zh-CN", label: "中文" },
  { value: "en", label: "EN" },
];

type LoginMethod = "password" | "pair_code";

function extractHostLabel(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function LoginView({
  revokedNotice = false,
  onDismissRevokedNotice,
  onSuccess,
}: LoginViewProps) {
  const { locale, toneLocale, setLocale, brandName, t } = useI18n();
  const isZh = locale === "zh-CN";
  const inDesktop = isFDBaseDesktop();
  const [desktopPlatform, setDesktopPlatform] = useState<string | undefined>(undefined);
  const [desktopTopChrome, setDesktopTopChrome] = useState<{
    hasTopChrome?: boolean;
    isFullScreen?: boolean;
  }>({});
  const [desktopServerLabel, setDesktopServerLabel] = useState<string>("");
  const macDesktop = needsMacTrafficLightInset(
    desktopPlatform,
    desktopTopChrome.hasTopChrome,
    desktopTopChrome.isFullScreen,
  );

  const [loginMethod, setLoginMethod] = useState<LoginMethod>("password");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [instanceStatus, setInstanceStatus] = useState<"online" | "offline" | null>(null);

  // Pair code login state
  const [pairCode, setPairCode] = useState("");
  const [pairPreview, setPairPreview] = useState<PairCodePreviewResponse | null>(null);
  const [redeemingPairCode, setRedeemingPairCode] = useState(false);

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

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    void Promise.allSettled([
      typeof bridge.getAppInfo === "function" ? bridge.getAppInfo() : Promise.resolve(null),
      typeof bridge.getActiveServer === "function"
        ? bridge.getActiveServer()
        : Promise.resolve(null),
    ]).then(([infoRes, srvRes]) => {
      if (!active) return;
      const info = infoRes.status === "fulfilled" ? infoRes.value : null;
      const srv = srvRes.status === "fulfilled" ? srvRes.value : null;
      if (info?.platform) setDesktopPlatform(info.platform);
      if (
        info &&
        (typeof info.hasTopChrome === "boolean" || typeof info.isFullScreen === "boolean")
      ) {
        setDesktopTopChrome({ hasTopChrome: info.hasTopChrome, isFullScreen: info.isFullScreen });
      }
      const label =
        info?.serverAlias ||
        srv?.alias ||
        extractHostLabel(info?.serverOrigin || srv?.url) ||
        srv?.name ||
        "";
      setDesktopServerLabel(label);
    });
    const unsubChrome =
      typeof bridge.onTopChromeChange === "function"
        ? bridge.onTopChromeChange((state) => {
            if (active) setDesktopTopChrome(state);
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

  function handleSwitchServer() {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const fn = bridge.showServerSwitcher ?? bridge.openServerLauncher;
    if (typeof fn === "function") void fn();
  }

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

  async function handleDesktopOidcLogin(providerSlug: string) {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.startOIDCLogin !== "function") {
      window.location.assign(api.getOIDCLoginUrl(providerSlug));
      return;
    }
    setOidcLoadingSlug(providerSlug);
    setError(null);
    try {
      const res = await bridge.startOIDCLogin(providerSlug);
      if (res?.ok) {
        await completeAuthReload();
      } else {
        setShowManualOidc(true);
        setError(res?.error || t("login.oidcFailed"));
      }
    } catch (err) {
      setShowManualOidc(true);
      setError(err instanceof Error && err.message ? err.message : t("login.oidcFailed"));
    } finally {
      setOidcLoadingSlug(null);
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
        setError(res?.error || t("login.oidcFailed"));
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("login.oidcFailed"));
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
      setError(
        err instanceof Error
          ? err.message
          : isZh
            ? "配对码无效或已过期"
            : "Invalid or expired pair code",
      );
    }
  }

  async function handleRedeemPairCode() {
    const code = pairCode.trim();
    if (!code || redeemingPairCode) return;
    setRedeemingPairCode(true);
    setError(null);
    try {
      await apiGovOps.redeemPairCode(code, inDesktop ? "FDBase Desktop" : "Web Browser");
      await completeAuthReload();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : isZh ? "配对登录失败" : "Pair code sign-in failed",
      );
    } finally {
      setRedeemingPairCode(false);
    }
  }

  async function handleSubmit() {
    if (submitting) return;
    const trimmedUser = username.trim();
    if (!trimmedUser) {
      setError(t("login.requiredError"));
      usernameInputRef.current?.focus();
      return;
    }
    if (!password) {
      setError(t("login.requiredError"));
      passwordInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const auth = await api.login({ username: trimmedUser, password });
      toneToast.success(
        t("login.welcomeToast", { name: auth.user.display_name || auth.user.username }),
      );
      onSuccess(auth);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setError(t("login.failed"));
      } else {
        setError(err instanceof Error && err.message ? err.message : t("login.failed"));
      }
    } finally {
      setSubmitting(false);
    }
  }

  const methodOptions: ReadonlyArray<ToneSegmentedOption<LoginMethod>> = [
    { value: "password", label: isZh ? "账号密码" : "Password" },
    { value: "pair_code", label: isZh ? "配对码登录" : "Pair Code" },
  ];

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

      <div className="flex min-h-dvh flex-1 flex-col lg:col-span-6 lg:h-full lg:min-h-0">
        <header
          className={toneCn(
            "flex items-center justify-between gap-2 px-4 py-3.5 sm:px-6 lg:justify-end lg:px-10",
            inDesktop && "desktop-drag-region",
            macDesktop ? "pl-[84px] lg:pt-8" : "lg:pt-6",
          )}
        >
          <div className="flex items-center gap-2 lg:hidden">
            <div className="flex h-8 w-8 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
              <FdbaseMark size={18} />
            </div>
            <span className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
              {brandName}
            </span>
          </div>

          <div className="desktop-no-drag flex items-center gap-2">
            {instanceStatus && (
              <ToneBadge tone={instanceStatus === "online" ? "success" : "destructive"}>
                {instanceStatus === "online"
                  ? isZh
                    ? "实例在线"
                    : "Server Online"
                  : isZh
                    ? "服务不可达"
                    : "Unreachable"}
              </ToneBadge>
            )}
            {inDesktop && (
              <ToneButton
                variant="ghost"
                size="sm"
                onClick={handleSwitchServer}
                className="max-w-[200px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <Server
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">
                  {desktopServerLabel
                    ? `${desktopServerLabel} · ${t("desktop.switchServer")}`
                    : t("desktop.switchServer")}
                </span>
              </ToneButton>
            )}
            <ToneSegmentedControl
              aria-label={t("common.language")}
              size="sm"
              options={LOCALE_OPTIONS}
              value={locale}
              onChange={(next) => setLocale(next, true)}
            />
          </div>
        </header>

        <main className="flex flex-1 items-center justify-center px-4 pb-8 sm:px-6 lg:px-12 lg:pb-16">
          <div className="w-full max-w-md space-y-4">
            {/* Compact Mobile Brand Strip (h-20 keeps submit button visible when keyboard opens) */}
            <div className="relative h-20 overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:hidden">
              <img
                src="/brand-hero-light.jpg"
                alt=""
                aria-hidden="true"
                className="h-full w-full object-cover object-center dark:hidden"
              />
              <img
                src="/brand-hero-dark.jpg"
                alt=""
                aria-hidden="true"
                className="hidden h-full w-full object-cover object-center dark:block"
              />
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
                    locale={toneLocale}
                    dismissible
                    onDismiss={() => setError(null)}
                  >
                    {error}
                  </ToneAlert>
                )}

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
                      {capsLockOn && (
                        <div className="mt-1.5 flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning)]">
                          <AlertTriangle
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          <span>
                            {isZh ? "大写锁定 (Caps Lock) 已开启" : "Caps Lock is enabled"}
                          </span>
                        </div>
                      )}
                    </ToneField>

                    <ToneButton
                      type="submit"
                      variant="primary"
                      size="md"
                      loading={submitting}
                      className="w-full justify-center"
                    >
                      <LogIn
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("login.submit")}
                    </ToneButton>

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
                          disabled={!pairCode.trim()}
                          onClick={() => void handlePreviewPairCode()}
                        >
                          {isZh ? "校验" : "Verify"}
                        </ToneButton>
                      </div>
                    </ToneField>

                    {pairPreview && (
                      <ToneCallout tone="info" title={null} locale={toneLocale}>
                        <div className="text-[length:var(--tone-text-xs)]">
                          {isZh
                            ? `有效配对码：${pairPreview.user_display_name || pairPreview.username || "授权账号"}${pairPreview.org_name ? ` · ${pairPreview.org_name}` : ""}`
                            : `Valid code for ${pairPreview.user_display_name || pairPreview.username || "authorized user"}${pairPreview.org_name ? ` · ${pairPreview.org_name}` : ""}`}
                        </div>
                      </ToneCallout>
                    )}

                    <ToneButton
                      variant="primary"
                      size="md"
                      loading={redeemingPairCode}
                      disabled={!pairCode.trim()}
                      className="w-full justify-center"
                      onClick={() => void handleRedeemPairCode()}
                    >
                      <LogIn
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isZh ? "使用配对码登录" : "Sign In with Pair Code"}
                    </ToneButton>
                  </div>
                )}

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
                      {oidcProviders.map((provider) =>
                        inDesktop ? (
                          <ToneButton
                            key={provider.slug}
                            variant="secondary"
                            size="md"
                            loading={oidcLoadingSlug === provider.slug}
                            disabled={oidcLoadingSlug !== null && oidcLoadingSlug !== provider.slug}
                            className="w-full justify-center"
                            onClick={() => void handleDesktopOidcLogin(provider.slug)}
                          >
                            <KeyRound
                              className="h-4 w-4"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("login.ssoButton", { provider: provider.display_name })}
                          </ToneButton>
                        ) : (
                          <ToneButton
                            key={provider.slug}
                            variant="secondary"
                            size="md"
                            className="w-full justify-center"
                            render={
                              <a href={provider.login_url || api.getOIDCLoginUrl(provider.slug)} />
                            }
                          >
                            <KeyRound
                              className="h-4 w-4"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("login.ssoButton", { provider: provider.display_name })}
                          </ToneButton>
                        ),
                      )}
                    </div>

                    {inDesktop && oidcLoadingSlug && (
                      <ToneCallout tone="info" title={null} locale={toneLocale}>
                        <div className="flex items-center justify-between gap-2">
                          <span>{t("login.oidcPending")}</span>
                          <ToneButton
                            variant="link"
                            size="xs"
                            onClick={() => setShowManualOidc(true)}
                          >
                            {t("login.oidcManualToggle")}
                          </ToneButton>
                        </div>
                      </ToneCallout>
                    )}

                    {inDesktop && showManualOidc && (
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
                          variant="primary"
                          size="sm"
                          loading={redeemingManualCode}
                          disabled={!manualOidcCode.trim()}
                          onClick={() => void handleRedeemManualOidcCode()}
                        >
                          {t("login.oidcManualSubmit")}
                        </ToneButton>
                      </div>
                    )}
                  </div>
                )}
              </ToneCardContent>
            </ToneCard>
          </div>
        </main>
      </div>
    </div>
  );
}
