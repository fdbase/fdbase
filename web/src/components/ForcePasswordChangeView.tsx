import { Check, KeyRound, Lock, LogOut } from "lucide-react";
import { useRef, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLocaleSwitcher, type ToneLocaleOption } from "@/components/ui/locale-switcher";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { toneToast } from "@/components/ui/toaster";
import type { AppLocale } from "@/lib/brand";
import { isFDBaseDesktop, isMacDesktop } from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { AuthMeResponse } from "@/types";

import { FdbaseMark } from "./FdbaseMark";

interface ForcePasswordChangeViewProps {
  auth: AuthMeResponse;
  onCompleted: (nextAuth: AuthMeResponse) => void;
  onSignOut: () => void;
}

const LOCALE_OPTIONS: ReadonlyArray<ToneLocaleOption> = [
  { value: "zh-CN", label: "中文", shortLabel: "中文", htmlLang: "zh-CN" },
  { value: "en", label: "English", shortLabel: "EN", htmlLang: "en" },
];

const MIN_PASSWORD_LENGTH = 8;

export function ForcePasswordChangeView({
  auth,
  onCompleted,
  onSignOut,
}: ForcePasswordChangeViewProps) {
  const { locale, toneLocale, setLocale, brandName, t } = useI18n();
  const inDesktop = isFDBaseDesktop();
  const macDesktop = isMacDesktop();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<ToneStatefulButtonStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<"current" | "new" | "confirm" | null>(null);

  const curPwInputRef = useRef<HTMLInputElement>(null);
  const newPwInputRef = useRef<HTMLInputElement>(null);
  const confirmPwInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const imeGuardAtRef = useRef(0);

  const passwordMet = newPassword.length >= MIN_PASSWORD_LENGTH;

  async function handleSubmit() {
    if (submitting) return;
    if (!currentPassword) {
      setError(t("login.requiredError"));
      setInvalidField("current");
      curPwInputRef.current?.focus();
      return;
    }
    if (!newPassword) {
      setError(t("login.requiredError"));
      setInvalidField("new");
      newPwInputRef.current?.focus();
      return;
    }
    if (!passwordMet) {
      setError(t("setup.error.passwordLength"));
      setInvalidField("new");
      newPwInputRef.current?.focus();
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t("auth.passwordMismatch"));
      setInvalidField("confirm");
      confirmPwInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setSubmitStatus("loading");
    setError(null);
    setInvalidField(null);
    try {
      await api.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
        revoke_other_sessions: true,
      });
      setSubmitStatus("success");
      toneToast.success(t("auth.passwordChanged"));
      try {
        const refreshed = await api.getMe();
        onCompleted({
          ...refreshed,
          user: { ...refreshed.user, must_change_password: false },
        });
      } catch {
        onCompleted({
          ...auth,
          user: { ...auth.user, must_change_password: false },
        });
      }
    } catch (err) {
      setSubmitStatus("error");
      setError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)]"
    >
      <header
        className={toneCn(
          "flex flex-wrap items-center justify-between gap-2 px-4 pt-[max(1rem,var(--tone-safe-top))] pb-3 sm:px-6 sm:py-4",
          inDesktop && "desktop-drag-region",
          macDesktop && "pl-[84px]",
        )}
      >
        <div className="flex items-center gap-2.5">
          <FdbaseMark
            size={22}
            tone="ink"
            animated
            state={
              submitStatus === "loading"
                ? "thinking"
                : submitStatus === "success"
                  ? "success"
                  : "idle"
            }
          />
          <span className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {brandName}
          </span>
        </div>

        <div className="desktop-no-drag flex items-center gap-2">
          <ToneLocaleSwitcher
            variant="segmented"
            size="sm"
            ariaLabel={t("common.language")}
            locale={toneLocale}
            locales={LOCALE_OPTIONS}
            value={locale}
            onValueChange={(next) => setLocale(next as AppLocale, true)}
          />
          <ToneButton variant="ghost" size="sm" onClick={onSignOut}>
            <LogOut className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("common.signOut")}
          </ToneButton>
        </div>
      </header>

      <main className="flex flex-1 items-start justify-center px-4 pt-6 pb-[max(3rem,calc(1.5rem+var(--tone-safe-bottom)))] sm:px-6 sm:pt-12 lg:pt-[14vh]">
        <div className="tone-view-enter w-full max-w-md">
          <ToneCard>
            <ToneCardContent className="space-y-5 p-6 sm:p-7">
              <div className="space-y-1">
                <h1 className="text-[length:var(--tone-text-lg)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                  {t("auth.forceChangeTitle")}
                </h1>
                <div className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  @{auth.user.username}
                </div>
              </div>

              {error && (
                <ToneAlert
                  tone="destructive"
                  title={locale === "zh-CN" ? "密码修改未完成" : "Password update failed"}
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
                    e.preventDefault();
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
                  controlId="force-cur-pw"
                  label={t("auth.currentPassword")}
                  required
                  invalid={invalidField === "current"}
                >
                  <ToneInput
                    ref={curPwInputRef}
                    id="force-cur-pw"
                    type="password"
                    togglePassword
                    autoComplete="current-password"
                    autoFocus
                    error={invalidField === "current"}
                    leadingIcon={
                      <Lock
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    }
                    value={currentPassword}
                    onChange={(e) => {
                      setCurrentPassword(e.target.value);
                      if (error) setError(null);
                      if (invalidField === "current") setInvalidField(null);
                    }}
                  />
                </ToneField>

                <div className="space-y-1.5">
                  <ToneField
                    controlId="force-new-pw"
                    label={t("auth.newPassword")}
                    required
                    invalid={invalidField === "new"}
                  >
                    <ToneInput
                      ref={newPwInputRef}
                      id="force-new-pw"
                      type="password"
                      togglePassword
                      autoComplete="new-password"
                      error={invalidField === "new"}
                      leadingIcon={
                        <KeyRound
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      }
                      value={newPassword}
                      onChange={(e) => {
                        setNewPassword(e.target.value);
                        if (error) setError(null);
                        if (invalidField === "new") setInvalidField(null);
                      }}
                    />
                  </ToneField>

                  <div
                    className={toneCn(
                      "tone-tabular flex items-center gap-1.5 text-[length:var(--tone-text-xs)]",
                      passwordMet ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                    )}
                  >
                    <Check
                      className={toneCn(
                        "h-3.5 w-3.5 shrink-0",
                        passwordMet ? "text-[var(--tone-success)]" : "text-[var(--tone-ink-faint)]",
                      )}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span>
                      {passwordMet
                        ? t("setup.passwordRuleMet")
                        : t("setup.passwordRuleProgress", {
                            count: Math.min(newPassword.length, MIN_PASSWORD_LENGTH),
                          })}
                    </span>
                  </div>
                </div>

                <ToneField
                  controlId="force-confirm-pw"
                  label={t("auth.confirmPassword")}
                  required
                  invalid={invalidField === "confirm"}
                >
                  <ToneInput
                    ref={confirmPwInputRef}
                    id="force-confirm-pw"
                    type="password"
                    togglePassword
                    autoComplete="new-password"
                    error={invalidField === "confirm"}
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      if (error) setError(null);
                      if (invalidField === "confirm") setInvalidField(null);
                    }}
                  />
                </ToneField>

                <ToneStatefulButton
                  type="submit"
                  variant="primary"
                  size="md"
                  className="w-full"
                  status={submitStatus}
                  locale={toneLocale}
                  idleIcon={
                    <KeyRound
                      className="h-4 w-4"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                  idleLabel={t("auth.changePasswordBtn")}
                  loadingLabel={locale === "zh-CN" ? "正在更新…" : "Updating…"}
                  successLabel={locale === "zh-CN" ? "密码已更新" : "Password updated"}
                  errorLabel={locale === "zh-CN" ? "重试修改" : "Try again"}
                />
              </form>
            </ToneCardContent>
          </ToneCard>
        </div>
      </main>
    </div>
  );
}

export default ForcePasswordChangeView;
