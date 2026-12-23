import { useCallback, useEffect, useState } from "react";

import {
  type DesktopDiscoveredCliAgent,
  getDesktopBridge,
  isFDBaseDesktop,
  needsMacTrafficLightInset,
} from "@/lib/desktop-bridge";

export function useSetupDesktopContext(step: 1 | 2 | 3) {
  const inDesktop = isFDBaseDesktop();
  const [desktopPlatform, setDesktopPlatform] = useState<string | undefined>(undefined);
  const [desktopTopChrome, setDesktopTopChrome] = useState<{
    hasTopChrome?: boolean;
    isFullScreen?: boolean;
  }>({});
  const [desktopServerLabel, setDesktopServerLabel] = useState("");
  const [desktopReadyHarnesses, setDesktopReadyHarnesses] = useState<DesktopDiscoveredCliAgent[]>(
    [],
  );
  const [desktopSelectedFolder, setDesktopSelectedFolder] = useState<string>("");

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
      const rawUrl = info?.serverOrigin || srv?.url || "";
      let host = "";
      try {
        host = rawUrl ? new URL(rawUrl).host : "";
      } catch {
        host = rawUrl;
      }
      setDesktopServerLabel(info?.serverAlias || srv?.alias || host || srv?.name || "");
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
    if (step !== 3) return;
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.discoverLocalIntelligence !== "function") return;
    let active = true;
    bridge
      .discoverLocalIntelligence()
      .then((res) => {
        if (!active || !res) return;
        const all = res.installed_agents?.length ? res.installed_agents : res.cli_agents;
        setDesktopReadyHarnesses(all.filter((a) => a.available && a.auth_ready));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [step]);

  const handleSwitchServer = useCallback(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const fn = bridge.showServerSwitcher ?? bridge.openServerLauncher;
    if (typeof fn === "function") void fn();
  }, []);

  const handlePickDesktopFolder = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.selectAllowedRoot !== "function") return;
    try {
      const res = await bridge.selectAllowedRoot();
      if (res?.selectedPath) {
        setDesktopSelectedFolder(res.selectedPath);
        try {
          window.localStorage.setItem("fdbase.desktop.initialWorkDir", res.selectedPath);
        } catch {
          // ignore storage errors
        }
      }
    } catch {
      // Ignore cancel.
    }
  }, []);

  return {
    inDesktop,
    macDesktop: needsMacTrafficLightInset(
      desktopPlatform,
      desktopTopChrome.hasTopChrome,
      desktopTopChrome.isFullScreen,
    ),
    desktopServerLabel,
    desktopReadyHarnesses,
    desktopSelectedFolder,
    handleSwitchServer,
    handlePickDesktopFolder,
  };
}
