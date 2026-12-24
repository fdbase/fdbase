import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { DevStudioL2Pane } from "@/components/dev-studio/DevStudioL2Pane";
import { DevStudioL3Pane } from "@/components/dev-studio/DevStudioL3Pane";
import {
  buildL2StarterSource,
  buildSandboxPreviewUrl,
  detectBuiltL2Release,
  type EditorFileTab,
  L2_FILE_TAB_OPTIONS,
  l2DraftStorageKey,
  type L2SourceFiles,
  type L2StarterKind,
  mergeDeployLogs,
  nextPatchSemver,
  parseDeployLogEventPayload,
  resolveInitialAppVersion,
  resolveInitialL2SourceFromData,
  type RichDevAppItem,
  type RichDevAppRelease,
  type WorkbenchMode,
} from "@/components/dev-studio/devstudio-l2l3-helpers";
import { ToneBadge } from "@/components/ui/badge";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneSheet } from "@/components/ui/sheet";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiWorkflowsStudio, type ProbeL3HealthResult } from "@/lib/api-workflows-studio";
import { requestResponse } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { DeployLogEntry, DevAppItem, L2BuildResult, L3DeployResult } from "@/types";

export type { WorkbenchMode };

export interface DevStudioL2L3DrawerProps {
  app: DevAppItem | null;
  initialMode: WorkbenchMode;
  externalSyncTick?: number;
  onClose: () => void;
  onAppMutated: (appId: string, patch: Partial<DevAppItem>) => void;
}

function readLocalL2Draft(appId: string): L2SourceFiles | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(l2DraftStorageKey(appId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<L2SourceFiles>;
    if (typeof parsed.entryHtml === "string") {
      return {
        entryHtml: parsed.entryHtml,
        scriptJs: typeof parsed.scriptJs === "string" ? parsed.scriptJs : "",
        stylesCss: typeof parsed.stylesCss === "string" ? parsed.stylesCss : "",
      };
    }
  } catch {
    // Ignore storage read failures
  }
  return null;
}

function writeLocalL2Draft(appId: string, source: L2SourceFiles): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(l2DraftStorageKey(appId), JSON.stringify(source));
  } catch {
    // Ignore storage quota errors
  }
}

export function DevStudioL2L3Drawer({
  app,
  initialMode,
  externalSyncTick = 0,
  onClose,
  onAppMutated,
}: DevStudioL2L3DrawerProps) {
  const { toneLocale, t } = useI18n();

  return (
    <ToneSheet
      open={app !== null}
      onClose={onClose}
      side="right"
      locale={toneLocale}
      title={app ? t("devStudio.workbench.title", { name: app.name }) : ""}
      className="w-full max-w-full sm:max-w-3xl"
    >
      {app && (
        <DevStudioL2L3WorkbenchBody
          key={`${app.id}:${initialMode}:${externalSyncTick}`}
          app={app}
          initialMode={initialMode}
          onAppMutated={onAppMutated}
        />
      )}
    </ToneSheet>
  );
}

