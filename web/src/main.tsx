import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ToneMotionRoot } from "@/components/ui/motion-root";
import { ToneToaster } from "@/components/ui/toaster";
import { ToneTooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider, useI18n } from "@/lib/i18n";
import { ToneLocaleProvider } from "@/lib/tone-portal";

import { App } from "./App";
import "./index.css";

function LocalizedToneRoot() {
  const { toneLocale } = useI18n();
  return (
    <ToneLocaleProvider locale={toneLocale}>
      <ToneTooltipProvider>
        <ToneToaster position="bottom-right" locale={toneLocale}>
          <App />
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
