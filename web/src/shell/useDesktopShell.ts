import { useCallback, useEffect, useState } from "react";

import {
  type DesktopAppInfo,
  type DesktopServerSummary,
  getDesktopBridge,
  isFDBaseDesktop,
  needsMacTrafficLightInset,
} from "@/lib/desktop-bridge";

export function useDesktopShell() {
  const inDesktop = isFDBaseDesktop();
  const [desktopAppInfo, setDesktopAppInfo] = useState<DesktopAppInfo | null>(null);
  const [desktopServer, setDesktopServer] = useState<DesktopServerSummary | null>(null);
  const [chromeOverride, setChromeOverride] = useState<{
    hasTopChrome?: boolean;
    showTopChrome?: boolean;
    isFullScreen?: boolean;
  } | null>(null);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    if (typeof bridge.getAppInfo === "function") {
      bridge
        .getAppInfo()
        .then((info) => {
          if (active && info) setDesktopAppInfo(info);
        })
        .catch(() => {});
    }
    if (typeof bridge.getActiveServer === "function") {
      bridge
        .getActiveServer()
        .then((srv) => {
          if (active) setDesktopServer(srv);
        })
        .catch(() => {});
    }
    const unsubChrome =
      typeof bridge.onTopChromeChange === "function"
        ? bridge.onTopChromeChange((state) => {
            if (active && state) setChromeOverride(state);
          })
        : undefined;
    return () => {
      active = false;
      unsubChrome?.();
    };
  }, []);

  const openServerLauncher = useCallback(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const fn = bridge.showServerSwitcher ?? bridge.openServerLauncher;
    if (typeof fn === "function") {
      void fn();
    }
  }, []);

  const openDesktopPreferences = useCallback(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    if (typeof bridge.openDesktopPreferences === "function") {
      void bridge.openDesktopPreferences();
    } else if (typeof bridge.openServerLauncher === "function") {
      void bridge.openServerLauncher();
    }
  }, []);

  const hasTopChrome = chromeOverride
    ? (chromeOverride.hasTopChrome ?? chromeOverride.showTopChrome ?? desktopAppInfo?.hasTopChrome)
    : desktopAppInfo?.hasTopChrome;
  const isFullScreen = chromeOverride
    ? (chromeOverride.isFullScreen ?? desktopAppInfo?.isFullScreen)
    : desktopAppInfo?.isFullScreen;

  return {
    inDesktop,
    hasTopChrome: Boolean(hasTopChrome),
    isFullScreen: Boolean(isFullScreen),
    macDesktop: needsMacTrafficLightInset(desktopAppInfo?.platform, hasTopChrome, isFullScreen),
    desktopAppInfo,
    desktopServer,
    openServerLauncher,
    openDesktopPreferences,
  };
}