function DevStudioL2L3WorkbenchBody({
  app,
  initialMode,
  onAppMutated,
}: {
  app: DevAppItem;
  initialMode: WorkbenchMode;
  onAppMutated: (appId: string, patch: Partial<DevAppItem>) => void;
}) {
  const { toneLocale, t } = useI18n();
  const appId = app.id;
  const appSlug = app.slug;
  const builtInfo = useMemo(() => detectBuiltL2Release(app), [app]);
  const { hasAnyRelease, appVersion, initialNextVer } = useMemo(
    () => resolveInitialAppVersion(app),
    [app],
  );

  const initialSourceBundle = useMemo(
    () =>
      resolveInitialL2SourceFromData({
        app,
        activeRelease: builtInfo.activeRelease,
        localDraft: readLocalL2Draft(app.id),
        locale: toneLocale,
      }),
    // Initialize once per mounted workbench body (keyed by app.id + initialMode)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [mode, setMode] = useState<WorkbenchMode>(initialMode);
  const [activeFile, setActiveFile] = useState<EditorFileTab>("html");
  const [codeWrap, setCodeWrap] = useState(true);
  const [expandedPreview, setExpandedPreview] = useState(false);

  // L2 builder state
  const [l2Version, setL2Version] = useState(initialNextVer);
  const [l2Notes, setL2Notes] = useState("");
  const [entryHtml, setEntryHtml] = useState(initialSourceBundle.source.entryHtml);
  const [scriptJs, setScriptJs] = useState(initialSourceBundle.source.scriptJs);
  const [stylesCss, setStylesCss] = useState(initialSourceBundle.source.stylesCss);
  const [buildingL2, setBuildingL2] = useState(false);
  const [l2Error, setL2Error] = useState<string | null>(null);
  const [l2Result, setL2Result] = useState<L2BuildResult | null>(null);
  const [previewTick, setPreviewTick] = useState(0);
  const userEditedSourceRef = useRef(false);

  // For older built L2 apps that lack artifact_payload.source, hydrate real deployed files once
  useEffect(() => {
    if (!builtInfo.built || initialSourceBundle.hydratedFromPersisted || !appSlug) return;
    let active = true;
    const controller = new AbortController();
    const base = api.getAppSandboxUrl(appSlug);
    const fetchText = async (path: string): Promise<string | null> => {
      try {
        const res = await requestResponse(`${base}${path}`, undefined, {
          signal: controller.signal,
        });
        return await res.text();
      } catch {
        return null;
      }
    };
    void Promise.all([fetchText("index.html"), fetchText("app.js"), fetchText("styles.css")]).then(
      ([html, js, css]) => {
        if (!active || userEditedSourceRef.current) return;
        if (html !== null) setEntryHtml(html);
        if (js !== null) setScriptJs(js);
        if (css !== null) setStylesCss(css);
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [appSlug, builtInfo.built, initialSourceBundle.hydratedFromPersisted]);

  // L3 blue/green state
  const [l3Version, setL3Version] = useState(initialNextVer);
  const [l3Image, setL3Image] = useState(
    app.upstream_url ? "" : `ghcr.io/fdbase/${app.slug}:${initialNextVer}`,
  );
  const [l3HealthPath, setL3HealthPath] = useState("/healthz");
  const [deployingL3, setDeployingL3] = useState(false);
  const [l3Error, setL3Error] = useState<string | null>(null);
  const [l3Result, setL3Result] = useState<L3DeployResult | null>(null);
  const [probingL3, setProbingL3] = useState(false);
  const [l3ProbeResult, setL3ProbeResult] = useState<ProbeL3HealthResult | null>(null);

  async function handleProbeL3() {
    setProbingL3(true);
    setL3Error(null);
    try {
      const res = await apiWorkflowsStudio.probeL3Health(appId);
      setL3ProbeResult(res);
      if (res.healthy) {
        toneToast.success(
          toneLocale === "zh"
            ? `探活正常：HTTP ${res.status_code} (${res.latency_ms}ms)`
            : `Healthy: HTTP ${res.status_code} (${res.latency_ms}ms)`,
        );
      } else {
        toneToast.error(res.error || `HTTP ${res.status_code}`);
      }
    } catch (err) {
      const msg = formatHumanError(err, t).message;
      setL3Error(msg);
      toneToast.error(msg);
    } finally {
      setProbingL3(false);
    }
  }

  function applyL2Starter(kind: L2StarterKind) {
    userEditedSourceRef.current = true;
    const starter = buildL2StarterSource(kind, app.name || app.slug);
    setEntryHtml(starter.entryHtml);
    setScriptJs(starter.scriptJs);
    setStylesCss(starter.stylesCss);
    writeLocalL2Draft(app.id, starter);
    toneToast.success(toneLocale === "zh" ? "已加载 L2 样板模板" : "Loaded L2 starter template");
  }

  // Logs state
  const [logs, setLogs] = useState<DeployLogEntry[]>([]);
  const [logError, setLogError] = useState<string | null>(null);
  const [logRefreshTick, setLogRefreshTick] = useState(0);
  const [logLoadedTick, setLogLoadedTick] = useState(-1);
  const loadingLogs = logLoadedTick !== logRefreshTick;
  const [streamEnabled, setStreamEnabled] = useState(true);
  const [streamConnected, setStreamConnected] = useState(false);
  const [streamDisconnected, setStreamDisconnected] = useState(false);
  const [streamReconnectTick, setStreamReconnectTick] = useState(0);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const triggerLogReload = useCallback(() => {
    setLogError(null);
    setLogRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const tick = logRefreshTick;
    api
      .getAppLogs(appId, { signal: controller.signal })
      .then((items) => {
        if (!active) return;
        setLogs((prev) => mergeDeployLogs(prev, items));
        setLogError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setLogError(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setLogLoadedTick(tick);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [appId, logRefreshTick, t]);

  const shouldStream = streamEnabled && typeof EventSource !== "undefined";

  useEffect(() => {
    if (!shouldStream) return;

    const MAX_SSE_RETRIES = 4;
    const url = api.getAppLogsStreamUrl(appId);
    let closed = false;
    let retryCount = 0;
    let retryTimer: number | null = null;
    let currentEs: EventSource | null = null;

    const handleLogPayload = (rawData: string) => {
      const entries = parseDeployLogEventPayload(rawData, appId);
      if (entries && entries.length > 0) {
        setLogs((prev) => mergeDeployLogs(prev, entries));
      }
    };

    const connect = () => {
      if (closed) return;
      const es = new EventSource(url, { withCredentials: true });
      currentEs = es;

      es.onopen = () => {
        retryCount = 0;
        if (!closed) {
          setStreamConnected(true);
          setStreamDisconnected(false);
        }
      };

      es.onmessage = (event) => {
        handleLogPayload(typeof event.data === "string" ? event.data : "");
      };
      es.addEventListener("log", (event) => {
        const msg = event as MessageEvent<string>;
        handleLogPayload(typeof msg.data === "string" ? msg.data : "");
      });
      es.onerror = () => {
        es.close();
        if (currentEs === es) currentEs = null;
        if (closed) return;
        setStreamConnected(false);
        retryCount += 1;
        if (retryCount > MAX_SSE_RETRIES) {
          setStreamDisconnected(true);
          return;
        }
        const delayMs = Math.min(1000 * 2 ** (retryCount - 1), 16000);
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          connect();
        }, delayMs);
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      setStreamConnected(false);
      setStreamDisconnected(false);
      currentEs?.close();
      currentEs = null;
    };
  }, [appId, shouldStream, streamReconnectTick]);

  useEffect(() => {
    if (logs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [logs.length]);

  const effectiveStreamConnected = shouldStream && streamConnected;

  const modeOptions = useMemo<ReadonlyArray<ToneTabItem<WorkbenchMode>>>(
    () => [
      { value: "l2", label: t("devStudio.workbench.tabL2") },
      { value: "l3", label: t("devStudio.workbench.tabL3") },
    ],
    [t],
  );

  async function handleBuildL2() {
    if (buildingL2) return;
    setBuildingL2(true);
    setL2Error(null);
    try {
      const res = await api.buildL2App(app.id, {
        version: l2Version.trim() || undefined,
        entry_html: entryHtml,
        script_js: scriptJs,
        styles_css: stylesCss,
        notes: l2Notes.trim() || undefined,
      });
      if (res.status === "failed" || res.error || !res.version) {
        setL2Error(res.error || t("devStudio.l2.buildNotPublished"));
        triggerLogReload();
        return;
      }
      setL2Result(res);
      setPreviewTick((tick) => tick + 1);
      setL2Version(nextPatchSemver(res.version));
      writeLocalL2Draft(app.id, { entryHtml, scriptJs, stylesCss });
      const existingReleases = Array.isArray((app as RichDevAppItem).releases)
        ? ((app as RichDevAppItem).releases ?? [])
        : [];
      const newReleaseEntry: RichDevAppRelease = {
        version: res.version,
        notes: l2Notes.trim() || undefined,
        published_at: res.built_at,
        artifact_payload: {
          kind: "l2_static_microapp",
          entry_url: res.entry_url,
          builder: res.builder,
          sha256: res.sha256,
          size_bytes: res.size_bytes,
          source: {
            entry_html: entryHtml,
            script_js: scriptJs,
            styles_css: stylesCss,
          },
        },
      };
      onAppMutated(app.id, {
        current_version: res.version,
        version: res.version,
        previous_version:
          hasAnyRelease && appVersion !== res.version ? appVersion : app.previous_version,
        releases: [...existingReleases.filter((r) => r.version !== res.version), newReleaseEntry],
        ...({ active_release_version: res.version } as Partial<DevAppItem>),
      });
      toneToast.success(
        t("devStudio.l2.builtToast", {
          version: res.version,
          builder: res.builder || "builtin",
        }),
      );
      triggerLogReload();
    } catch (err) {
      setL2Error(formatHumanError(err, t).message);
    } finally {
      setBuildingL2(false);
    }
  }

  async function handleDeployL3() {
    if (deployingL3) return;
    const targetVer = l3Version.trim();
    if (!targetVer) return;
    setDeployingL3(true);
    setL3Error(null);
    try {
      const res = await api.deployL3App(app.id, {
        version: targetVer,
        image: l3Image.trim() || undefined,
        healthcheck_path: l3HealthPath.trim() || "/healthz",
      });
      setL3Result(res);
      const nextActive = res.active_version || res.version;
      const isHealthySuccess = res.status === "active" && res.healthy === true && !res.error;
      if (isHealthySuccess) {
        setL3Version(nextPatchSemver(nextActive));
        onAppMutated(app.id, {
          current_version: nextActive,
          previous_version: res.previous_active_version ?? app.previous_version,
        });
        toneToast.success(
          t("devStudio.l3.deployedToast", {
            slot: (res.slot || "blue").toUpperCase(),
            version: nextActive,
          }),
        );
      } else {
        setL3Error(res.error || res.health_message || t("devStudio.l3.healthNotActive"));
      }
      triggerLogReload();
    } catch (err) {
      setL3Error(formatHumanError(err, t).message);
    } finally {
      setDeployingL3(false);
    }
  }

  const sandboxBaseUrl = l2Result?.entry_url || (appSlug ? api.getAppSandboxUrl(appSlug) : "");
  const sandboxPreviewUrl = buildSandboxPreviewUrl(sandboxBaseUrl, previewTick);
  const showPreviewFrame = Boolean(sandboxBaseUrl && (l2Result !== null || builtInfo.built));

  const activeFileValue =
    activeFile === "html" ? entryHtml : activeFile === "js" ? scriptJs : stylesCss;
  const setActiveFileValue = (val: string) => {
    userEditedSourceRef.current = true;
    const nextSource: L2SourceFiles = {
      entryHtml: activeFile === "html" ? val : entryHtml,
      scriptJs: activeFile === "js" ? val : scriptJs,
      stylesCss: activeFile === "css" ? val : stylesCss,
    };
    if (activeFile === "html") setEntryHtml(val);
    else if (activeFile === "js") setScriptJs(val);
    else setStylesCss(val);
    writeLocalL2Draft(app.id, nextSource);
  };

  const activeFileLabel =
    L2_FILE_TAB_OPTIONS.find((item) => item.value === activeFile)?.label ?? activeFile;
  const activeLangLabel =
    activeFile === "html" ? "HTML" : activeFile === "js" ? "JavaScript" : "CSS";
  const activeLineCount = activeFileValue ? activeFileValue.split("\n").length : 0;

  const breadcrumbItems = useMemo<ReadonlyArray<ToneBreadcrumbItem>>(
    () => [
      { label: app.slug },
      {
        label: mode === "l2" ? "L2" : "L3",
        onClick: () => setMode(mode === "l2" ? "l3" : "l2"),
      },
      { label: mode === "l2" ? activeFileLabel : appVersion },
    ],
    [activeFileLabel, app.slug, appVersion, mode],
  );

  function handleL2InputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && entryHtml.trim()) {
      e.preventDefault();
      void handleBuildL2();
    }
  }

  function handleL3InputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && l3Version.trim()) {
      e.preventDefault();
      void handleDeployL3();
    }
  }

  return (
    <div className="min-w-0 max-w-full space-y-5">
      {/* Header summary & mode switch */}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ToneBreadcrumb items={breadcrumbItems} locale={toneLocale} />
          <ToneBadge tone="neutral" className="tone-tabular font-mono">
            {appVersion}
          </ToneBadge>
          {app.previous_version && (
            <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("devStudio.apps.prevVer")}: {app.previous_version}
            </span>
          )}
        </div>
        <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
          <ToneTabs
            aria-label={t("devStudio.apps.workbenchBtn")}
            size="sm"
            items={modeOptions}
            value={mode}
            onChange={setMode}
            locale={toneLocale}
            rootClassName="max-w-full"
          />
        </div>
      </div>

      <ToneTransitionPanel activeKey={mode} direction={mode === "l3" ? 1 : -1}>
        {mode === "l2" && (
          <DevStudioL2Pane
            app={app}
            l2Version={l2Version}
            onL2VersionChange={setL2Version}
            l2Notes={l2Notes}
            onL2NotesChange={setL2Notes}
            entryHtml={entryHtml}
            activeFile={activeFile}
            onActiveFileChange={setActiveFile}
            activeFileValue={activeFileValue}
            onActiveFileValueChange={setActiveFileValue}
            activeFileLabel={activeFileLabel}
            activeLangLabel={activeLangLabel}
            activeLineCount={activeLineCount}
            codeWrap={codeWrap}
            onCodeWrapChange={setCodeWrap}
            buildingL2={buildingL2}
            l2Error={l2Error}
            onClearL2Error={() => setL2Error(null)}
            l2Result={l2Result}
            showPreviewFrame={showPreviewFrame}
            sandboxBaseUrl={sandboxBaseUrl}
            sandboxPreviewUrl={sandboxPreviewUrl}
            previewTick={previewTick}
            onReloadPreview={() => setPreviewTick((tick) => tick + 1)}
            expandedPreview={expandedPreview}
            onToggleExpandedPreview={() => setExpandedPreview((prev) => !prev)}
            onApplyStarter={applyL2Starter}
            onBuildL2={() => void handleBuildL2()}
            onInputKeyDown={handleL2InputKeyDown}
          />
        )}

        {mode === "l3" && (
          <DevStudioL3Pane
            l3Version={l3Version}
            onL3VersionChange={setL3Version}
            l3Image={l3Image}
            onL3ImageChange={setL3Image}
            l3HealthPath={l3HealthPath}
            onL3HealthPathChange={setL3HealthPath}
            deployingL3={deployingL3}
            l3Error={l3Error}
            onClearL3Error={() => setL3Error(null)}
            l3Result={l3Result}
            probingL3={probingL3}
            l3ProbeResult={l3ProbeResult}
            onDeployL3={() => void handleDeployL3()}
            onProbeL3={() => void handleProbeL3()}
            onInputKeyDown={handleL3InputKeyDown}
            logs={logs}
            loadingLogs={loadingLogs}
            logError={logError}
            onClearLogError={() => setLogError(null)}
            effectiveStreamConnected={effectiveStreamConnected}
            streamDisconnected={streamDisconnected}
            shouldStream={shouldStream}
            onToggleStream={() => setStreamEnabled((prev) => !prev)}
            onReconnectStream={() => {
              setStreamDisconnected(false);
              setStreamReconnectTick((tick) => tick + 1);
            }}
            onRefreshLogs={triggerLogReload}
            logEndRef={logEndRef}
          />
        )}
      </ToneTransitionPanel>
    </div>
  );
}

export default DevStudioL2L3Drawer;
