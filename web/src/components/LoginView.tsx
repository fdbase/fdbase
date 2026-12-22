import { KeyRound, Lock, LogIn, Server, User } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { toneToast } from "@/components/ui/toaster";
import type { AppLocale } from "@/lib/brand";
import { getDesktopBridge, isFDBaseDesktop, isMacDesktop } from "@/lib/desktop-bridge";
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

function extractHostLabel(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.host;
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
  const inDesktop = isFDBaseDesktop();
  const [desktopPlatform, setDesktopPlatform] = useState<string | undefined>(undefined);
  const [desktopServerLabel, setDesktopServerLabel] = useState<string>("");
  const macDesktop = isMacDesktop(desktopPlatform);

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      const label =
        info?.serverAlias ||
        srv?.alias ||
        extractHostLabel(info?.serverOrigin || srv?.url) ||
        srv?.name ||
        "";
      setDesktopServerLabel(label);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    api
      .listPublicOIDCProviders()
      .then((items) => {
        if (!active) return;
        setOidcProviders(items.filter((item) => item.enabled !== false));
      })
      .catch(() => {
        if (!active) return;
        setOidcProviders([]);
      });
    return () => {
      active = false;
    };
  }, []);

  function handleSwitchServer() {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const fn = bridge.showServerSwitcher ?? bridge.openServerLauncher;
    if (typeof fn === "function") {
      void fn();
    }
  }

  async function completeDesktopAuthReload() {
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
        await completeDesktopAuthReload();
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
        await completeDesktopAuthReload();
      } else {
        setError(res?.error || t("login.oidcFailed"));
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("login.oidcFailed"));
    } finally {
      setRedeemingManualCode(false);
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

  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)] lg:grid lg:h-dvh lg:grid-cols-12 lg:overflow-hidden"
    >
      {/* Desktop Full-Height Brand Monolith Stage (6 cols) */}
      <LoginBrandPanel
        brandName={brandName}
        locale={locale}
        macDesktop={macDesktop}
        className="rounded-none border-0 border-r border-[var(--tone-border)] lg:col-span-6 lg:min-h-0"
      />

      {/* Right Sign-in Stage (6 cols on Desktop, full screen on Mobile) */}
      <div className="flex min-h-dvh flex-1 flex-col lg:col-span-6 lg:h-full lg:min-h-0">
        <header
          className={toneCn(
            "flex items-center justify-between gap-2 px-4 py-4 sm:px-6 lg:justify-end lg:px-10",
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

        <main className="flex flex-1 items-center justify-center px-4 pb-12 sm:px-6 lg:px-12 lg:pb-16">
          <div className="w-full max-w-md space-y-5">
            {/* Mobile Compact 3D Brand Strip (< lg) */}
            <div className="relative h-36 overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:hidden">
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
              <ToneCardContent className="space-y-5 p-6 sm:p-7">
                <h1 className="text-[length:var(--tone-text-lg)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                  {t("login.title")}
                </h1>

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
                    if (composingRef.current || performance.now() - imeGuardAtRef.current < 80) {
                      return;
                    }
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
                  </ToneField>

                  <ToneButton
                    type="submit"
                    variant="primary"
                    size="md"
                    loading={submitting}
                    className="w-full justify-center"
                  >
                    <LogIn className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    {t("login.submit")}
                  </ToneButton>
                </form>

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
