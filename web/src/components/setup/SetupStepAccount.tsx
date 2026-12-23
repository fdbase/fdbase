import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { useMemo } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneMeter } from "@/components/ui/meter";
import { ToneCollapse } from "@/components/ui/presence";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";

const MIN_PASSWORD_LENGTH = 8;

function evaluatePasswordStrength(pwd: string): {
  score: number;
  labelZH: string;
  labelEN: string;
} {
  if (!pwd) return { score: 0, labelZH: "请输入密码", labelEN: "Enter password" };
  let score = 0;
  if (pwd.length >= 8) score += 35;
  if (pwd.length >= 12) score += 20;
  if (/[a-z]/.test(pwd) && /[A-Z]/.test(pwd)) score += 20;
  if (/\d/.test(pwd)) score += 15;
  if (/[^a-zA-Z0-9]/.test(pwd)) score += 10;
  const clamped = Math.min(100, score);
  if (clamped >= 80)
    return { score: clamped, labelZH: "密码强度：强", labelEN: "Strength: Strong" };
  if (clamped >= 50) return { score: clamped, labelZH: "密码强度：中", labelEN: "Strength: Good" };
  return { score: clamped, labelZH: "密码强度：弱", labelEN: "Strength: Weak" };
}

export function SetupStepAccount({
  username,
  onUsernameChange,
  password,
  onPasswordChange,
  setupTokenRequired,
  setupToken,
  onSetupTokenChange,
  error,
  errorKeys,
  passwordInputRef,
  toneLocale,
  isZh,
  labels,
  onBack,
  onNext,
}: {
  username: string;
  onUsernameChange: (val: string) => void;
  password: string;
  onPasswordChange: (val: string) => void;
  setupTokenRequired: boolean;
  setupToken: string;
  onSetupTokenChange: (val: string) => void;
  error: string | null;
  errorKeys: {
    usernameRequired: string;
    passwordLength: string;
    tokenRequired: string;
  };
  passwordInputRef: React.RefObject<HTMLInputElement | null>;
  toneLocale: ToneLocale;
  isZh: boolean;
  labels: {
    username: string;
    usernamePlaceholder: string;
    password: string;
    passwordPlaceholder: string;
    passwordRuleMet: string;
    passwordRuleProgress: string;
    tokenLabel: string;
    tokenPlaceholder: string;
    back: string;
    next: string;
  };
  onBack: () => void;
  onNext: () => void;
}) {
  const passwordMet = password.length >= MIN_PASSWORD_LENGTH;
  const strength = useMemo(() => evaluatePasswordStrength(password), [password]);

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <ToneField
          htmlFor="setup-username"
          label={labels.username}
          required
          invalid={error === errorKeys.usernameRequired}
        >
          <ToneInput
            id="setup-username"
            value={username}
            onChange={(e) => onUsernameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                passwordInputRef.current?.focus();
              }
            }}
            placeholder={labels.usernamePlaceholder}
            autoComplete="username"
            className="font-mono"
          />
        </ToneField>

        <div className="space-y-2.5">
          <ToneField
            htmlFor="setup-password"
            label={labels.password}
            required
            invalid={error === errorKeys.passwordLength}
          >
            <ToneInput
              ref={passwordInputRef}
              id="setup-password"
              type="password"
              togglePassword
              value={password}
              onChange={(e) => onPasswordChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  onNext();
                }
              }}
              placeholder={labels.passwordPlaceholder}
              autoComplete="new-password"
            />
          </ToneField>

          <ToneCollapse open={password.length > 0} unmountOnExit>
            <ToneMeter
              value={strength.score}
              max={100}
              size="sm"
              tone="completion"
              segments={4}
              label={isZh ? strength.labelZH : strength.labelEN}
              showValue={false}
              locale={toneLocale}
            />
          </ToneCollapse>

          <div
            className={toneCn(
              "tone-tabular flex items-center gap-1.5 text-[length:var(--tone-text-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
              passwordMet ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
            )}
          >
            <Check
              className={toneCn(
                "h-3.5 w-3.5 shrink-0 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                passwordMet ? "text-[var(--tone-success)]" : "text-[var(--tone-ink-faint)]",
              )}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{passwordMet ? labels.passwordRuleMet : labels.passwordRuleProgress}</span>
          </div>
        </div>

        {setupTokenRequired && (
          <ToneField
            htmlFor="setup-token"
            label={labels.tokenLabel}
            required
            invalid={error === errorKeys.tokenRequired}
          >
            <ToneInput
              id="setup-token"
              type="password"
              togglePassword
              value={setupToken}
              onChange={(e) => onSetupTokenChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  onNext();
                }
              }}
              placeholder={labels.tokenPlaceholder}
              className="font-mono"
            />
          </ToneField>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 pt-1">
        <ToneButton variant="secondary" size="md" className="tone-pressable" onClick={onBack}>
          <ArrowLeft className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {labels.back}
        </ToneButton>

        <ToneButton variant="primary" size="md" className="tone-pressable" onClick={onNext}>
          {labels.next}
          <ArrowRight className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </div>
    </div>
  );
}
