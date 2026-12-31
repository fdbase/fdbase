(() => {
  const shellApi = window.fdbaseShell;
  type ChromeState = Awaited<ReturnType<FDBaseShellBridge["getChromeState"]>>;
  type ChromeAction = Parameters<FDBaseShellBridge["sendChromeAction"]>[0]["action"];

  const loadingBar = document.getElementById("chrome-loading-bar");
  const backBtn = document.getElementById("chrome-back-btn") as HTMLButtonElement | null;
  const fwdBtn = document.getElementById("chrome-fwd-btn") as HTMLButtonElement | null;
  const reloadBtn = document.getElementById("chrome-reload-btn") as HTMLButtonElement | null;
  const serverBtn = document.getElementById("chrome-server-btn") as HTMLButtonElement | null;
  const envDot = document.getElementById("chrome-env-dot");
  const serverTitleEl = document.getElementById("chrome-server-title");
  const lockIcon = document.getElementById("chrome-lock-icon");
  const recordingBtn = document.getElementById("chrome-recording-btn") as HTMLButtonElement | null;
  const recordingLabel = document.getElementById("chrome-recording-label");
  const audioWarnBtn = document.getElementById("chrome-audio-warn-btn") as HTMLButtonElement | null;
  const audioWarnLabel = document.getElementById("chrome-audio-warn-label");
  const sidecarBtn = document.getElementById("chrome-sidecar-btn") as HTMLButtonElement | null;
  const sidecarLabel = document.getElementById("chrome-sidecar-label");
  const computeBtn = document.getElementById("chrome-compute-btn") as HTMLButtonElement | null;
  const computeDot = document.getElementById("chrome-compute-dot");
  const computeLabel = document.getElementById("chrome-compute-label");
  const prefsBtn = document.getElementById("chrome-prefs-btn") as HTMLButtonElement | null;
  const findBar = document.getElementById("chrome-find-bar");
  const findInput = document.getElementById("chrome-find-input") as HTMLInputElement | null;
  const findCount = document.getElementById("chrome-find-count");
  const findPrevBtn = document.getElementById("chrome-find-prev") as HTMLButtonElement | null;
  const findNextBtn = document.getElementById("chrome-find-next") as HTMLButtonElement | null;
  const findCloseBtn = document.getElementById("chrome-find-close") as HTMLButtonElement | null;

  let imeComposing = false;
  let currentIsZh = false;
  let recordingStartedAtMs: number | null | undefined = null;
  let recordingTimer: ReturnType<typeof setInterval> | null = null;

  function isImeActive(e?: KeyboardEvent | null): boolean {
    return Boolean(imeComposing || (e && (e.isComposing || e.keyCode === 229)));
  }

  function applyTheme(themeSource?: string, shouldUseDark?: boolean): void {
    if (themeSource === "light" || themeSource === "dark") {
      document.documentElement.setAttribute("data-theme", themeSource);
      document.documentElement.classList.toggle("dark", themeSource === "dark");
    } else if (typeof shouldUseDark === "boolean") {
      document.documentElement.setAttribute("data-theme", shouldUseDark ? "dark" : "light");
      document.documentElement.classList.toggle("dark", shouldUseDark);
    } else {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.classList.remove("dark");
    }
  }

  function resolveServerTitle(rawTitle: string | null | undefined, isZh: boolean): string {
    const trimmed = String(rawTitle || "").trim();
    if (!trimmed) return "FDBase";
    if (/^(local fdbase|127\.0\.0\.1|localhost)/i.test(trimmed)) return isZh ? "本机工作台" : "Local Workspace";
    return trimmed;
  }

  function formatElapsed(startedAtMs: number | null | undefined): string {
    if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return "00:00";
    const totalSec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
    const secs = String(totalSec % 60).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${mins}:${secs}` : `${mins}:${secs}`;
  }

  function stopRecordingTick(): void {
    if (recordingTimer !== null) {
      clearInterval(recordingTimer);
      recordingTimer = null;
    }
  }

  function updateRecordingPillText(): void {
    if (!recordingBtn || !recordingLabel) return;
    const elapsed = formatElapsed(recordingStartedAtMs);
    const tip = currentIsZh ? "正在录音，点击停止本机录音" : "Recording active — click to stop recording";
    recordingLabel.textContent = currentIsZh ? `录音中 ${elapsed} · 停止` : `REC ${elapsed} · Stop`;
    recordingBtn.setAttribute("aria-label", tip);
    recordingBtn.title = tip;
  }

  function syncFindLocale(isZh: boolean): void {
    const ph = isZh ? "在页面中查找…" : "Find in page…";
    const prevTip = isZh ? "上一个匹配项 (Shift+Enter)" : "Previous match (Shift+Enter)";
    const nextTip = isZh ? "下一个匹配项 (Enter)" : "Next match (Enter)";
    const closeTip = isZh ? "关闭查找 (Esc)" : "Close find (Esc)";
    if (findBar) findBar.setAttribute("aria-label", isZh ? "页面内查找" : "Find in page");
    if (findInput) {
      findInput.placeholder = ph;
      findInput.setAttribute("aria-label", ph);
    }
    if (findPrevBtn) { findPrevBtn.setAttribute("aria-label", prevTip); findPrevBtn.title = prevTip; }
    if (findNextBtn) { findNextBtn.setAttribute("aria-label", nextTip); findNextBtn.title = nextTip; }
    if (findCloseBtn) { findCloseBtn.setAttribute("aria-label", closeTip); findCloseBtn.title = closeTip; }
  }

  function resetFindCount(): void {
    if (!findCount) return;
    findCount.textContent = "";
    findCount.classList.remove("is-empty");
  }

  function triggerFind(forward: boolean, findNext: boolean): void {
    if (!findInput) return;
    const q = findInput.value;
    if (!q) {
      resetFindCount();
      void shellApi?.stopFindInPage?.().catch(() => {});
      return;
    }
    void shellApi?.findInPage?.(q, { forward, findNext }).catch(() => {});
  }

  function openFindBar(): void {
    if (!findBar || !findInput) return;
    findBar.classList.remove("hidden");
    findInput.focus();
    if (typeof findInput.select === "function") findInput.select();
    if (findInput.value) triggerFind(true, false);
  }

  function closeFindBar(): void {
    if (!findBar) return;
    findBar.classList.add("hidden");
    resetFindCount();
    void shellApi?.stopFindInPage?.().catch(() => {});
  }

  function renderFindResult(res: FindInPageResult | null | undefined): void {
    if (!findCount || !res) return;
    if (!findInput || !findInput.value) {
      resetFindCount();
      return;
    }
    const matches = Number(res.matches) || 0;
    const ordinal = matches > 0 ? Number(res.activeMatchOrdinal) || 0 : 0;
    findCount.textContent = `${ordinal} / ${matches}`;
    findCount.classList.toggle("is-empty", matches === 0);
  }

  function renderState(state: ChromeState | null | undefined): void {
    if (!state) return;
    const isZh = typeof state.locale === "string" && state.locale.toLowerCase().startsWith("zh");
    currentIsZh = isZh;
    const isMac = !state.platform || state.platform === "darwin";
    document.body.classList.toggle("platform-nonmac", !isMac);
    document.body.classList.toggle("is-fullscreen", Boolean(state.isFullScreen));
    document.documentElement.lang = isZh ? "zh-CN" : "en";
    applyTheme(state.themeSource, state.shouldUseDarkColors);
    if (loadingBar) loadingBar.classList.toggle("hidden", !state.isLoading);

    const mod = isMac ? "⌘" : "Ctrl+";
    const backLabel = isZh ? "后退" : "Back";
    const fwdLabel = isZh ? "前进" : "Forward";
    const reloadLabel = isZh ? "刷新工作台" : "Reload workspace";
    const prefsLabel = isZh ? "偏好设置" : "Preferences";
    const switchLabel = isZh ? "切换工作台" : "Switch workspace";
    const computeAria = isZh ? "管理本机协作设置" : "Manage local collaboration settings";

    if (backBtn) {
      backBtn.disabled = !state.canGoBack;
      backBtn.setAttribute("aria-label", backLabel);
      backBtn.title = `${backLabel} (${mod}[)`;
    }
    if (fwdBtn) {
      fwdBtn.disabled = !state.canGoForward;
      fwdBtn.setAttribute("aria-label", fwdLabel);
      fwdBtn.title = `${fwdLabel} (${mod}])`;
    }
    if (reloadBtn) {
      reloadBtn.setAttribute("aria-label", reloadLabel);
      reloadBtn.title = `${reloadLabel} (${mod}R)`;
    }
    if (prefsBtn) {
      prefsBtn.setAttribute("aria-label", prefsLabel);
      prefsBtn.title = `${prefsLabel} (${mod},)`;
    }
    if (serverTitleEl) serverTitleEl.textContent = resolveServerTitle(state.serverTitle, isZh);
    if (serverBtn) {
      serverBtn.setAttribute("aria-label", switchLabel);
      serverBtn.title = `${switchLabel} (${mod}⇧S)`;
    }
    if (envDot) envDot.className = state.envColor ? `dot ${state.envColor}` : "dot hidden";
    if (lockIcon) lockIcon.classList.toggle("hidden", !state.hasPinnedCert);
    syncFindLocale(isZh);

    if (recordingBtn && recordingLabel) {
      if (state.isRecordingActive) {
        recordingStartedAtMs = typeof state.recordingStartedAtMs === "number" && state.recordingStartedAtMs > 0
          ? state.recordingStartedAtMs
          : recordingStartedAtMs || Date.now();
        recordingBtn.classList.remove("hidden");
        updateRecordingPillText();
        if (recordingTimer === null) {
          recordingTimer = setInterval(updateRecordingPillText, 1000);
          (recordingTimer as unknown as { unref?: () => void }).unref?.();
        }
      } else {
        recordingStartedAtMs = null;
        stopRecordingTick();
        recordingBtn.classList.add("hidden");
      }
    }

    if (audioWarnBtn && audioWarnLabel) {
      const warn = state.audioWarning;
      if (warn === "tcc" || warn === "tap_fallback" || warn === "linux_mono") {
        const label = warn === "tcc"
          ? (isZh ? "录音权限受限 · 系统设置" : "Audio permission · Settings")
          : warn === "tap_fallback"
            ? (isZh ? "仅麦克风录音 · 系统设置" : "Mic-only fallback · Settings")
            : (isZh ? "单声道采集 · 音频设置" : "Mono capture · Settings");
        const tip = warn === "tcc"
          ? (isZh ? "系统音频权限未开启，点击打开系统设置" : "System audio permission required — click to open System Settings")
          : warn === "tap_fallback"
            ? (isZh ? "系统内录不可用，已降级为麦克风录音，点击打开系统设置" : "System audio tap unavailable — click to open System Settings")
            : (isZh ? "当前环境仅支持单声道麦克风采集，点击打开音频设置" : "System loopback unavailable — click to open audio settings");
        audioWarnLabel.textContent = label;
        audioWarnBtn.setAttribute("aria-label", tip);
        audioWarnBtn.title = tip;
        audioWarnBtn.classList.remove("hidden");
      } else {
        audioWarnBtn.classList.add("hidden");
      }
    }

    if (sidecarBtn && sidecarLabel) {
      if (state.sidecarStatus === "crashed_exhausted") {
        const tip = isZh ? "本机协作引擎异常停止，点击立即重启" : "Local engine stopped unexpectedly — click to restart";
        sidecarLabel.textContent = isZh ? "本机引擎已停止 · 重启" : "Local engine stopped · Restart";
        sidecarBtn.setAttribute("aria-label", tip);
        sidecarBtn.title = tip;
        sidecarBtn.classList.remove("hidden");
      } else {
        sidecarBtn.classList.add("hidden");
      }
    }

    if (computeBtn && computeDot && computeLabel) {
      computeBtn.setAttribute("aria-label", computeAria);
      if (state.computeEnabled && state.wsState === "connected" && state.activeSlots > 0) {
        computeBtn.classList.remove("hidden");
        computeDot.className = "dot ok";
        computeLabel.textContent = isZh ? "本机协作中" : "Running locally";
        computeBtn.title = computeAria;
      } else if (state.computeEnabled && (state.wsState === "connecting" || state.wsState === "backoff")) {
        computeBtn.classList.remove("hidden");
        computeDot.className = "dot warn";
        computeLabel.textContent = isZh ? "本机协作重连中" : "Reconnecting";
        computeBtn.title = computeAria;
      } else {
        computeBtn.classList.add("hidden");
      }
    }
  }

  function sendAction(action: ChromeAction): void {
    if (shellApi && typeof shellApi.sendChromeAction === "function") {
      void shellApi.sendChromeAction({ action }).catch(() => {});
    }
  }

  backBtn?.addEventListener("click", () => sendAction("back"));
  fwdBtn?.addEventListener("click", () => sendAction("forward"));
  reloadBtn?.addEventListener("click", (e) => {
    reloadBtn.classList.remove("is-reloading");
    void reloadBtn.offsetWidth;
    reloadBtn.classList.add("is-reloading");
    window.setTimeout(() => reloadBtn.classList.remove("is-reloading"), 250);
    sendAction(e.shiftKey ? "force-reload" : "reload");
  });
  serverBtn?.addEventListener("click", () => sendAction("open-launcher"));
  recordingBtn?.addEventListener("click", () => {
    if (!shellApi || typeof shellApi.stopNativeRecording !== "function" || recordingBtn.disabled) return;
    recordingBtn.disabled = true;
    void shellApi.stopNativeRecording().catch(() => {}).finally(() => { recordingBtn.disabled = false; });
  });
  audioWarnBtn?.addEventListener("click", () => {
    if (shellApi && typeof shellApi.openSystemAudioSettings === "function") void shellApi.openSystemAudioSettings().catch(() => {});
  });
  sidecarBtn?.addEventListener("click", () => {
    if (!shellApi || typeof shellApi.restartEdgeSidecar !== "function" || sidecarBtn.disabled) return;
    sidecarBtn.disabled = true;
    void shellApi.restartEdgeSidecar().catch(() => {}).finally(() => { sidecarBtn.disabled = false; });
  });
  computeBtn?.addEventListener("click", () => sendAction("open-prefs"));
  prefsBtn?.addEventListener("click", () => sendAction("open-prefs"));

  findInput?.addEventListener("compositionstart", () => { imeComposing = true; });
  findInput?.addEventListener("compositionend", () => {
    imeComposing = false;
    triggerFind(true, false);
  });
  findInput?.addEventListener("input", () => {
    if (imeComposing) return;
    triggerFind(true, false);
  });
  findInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && isImeActive(e)) { e.preventDefault(); return; }
    if (isImeActive(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      triggerFind(!e.shiftKey, true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFindBar();
    }
  });
  findPrevBtn?.addEventListener("click", () => triggerFind(false, true));
  findNextBtn?.addEventListener("click", () => triggerFind(true, true));
  findCloseBtn?.addEventListener("click", () => closeFindBar());

  document.addEventListener("compositionstart", () => { imeComposing = true; });
  document.addEventListener("compositionend", () => { imeComposing = false; });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && isImeActive(e)) { e.preventDefault(); return; }
    if (isImeActive(e)) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openFindBar();
      return;
    }
    if (e.key === "Escape") {
      if (findBar && !findBar.classList.contains("hidden")) {
        e.preventDefault();
        closeFindBar();
        return;
      }
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    }
  });
  if (typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", stopRecordingTick);
  }

  if (shellApi) {
    if (typeof shellApi.onChromeState === "function") {
      shellApi.onChromeState((state) => renderState(state));
    }
    if (typeof shellApi.getChromeState === "function") {
      void shellApi.getChromeState().then(renderState).catch(() => {});
    }
    shellApi.onOpenFind?.(() => openFindBar());
    shellApi.onFindResult?.((res) => renderFindResult(res));
  }
})();
