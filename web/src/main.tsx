import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installTablePluginSlotsGlobal } from "@/components/tables/table-plugin-slots";
import { ToneMotionRoot } from "@/components/ui/motion-root";
import { ToneToaster } from "@/components/ui/toaster";
import { ToneTooltipProvider } from "@/components/ui/tooltip";
import { installGlobalCrashCapture } from "@/lib/crash-capture";
import { I18nProvider, useI18n } from "@/lib/i18n";
import { ToneLocaleProvider } from "@/lib/tone-portal";
import { installHostSDKFacadeGlobal } from "@/shell/plugin-host-facade";

import { App } from "./App";
import "./index.css";

installGlobalCrashCapture();
installHostSDKFacadeGlobal();
installTablePluginSlotsGlobal();

function LocalizedToneRoot() {
  const { toneLocale, t } = useI18n();
  return (
    <ToneLocaleProvider locale={toneLocale}>
      <ToneTooltipProvider>
        <ToneToaster position="bottom-right" locale={toneLocale}>
          <ErrorBoundary
            locale={toneLocale}
            title={t("errorBoundary.title")}
            retryLabel={t("errorBoundary.retry")}
            homeLabel={t("errorBoundary.goHome")}
            onGoHome={() => {
              if (typeof window !== "undefined") {
                window.location.hash = "";
                window.location.reload();
              }
            }}
          >
            <App />
          </ErrorBoundary>
        </ToneToaster>
      </ToneTooltipProvider>
    </ToneLocaleProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToneMotionRoot>
      <I18nProvider>
        <LocalizedToneRoot />
      </I18nProvider>
    </ToneMotionRoot>
  </StrictMode>,
);
