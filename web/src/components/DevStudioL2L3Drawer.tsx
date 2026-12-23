import {
  Activity,
  Code2,
  ExternalLink,
  Hammer,
  Maximize2,
  Minimize2,
  Radio,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Terminal,
  WrapText,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { ToneToggle } from "@/components/ui/toggle";
import {
  ToneToolbar,
  ToneToolbarButton,
  ToneToolbarLink,
  ToneToolbarSeparator,
} from "@/components/ui/toolbar";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { useOpsT } from "@/lib/api-ops";
import { apiWorkflowsStudio, type ProbeL3HealthResult } from "@/lib/api-workflows-studio";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type {
  DeployLogEntry,
  DevAppItem,
  DevAppRelease,
  L2BuildResult,
  L3DeployResult,
} from "@/types";

export type WorkbenchMode = "l2" | "l3";
type EditorFileTab = "html" | "js" | "css";

export interface DevStudioL2L3DrawerProps {
  app: DevAppItem | null;
  initialMode: WorkbenchMode;
  externalSyncTick?: number;
  onClose: () => void;
  onAppMutated: (appId: string, patch: Partial<DevAppItem>) => void;
}

interface L2SourceFiles {
  entryHtml: string;
  scriptJs: string;
  stylesCss: string;
}

interface RichDevAppRelease extends DevAppRelease {
  artifact_payload?: Record<string, unknown>;
}

interface RichDevAppItem extends DevAppItem {
  active_release_version?: string;
  releases?: RichDevAppRelease[];
}

function defaultL2Source(appName: string, locale: string): L2SourceFiles {
  const safeTitle = appName.replace(/[<>&"]/g, "");
  if (locale === "zh") {
    return {
      entryHtml: `<main class="app">
  <header class="app-header">
    <h1 id="title">${safeTitle || "FDBase L2 微应用"}</h1>
    <span class="badge">隔离沙箱</span>
  </header>
  <p class="desc">独立静态微应用，运行于严格 CSP 与 iframe 沙箱环境中。</p>
  <button id="action-btn" type="button">触发测试：0</button>
</main>`,
      scriptJs: `let count = 0;
const btn = document.getElementById("action-btn");
if (btn) {
  btn.addEventListener("click", () => {
    count += 1;
    btn.textContent = "触发测试：" + count;
  });
}`,
      stylesCss: `body {
  margin: 0;
  padding: 20px;
  font-family: system-ui, -apple-system, sans-serif;
  background: #fafaf9;
  color: #1c1917;
}
.app {
  max-width: 520px;
  margin: 0 auto;
  padding: 20px;
  border-radius: 12px;
  border: 1px solid #e7e5e4;
  background: #ffffff;
}
.app-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.badge {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #f5f5f4;
  border: 1px solid #d6d3d1;
}
.desc {
  font-size: 14px;
  color: #57534e;
}
button {
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid #1c1917;
  background: #1c1917;
  color: #ffffff;
  font-size: 14px;
  cursor: pointer;
}`,
    };
  }
  return {
    entryHtml: `<main class="app">
  <header class="app-header">
    <h1 id="title">${safeTitle || "FDBase L2 Microapp"}</h1>
    <span class="badge">Sandboxed</span>
  </header>
  <p class="desc">Self-contained microapp served with strict CSP & iframe sandbox.</p>
  <button id="action-btn" type="button">Run action: 0</button>
</main>`,
    scriptJs: `let count = 0;
const btn = document.getElementById("action-btn");
if (btn) {
  btn.addEventListener("click", () => {
    count += 1;
    btn.textContent = "Run action: " + count;
  });
}`,
    stylesCss: `body {
  margin: 0;
  padding: 20px;
  font-family: system-ui, -apple-system, sans-serif;
  background: #fafaf9;
  color: #1c1917;
}
.app {
  max-width: 520px;
  margin: 0 auto;
  padding: 20px;
  border-radius: 12px;
  border: 1px solid #e7e5e4;
  background: #ffffff;
}
.app-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.badge {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #f5f5f4;
  border: 1px solid #d6d3d1;
}
.desc {
  font-size: 14px;
  color: #57534e;
}
button {
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid #1c1917;
  background: #1c1917;
  color: #ffffff;
  font-size: 14px;
  cursor: pointer;
}`,
  };
}

function l2DraftStorageKey(appId: string): string {
  return `fdbase:devstudio:l2-draft:${appId}`;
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

function extractSourceObject(raw: unknown): L2SourceFiles | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const html =
    typeof obj.entry_html === "string"
      ? obj.entry_html
      : typeof obj.entryHtml === "string"
        ? obj.entryHtml
        : null;
  if (html === null) return null;
  return {
    entryHtml: html,
    scriptJs:
      typeof obj.script_js === "string"
        ? obj.script_js
        : typeof obj.scriptJs === "string"
          ? obj.scriptJs
          : "",
    stylesCss:
      typeof obj.styles_css === "string"
        ? obj.styles_css
        : typeof obj.stylesCss === "string"
          ? obj.stylesCss
          : "",
  };
}

function detectBuiltL2Release(app: DevAppItem): {
  built: boolean;
  activeRelease: RichDevAppRelease | null;
} {
  const rich = app as RichDevAppItem;
  const releases = Array.isArray(rich.releases) ? rich.releases : [];
  if (releases.length === 0) return { built: false, activeRelease: null };
  const activeVer = (rich.active_release_version || "").trim();
  const activeRelease =
    (activeVer ? releases.find((r) => r.version === activeVer) : undefined) ??
    releases[releases.length - 1] ??
    null;
  if (!activeRelease) return { built: false, activeRelease: null };
  const payload = activeRelease.artifact_payload;
  if (payload && typeof payload === "object") {
    const isL2 =
      payload.kind === "l2_static_microapp" ||
      (typeof payload.entry_url === "string" && payload.entry_url.length > 0);
    return { built: isL2, activeRelease };
  }
  return {
    built: app.kind === "static_microapp" && Boolean(activeVer || releases.length > 0),
    activeRelease,
  };
}

function resolveInitialL2Source(
  app: DevAppItem,
  activeRelease: RichDevAppRelease | null,
  locale: string,
): { source: L2SourceFiles; hydratedFromPersisted: boolean } {
  // 1. Prefer persisted release source snapshot from backend
  const releaseSource = extractSourceObject(activeRelease?.artifact_payload?.source);
  if (releaseSource) {
    return { source: releaseSource, hydratedFromPersisted: true };
  }
  // 2. Fallback to manifest_json embedded source if present
  const manifestSource =
    extractSourceObject(app.manifest_json?.l2_source) ??
    extractSourceObject(app.manifest_json?.source);
  if (manifestSource) {
    return { source: manifestSource, hydratedFromPersisted: true };
  }
  // 3. Fallback to saved local draft for this app
  const localDraft = readLocalL2Draft(app.id);
  if (localDraft) {
    return { source: localDraft, hydratedFromPersisted: true };
  }
  return { source: defaultL2Source(app.name, locale), hydratedFromPersisted: false };
}

const FILE_TAB_OPTIONS: ReadonlyArray<ToneTabItem<EditorFileTab>> = [
  { value: "html", label: "index.html" },
  { value: "js", label: "app.js" },
  { value: "css", label: "styles.css" },
];

function nextPatchSemver(current?: string): string {
  const clean = (current || "v1.0.0").trim();
  const match = clean.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return "v1.0.1";
  const prefix = clean.startsWith("v") ? "v" : "";
  return `${prefix}${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function logLevelTone(level: string): ToneBadgeTone {
  const lower = level.toLowerCase();
  if (lower === "error" || lower === "fatal") return "destructive";
  if (lower === "warn" || lower === "warning") return "warning";
  return "neutral";
}

function mergeLogs(existing: DeployLogEntry[], incoming: DeployLogEntry[]): DeployLogEntry[] {
  const byKey = new Map<string, DeployLogEntry>();
  for (const item of existing) {
    byKey.set(`${item.seq}:${item.timestamp}:${item.message}`, item);
  }
  for (const item of incoming) {
    byKey.set(`${item.seq}:${item.timestamp}:${item.message}`, item);
  }
  return Array.from(byKey.values())
    .sort((a, b) => a.seq - b.seq)
    .slice(-200);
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
  const tOps = useOpsT();
  const appId = app.id;
  const appSlug = app.slug;
  const builtInfo = useMemo(() => detectBuiltL2Release(app), [app]);
  const hasAnyRelease = (app.releases?.length ?? 0) > 0;
  const plannedInitialVer =
    typeof app.manifest_json?.initial_version === "string" &&
    app.manifest_json.initial_version.trim()
      ? app.manifest_json.initial_version.trim()
      : "";
  const appVersion = hasAnyRelease
    ? app.current_version || app.version || "v1.0.0"
    : plannedInitialVer || "v1.0.0";
  const initialNextVer = hasAnyRelease ? nextPatchSemver(appVersion) : appVersion;

  const initialSourceBundle = useMemo(
    () => resolveInitialL2Source(app, builtInfo.activeRelease, toneLocale),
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
    const base = api.getAppSandboxUrl(appSlug);
    const fetchText = async (path: string): Promise<string | null> => {
      try {
        const res = await fetch(`${base}${path}`, { credentials: "include" });
        if (!res.ok) return null;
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
      const msg = err instanceof Error ? err.message : String(err);
      setL3Error(msg);
      toneToast.error(msg);
    } finally {
      setProbingL3(false);
    }
  }

  function applyL2Starter(kind: "dashboard" | "form" | "widget") {
    userEditedSourceRef.current = true;
    const safeTitle = (app.name || app.slug).replace(/[<>&"]/g, "");
    if (kind === "dashboard") {
      setEntryHtml(`<main class="dash">
  <header><h1>${safeTitle}</h1><span class="pill">Live Metrics</span></header>
  <section class="kpis">
    <div class="kpi"><small>Active Tasks</small><strong id="kpi-1">24</strong></div>
    <div class="kpi"><small>Completion Rate</small><strong id="kpi-2">92.4%</strong></div>
    <div class="kpi"><small>SLA Latency</small><strong id="kpi-3">140ms</strong></div>
  </section>
  <button id="refresh-btn" type="button">Refresh Sample</button>
</main>`);
      setScriptJs(`const btn = document.getElementById("refresh-btn");
if (btn) {
  btn.addEventListener("click", () => {
    const el = document.getElementById("kpi-1");
    if (el) el.textContent = String(20 + Math.floor(Math.random() * 15));
  });
}`);
      setStylesCss(`body{margin:0;padding:20px;font-family:system-ui,sans-serif;background:#fafaf9;color:#111827}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
.pill{font-size:12px;padding:3px 8px;border-radius:999px;background:#e0f2fe;color:#0369a1}
.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}
.kpi{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px}
.kpi small{display:block;color:#6b7280;font-size:12px}
.kpi strong{font-size:22px;font-variant-numeric:tabular-nums}
button{padding:8px 14px;border-radius:8px;border:1px solid #111827;background:#111827;color:#fff;cursor:pointer}`);
    } else if (kind === "form") {
      setEntryHtml(`<main class="form-wrap">
  <h1>${safeTitle}</h1>
  <form id="intake-form">
    <label>Title <input name="title" required placeholder="Request title" /></label>
    <label>Priority <select name="priority"><option>normal</option><option>high</option></select></label>
    <button type="submit">Submit Entry</button>
  </form>
  <pre id="out"></pre>
</main>`);
      setScriptJs(`const form = document.getElementById("intake-form");
const out = document.getElementById("out");
if (form && out) {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    out.textContent = JSON.stringify({ submitted_at: new Date().toISOString(), ...data }, null, 2);
  });
}`);
      setStylesCss(`body{margin:0;padding:20px;font-family:system-ui,sans-serif;background:#fafaf9}
form{display:grid;gap:12px;max-width:420px}
label{display:grid;gap:4px;font-size:13px;font-weight:500}
input,select{padding:8px;border:1px solid #d1d5db;border-radius:8px}
button{padding:9px 14px;border:none;border-radius:8px;background:#111827;color:#fff;cursor:pointer}`);
    } else {
      setEntryHtml(`<main class="widget">
  <h1>${safeTitle}</h1>
  <p>Zero-dependency interactive AI companion widget inside CSP sandbox.</p>
  <textarea id="prompt" rows="3" placeholder="Enter note to analyze..."></textarea>
  <button id="run" type="button">Analyze Text</button>
  <div id="result" class="card"></div>
</main>`);
      setScriptJs(`const btn = document.getElementById("run");
if (btn) {
  btn.addEventListener("click", () => {
    const txt = (document.getElementById("prompt")?.value || "").trim();
    const words = txt ? txt.split(/\\s+/).length : 0;
    const res = document.getElementById("result");
    if (res) res.textContent = "Characters: " + txt.length + " | Words: " + words;
  });
}`);
      setStylesCss(`body{margin:0;padding:20px;font-family:system-ui,sans-serif;background:#fafaf9}
textarea{width:100%;padding:10px;border:1px solid #d1d5db;border-radius:8px;box-sizing:border-box}
button{margin-top:8px;padding:8px 14px;border:none;border-radius:8px;background:#111827;color:#fff;cursor:pointer}
.card{margin-top:12px;padding:12px;background:#fff;border:1px solid #e5e7eb;border-radius:8px;font-size:13px}`);
    }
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
        setLogs((prev) => mergeLogs(prev, items));
        setLogError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setLogError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLogLoadedTick(tick);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [appId, logRefreshTick]);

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
      if (!rawData) return;
      try {
        const parsed = JSON.parse(rawData) as Partial<DeployLogEntry> & {
          items?: DeployLogEntry[];
        };
        if (Array.isArray(parsed.items)) {
          setLogs((prev) => mergeLogs(prev, parsed.items!));
          return;
        }
        if (typeof parsed.message === "string") {
          const entry: DeployLogEntry = {
            seq: typeof parsed.seq === "number" ? parsed.seq : Date.now(),
            app_id: parsed.app_id || appId,
            level: parsed.level || "info",
            stage: parsed.stage,
            message: parsed.message,
            timestamp: parsed.timestamp || new Date().toISOString(),
          };
          setLogs((prev) => mergeLogs(prev, [entry]));
        }
      } catch {
        // Ignore keepalive / non-JSON lines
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
      setL2Error(err instanceof Error ? err.message : String(err));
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
      setL3Error(err instanceof Error ? err.message : String(err));
    } finally {
      setDeployingL3(false);
    }
  }

  const sandboxBaseUrl = l2Result?.entry_url || (appSlug ? api.getAppSandboxUrl(appSlug) : "");
  const sandboxPreviewUrl = sandboxBaseUrl
    ? `${sandboxBaseUrl}${sandboxBaseUrl.includes("?") ? "&" : "?"}_v=${previewTick}`
    : "";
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
    FILE_TAB_OPTIONS.find((item) => item.value === activeFile)?.label ?? activeFile;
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
        {/* MODE 1: L2 Single Tabbed Code Editor & Sandboxed Preview */}
        {mode === "l2" && (
          <div className="space-y-4">
            {l2Error && (
              <ToneAlert
                tone="destructive"
                title={toneLocale === "zh" ? "L2 构建失败" : "L2 Build Failed"}
                dismissible
                onDismiss={() => setL2Error(null)}
                action={
                  <ToneButton variant="secondary" size="xs" onClick={() => void handleBuildL2()}>
                    {t("common.retry")}
                  </ToneButton>
                }
              >
                {l2Error}
              </ToneAlert>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <ToneField controlId="l2-build-version" label={t("devStudio.l2.version")}>
                <ToneInput
                  id="l2-build-version"
                  size="sm"
                  value={l2Version}
                  onChange={(e) => setL2Version(e.target.value)}
                  onKeyDown={handleL2InputKeyDown}
                  placeholder="v1.0.1"
                  className="font-mono"
                />
              </ToneField>
              <ToneField
                controlId="l2-build-notes"
                label={t("devStudio.l2.notes")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="l2-build-notes"
                  size="sm"
                  value={l2Notes}
                  onChange={(e) => setL2Notes(e.target.value)}
                  onKeyDown={handleL2InputKeyDown}
                  placeholder={t("devStudio.l2.notesPlaceholder")}
                />
              </ToneField>
            </div>

            {/* L2 Quick Starter Templates */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-xs">
              <span className="font-medium text-[var(--tone-ink-secondary)]">
                {toneLocale === "zh" ? "快速起手模板：" : "Starter Templates:"}
              </span>
              <ToneButton variant="ghost" size="xs" onClick={() => applyL2Starter("dashboard")}>
                {toneLocale === "zh" ? "数据看板" : "Dashboard"}
              </ToneButton>
              <ToneButton variant="ghost" size="xs" onClick={() => applyL2Starter("form")}>
                {toneLocale === "zh" ? "表单收集器" : "Form Collector"}
              </ToneButton>
              <ToneButton variant="ghost" size="xs" onClick={() => applyL2Starter("widget")}>
                {toneLocale === "zh" ? "AI 伴随微件" : "AI Widget"}
              </ToneButton>
            </div>

            {/* Single Tabbed Code Editor */}
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
                  <ToneTabs
                    size="sm"
                    items={FILE_TAB_OPTIONS}
                    value={activeFile}
                    onChange={setActiveFile}
                    aria-label={t("devStudio.l2.htmlLabel")}
                    locale={toneLocale}
                    rootClassName="max-w-full"
                  />
                </div>
                <ToneButton
                  variant="primary"
                  size="sm"
                  className="shrink-0"
                  loading={buildingL2}
                  disabled={!entryHtml.trim()}
                  onClick={() => void handleBuildL2()}
                >
                  <Hammer
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {buildingL2 ? t("devStudio.l2.building") : t("devStudio.l2.buildBtn")}
                </ToneButton>
              </div>

              {/* Lightweight Code Header Bar (language, tabular line count, wrap toggle, copy) */}
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  <span className="font-mono font-medium text-[var(--tone-ink)]">
                    {activeLangLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-sans tone-tabular">
                    {t("devStudio.l2.linesCount", { count: activeLineCount })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <ToneToggle
                    variant="outline"
                    size="xs"
                    className="tone-touch-target"
                    pressed={codeWrap}
                    onPressedChange={setCodeWrap}
                  >
                    <WrapText
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("devStudio.l2.wrapToggle")}
                  </ToneToggle>
                  <ToneCopyButton
                    value={activeFileValue}
                    label={t("settings.ops.copy")}
                    copiedLabel={t("settings.ops.copied")}
                    size="sm"
                    locale={toneLocale}
                  />
                </div>
              </div>

              <ToneTextarea
                id={`l2-editor-${activeFile}`}
                rows={10}
                wrap={codeWrap ? "soft" : "off"}
                value={activeFileValue}
                onChange={(e) => setActiveFileValue(e.target.value)}
                className={toneCn(
                  "tone-scrollbar min-w-0 max-w-full font-mono! leading-relaxed sm:text-[length:var(--tone-text-xs)]",
                  !codeWrap && "overflow-x-auto whitespace-pre",
                )}
                aria-label={activeFileLabel}
              />

              {l2Result && (
                <ToneDescriptions
                  bordered={false}
                  columns={3}
                  items={[
                    {
                      id: "l2-ver",
                      label: t("devStudio.l2.version"),
                      value: (
                        <ToneBadge tone="neutral" className="tone-tabular font-mono">
                          {l2Result.version}
                        </ToneBadge>
                      ),
                    },
                    {
                      id: "l2-builder",
                      label: t("devStudio.l2.builderLabel"),
                      value: (
                        <span className="tone-tabular">
                          {t("devStudio.l2.builderBadge", { builder: l2Result.builder })} ·{" "}
                          {formatBytes(l2Result.size_bytes)}
                        </span>
                      ),
                      mono: true,
                    },
                    ...(l2Result.sha256
                      ? [
                          {
                            id: "l2-sha",
                            label: "SHA-256",
                            value: l2Result.sha256.slice(0, 12),
                            mono: true,
                          },
                        ]
                      : []),
                  ]}
                />
              )}
            </div>

            <ToneSeparator />

            {/* Clean Sandboxed Live Preview Pane */}
            <div className="min-w-0 space-y-2.5">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <Code2
                    className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("devStudio.l2.previewTitle")}
                </div>
                {showPreviewFrame && sandboxBaseUrl && (
                  <ToneToolbar
                    wrap
                    aria-label={t("devStudio.l2.previewTitle")}
                    locale={toneLocale}
                    className="max-w-full"
                  >
                    <ToneToolbarButton
                      active={expandedPreview}
                      onClick={() => setExpandedPreview((prev) => !prev)}
                    >
                      {expandedPreview ? (
                        <Minimize2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <Maximize2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      {expandedPreview
                        ? tOps("ops.devStudio.l2.compactPreview")
                        : tOps("ops.devStudio.l2.expandPreview")}
                    </ToneToolbarButton>
                    <ToneToolbarButton onClick={() => setPreviewTick((tick) => tick + 1)}>
                      <RefreshCw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("devStudio.l2.reloadPreview")}
                    </ToneToolbarButton>
                    <ToneToolbarSeparator />
                    <ToneToolbarLink href={sandboxBaseUrl} target="_blank" rel="noreferrer">
                      {t("devStudio.l2.openNewTab")}
                      <ExternalLink
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneToolbarLink>
                  </ToneToolbar>
                )}
              </div>

              {showPreviewFrame ? (
                <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]">
                  <iframe
                    key={`${app.slug}-${previewTick}`}
                    title={`${app.name} L2 Sandbox Preview`}
                    src={sandboxPreviewUrl}
                    sandbox="allow-scripts allow-forms"
                    className={toneCn(
                      "w-full border-0 bg-[var(--tone-bg-surface)]",
                      expandedPreview ? "h-[460px] sm:h-[520px]" : "h-[260px] sm:h-[320px]",
                    )}
                  />
                </div>
              ) : (
                <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] py-6">
                  <ToneEmptyState
                    compact
                    illustration="empty"
                    title={tOps("ops.devStudio.l2.unbuiltTitle")}
                    description={tOps("ops.devStudio.l2.unbuiltDesc")}
                    action={
                      <ToneButton
                        variant="primary"
                        size="sm"
                        loading={buildingL2}
                        disabled={!entryHtml.trim()}
                        onClick={() => void handleBuildL2()}
                      >
                        <Hammer
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {buildingL2
                          ? t("devStudio.l2.building")
                          : tOps("ops.devStudio.l2.buildNowBtn")}
                      </ToneButton>
                    }
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* MODE 2: L3 Blue/Green Deployment & Live Logs */}
        {mode === "l3" && (
          <div className="space-y-4">
            {l3Error && (
              <ToneAlert
                tone="destructive"
                title={toneLocale === "zh" ? "L3 部署或探活失败" : "L3 Deploy or Probe Failed"}
                dismissible
                onDismiss={() => setL3Error(null)}
                action={
                  <ToneButton variant="secondary" size="xs" onClick={() => void handleDeployL3()}>
                    {t("common.retry")}
                  </ToneButton>
                }
              >
                {l3Error}
              </ToneAlert>
            )}

            <div className="grid gap-3 sm:grid-cols-3">
              <ToneField controlId="l3-version" label={t("devStudio.l3.version")} required>
                <ToneInput
                  id="l3-version"
                  size="sm"
                  value={l3Version}
                  onChange={(e) => setL3Version(e.target.value)}
                  onKeyDown={handleL3InputKeyDown}
                  placeholder="v1.1.0"
                  className="font-mono"
                />
              </ToneField>
              <ToneField controlId="l3-image" label={t("devStudio.l3.image")}>
                <ToneInput
                  id="l3-image"
                  size="sm"
                  value={l3Image}
                  onChange={(e) => setL3Image(e.target.value)}
                  onKeyDown={handleL3InputKeyDown}
                  placeholder={t("devStudio.l3.imagePlaceholder")}
                  className="font-mono"
                />
              </ToneField>
              <ToneField controlId="l3-health" label={t("devStudio.l3.healthPath")}>
                <ToneInput
                  id="l3-health"
                  size="sm"
                  value={l3HealthPath}
                  onChange={(e) => setL3HealthPath(e.target.value)}
                  onKeyDown={handleL3InputKeyDown}
                  placeholder="/healthz"
                  className="font-mono"
                />
              </ToneField>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={deployingL3}
                  disabled={!l3Version.trim()}
                  onClick={() => void handleDeployL3()}
                >
                  <Rocket
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {deployingL3 ? t("devStudio.l3.deploying") : t("devStudio.l3.deployBtn")}
                </ToneButton>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  loading={probingL3}
                  onClick={() => void handleProbeL3()}
                >
                  <Activity
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {toneLocale === "zh" ? "无损探活 (Probe)" : "Probe Health"}
                </ToneButton>
              </div>

              {l3ProbeResult && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <ToneBadge tone={l3ProbeResult.healthy ? "success" : "destructive"}>
                    {l3ProbeResult.healthy
                      ? `HTTP ${l3ProbeResult.status_code} · ${l3ProbeResult.latency_ms}ms`
                      : l3ProbeResult.error || `HTTP ${l3ProbeResult.status_code}`}
                  </ToneBadge>
                </div>
              )}

              {l3Result && (
                <div className="flex flex-wrap items-center gap-2">
                  <ToneBadge
                    tone={l3Result.slot === "green" ? "success" : "info"}
                    className="tone-tabular font-mono"
                  >
                    {l3Result.slot === "green"
                      ? t("devStudio.l3.slotGreen")
                      : t("devStudio.l3.slotBlue")}{" "}
                    · {l3Result.active_version || l3Result.version}
                  </ToneBadge>
                  <ToneBadge
                    tone={
                      l3Result.healthy === false || l3Result.status === "failed"
                        ? "destructive"
                        : "success"
                    }
                  >
                    <ShieldCheck
                      className="mr-1 inline h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {l3Result.healthy === false || l3Result.status === "failed"
                      ? t("devStudio.l3.healthFail")
                      : t("devStudio.l3.healthPass")}
                  </ToneBadge>
                  <span className="inline-flex items-center gap-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <Activity
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {l3Result.health_status || l3Result.status}
                  </span>
                </div>
              )}
            </div>

            <ToneSeparator />

            {/* Live Rolling Log Terminal */}
            <div className="min-w-0 space-y-2.5">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <Terminal
                    className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{t("devStudio.l3.logsTitle")}</span>
                  <ToneBadge tone={effectiveStreamConnected ? "success" : "neutral"}>
                    <Radio
                      className="mr-1 inline h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {effectiveStreamConnected
                      ? t("devStudio.l3.streamLive")
                      : t("devStudio.l3.streamSnapshot")}
                  </ToneBadge>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="tone-touch-target"
                    onClick={() => setStreamEnabled((prev) => !prev)}
                  >
                    {t("devStudio.l3.toggleStream")}
                  </ToneButton>
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    className="tone-touch-target"
                    loading={loadingLogs}
                    onClick={triggerLogReload}
                  >
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("devStudio.l3.refreshLogs")}
                  </ToneButton>
                </div>
              </div>

              {streamDisconnected && shouldStream && (
                <ToneAlert
                  tone="warning"
                  title={toneLocale === "zh" ? "实时日志流已断开" : "Log Stream Disconnected"}
                  action={
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        setStreamDisconnected(false);
                        setStreamReconnectTick((tick) => tick + 1);
                      }}
                    >
                      {t("devStudio.l3.reconnectStream")}
                    </ToneButton>
                  }
                >
                  {t("devStudio.l3.streamDisconnected")}
                </ToneAlert>
              )}

              {logError && (
                <ToneAlert
                  tone="destructive"
                  title={toneLocale === "zh" ? "加载部署日志失败" : "Failed to Load Deploy Logs"}
                  dismissible
                  onDismiss={() => setLogError(null)}
                  action={
                    <ToneButton variant="secondary" size="xs" onClick={triggerLogReload}>
                      {t("common.retry")}
                    </ToneButton>
                  }
                >
                  {logError}
                </ToneAlert>
              )}

              <ToneScrollArea
                maxHeight={320}
                className="min-h-[180px] min-w-0 max-w-full rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
                viewportClassName="p-3 font-mono text-[length:var(--tone-text-xs)]"
              >
                {logs.length === 0 ? (
                  <div className="py-8 text-center text-[var(--tone-ink-muted)]">
                    {t("devStudio.l3.logsEmpty")}
                  </div>
                ) : (
                  <div className="min-w-0 space-y-1.5">
                    {logs.map((entry, idx) => (
                      <div
                        key={`${entry.seq}-${idx}`}
                        className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-relaxed sm:flex-nowrap sm:items-start"
                      >
                        <span className="shrink-0 text-[var(--tone-ink-muted)] tone-tabular">
                          {entry.timestamp ? entry.timestamp.slice(11, 19) : `#${entry.seq}`}
                        </span>
                        <ToneBadge tone={logLevelTone(entry.level)} className="shrink-0 font-mono">
                          {entry.level}
                        </ToneBadge>
                        {entry.stage && (
                          <span className="shrink-0 text-[var(--tone-ink-secondary)]">
                            [{entry.stage}]
                          </span>
                        )}
                        <span className="min-w-0 flex-1 break-all text-[var(--tone-ink)] sm:break-words">
                          {entry.message}
                        </span>
                      </div>
                    ))}
                    <div ref={logEndRef} />
                  </div>
                )}
              </ToneScrollArea>
            </div>
          </div>
        )}
      </ToneTransitionPanel>
    </div>
  );
}

export default DevStudioL2L3Drawer;
