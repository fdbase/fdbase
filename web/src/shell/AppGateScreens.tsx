import { RefreshCw } from "lucide-react";
import { type ReactNode, Suspense, lazy, useEffect, useState } from "react";

import { shellApi } from "@/api/shell";
import { FdbaseMark } from "@/components/FdbaseMark";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSpinner } from "@/components/ui/spinner";
import { type AppLocale, normalizeAppLocale } from "@/lib/brand";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import {
  type AppGate,
  type SetupDefaults,
  parsePublicFormTokenFromLocation,
} from "@/shell/app-shell-utils";
import type { AuthMeResponse } from "@/types";

const PublicFormPage = lazy(() =>
  import("@/components/PublicFormPage").then((m) => ({ default: m.PublicFormPage })),
);
const SetupView = lazy(() =>
  import("@/components/SetupView").then((m) => ({ default: m.SetupView })),
);
const LoginView = lazy(() =>
  import("@/components/LoginView").then((m) => ({ default: m.LoginView })),
);
const ForcePasswordChangeView = lazy(() =>
  import("@/components/ForcePasswordChangeView").then((m) => ({
    default: m.ForcePasswordChangeView,
  })),
);
const LazyToneStatusView = lazy(() =>
  import("@/components/ui/status-view").then((m) => ({ default: m.ToneStatusView })),
);

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export function PublicFormRouteGate({ children }: { children: ReactNode }) {
  const [publicFormToken, setPublicFormToken] = useState<string | null>(() =>
    parsePublicFormTokenFromLocation(),
  );
  useEffect(() => {
    const syncToken = () => setPublicFormToken(parsePublicFormTokenFromLocation());
    window.addEventListener("popstate", syncToken);
    window.addEventListener("hashchange", syncToken);
    return () => {
      window.removeEventListener("popstate", syncToken);
      window.removeEventListener("hashchange", syncToken);
    };
  }, []);

  if (publicFormToken) {
    return (
      <Suspense fallback={<AppLoadingSpinner label="" />}>
        <PublicFormPage token={publicFormToken} />
      </Suspense>
    );
  }
  return <>{children}</>;
}

export function AppLoadingSpinner({ label }: { label: string }) {
  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-[var(--tone-bg)] text-[var(--tone-ink)]"
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
        <FdbaseMark size={22} animated state="thinking" />
      </div>
      <ToneSpinner size="sm" label={label} />
    </div>
  );
}

export interface AppGateScreensProps {
  gate: AppGate;
  bootstrapError: string | null;
  inDesktop: boolean;
  toneLocale: "en" | "zh";
  t: TranslateFn;
  setupDefaults: SetupDefaults;
  revokedNotice: boolean;
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  hasExplicitLocale: boolean;
  setLocale: (locale: AppLocale, explicit?: boolean) => void;
  openDesktopServerLauncher: () => void;
  onRetryBootstrap: () => void;
  onSetupAlreadyInitialized: () => void;
  onSetupCompleted: (payload: {
    demoMode: boolean;
    auth?: AuthMeResponse | null;
    fallbackToLogin?: boolean;
  }) => void;
  onDismissRevokedNotice: () => void;
  onLoginSuccess: (me: AuthMeResponse) => void;
  onPasswordChanged: (nextAuth: AuthMeResponse) => void;
  onSignOut: () => void;
}

export function renderAppGateScreen(props: AppGateScreensProps) {
  const {
    gate,
    bootstrapError,
    inDesktop,
    toneLocale,
    t,
    setupDefaults,
    revokedNotice,
    auth,
    authDisabled,
    hasExplicitLocale,
    setLocale,
    openDesktopServerLauncher,
    onRetryBootstrap,
    onSetupAlreadyInitialized,
    onSetupCompleted,
    onDismissRevokedNotice,
    onLoginSuccess,
    onPasswordChanged,
    onSignOut,
  } = props;

  const loadingSpinner = <AppLoadingSpinner label={t("common.loading")} />;

  if (gate === "loading") {
    if (bootstrapError) {
      return (
        <div
          data-tone-density="default"
          className="flex min-h-dvh flex-col items-center justify-center bg-[var(--tone-bg)] px-4 text-[var(--tone-ink)]"
        >
          <div className="w-full max-w-md">
            <Suspense fallback={loadingSpinner}>
              <LazyToneStatusView
                status="offline"
                locale={toneLocale}
                title={t("nav.bootstrapFailedTitle")}
                description={bootstrapError || t("nav.bootstrapFailedDesc")}
                primaryAction={{
                  label: t("nav.retryConnect"),
                  onClick: onRetryBootstrap,
                  icon: (
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                }}
                secondaryAction={
                  inDesktop
                    ? {
                        label: t("desktop.switchServer"),
                        onClick: openDesktopServerLauncher,
                      }
                    : undefined
                }
              />
            </Suspense>
          </div>
        </div>
      );
    }
    return loadingSpinner;
  }

  if (gate === "setup") {
    return (
      <Suspense fallback={loadingSpinner}>
        <SetupView
          initialLocale={setupDefaults.locale}
          initialCurrency={setupDefaults.currency}
          initialMode={setupDefaults.mode}
          setupTokenRequired={setupDefaults.setupTokenRequired}
          onAlreadyInitialized={() => {
            if (window.location.pathname === "/setup") window.history.replaceState(null, "", "/");
            onSetupAlreadyInitialized();
          }}
          onCompleted={({ demoMode: isDemo, response }) => {
            if (window.location.pathname === "/setup") window.history.replaceState(null, "", "/");
            if (response.user && response.org) {
              onSetupCompleted({
                demoMode: isDemo,
                auth: { user: response.user, org: response.org },
              });
            } else {
              shellApi
                .getMe()
                .then((me) => onSetupCompleted({ demoMode: isDemo, auth: me }))
                .catch(() => onSetupCompleted({ demoMode: isDemo, fallbackToLogin: true }));
            }
          }}
        />
      </Suspense>
    );
  }

  if (gate === "login") {
    return (
      <Suspense fallback={loadingSpinner}>
        <LoginView
          revokedNotice={revokedNotice}
          onDismissRevokedNotice={onDismissRevokedNotice}
          onSuccess={(me) => {
            const userLocale = normalizeAppLocale(me.user.locale || me.org.default_locale);
            if (userLocale && !hasExplicitLocale) setLocale(userLocale, false);
            onLoginSuccess(me);
          }}
        />
      </Suspense>
    );
  }

  if (!authDisabled && auth?.user.must_change_password) {
    return (
      <Suspense fallback={loadingSpinner}>
        <ForcePasswordChangeView
          auth={auth}
          onCompleted={onPasswordChanged}
          onSignOut={onSignOut}
        />
      </Suspense>
    );
  }

  return null;
}
