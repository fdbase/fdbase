import type { ToneBadgeTone } from "../ui/badge.tsx";
import type { ToneTabItem } from "../ui/tabs.tsx";
import type { DeployLogEntry, DevAppItem, DevAppRelease } from "../../types.ts";

export type WorkbenchMode = "l2" | "l3";
export type EditorFileTab = "html" | "js" | "css";
export type L2StarterKind = "dashboard" | "form" | "widget";

export interface L2SourceFiles {
  entryHtml: string;
  scriptJs: string;
  stylesCss: string;
}

export interface RichDevAppRelease extends DevAppRelease {
  artifact_payload?: Record<string, unknown>;
}

export interface RichDevAppItem extends DevAppItem {
  active_release_version?: string;
  releases?: RichDevAppRelease[];
}

export const L2_FILE_TAB_OPTIONS: ReadonlyArray<ToneTabItem<EditorFileTab>> = [
  { value: "html", label: "index.html" },
  { value: "js", label: "app.js" },
  { value: "css", label: "styles.css" },
];

const BASE_L2_STARTER_CSS = `body {
  margin: 0;
  padding: 20px;
  font-family: system-ui, -apple-system, sans-serif;
  background: hsl(60 9% 98%);
  color: hsl(24 10% 10%);
}
.app {
  max-width: 520px;
  margin: 0 auto;
  padding: 20px;
  border-radius: 12px;
  border: 1px solid hsl(20 6% 90%);
  background: white;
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
  background: hsl(60 5% 96%);
  border: 1px solid hsl(24 6% 83%);
}
.desc {
  font-size: 14px;
  color: hsl(30 6% 32%);
}
button {
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid hsl(24 10% 10%);
  background: hsl(24 10% 10%);
  color: white;
  font-size: 14px;
  cursor: pointer;
}`;

export function sanitizeStarterTitle(raw: string): string {
  return raw.replace(/[<>&"]/g, "");
}

export function defaultL2Source(appName: string, locale: string): L2SourceFiles {
  const safeTitle = sanitizeStarterTitle(appName);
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
      stylesCss: BASE_L2_STARTER_CSS,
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
    stylesCss: BASE_L2_STARTER_CSS,
  };
}

export function buildL2StarterSource(kind: L2StarterKind, appNameOrSlug: string): L2SourceFiles {
  const safeTitle = sanitizeStarterTitle(appNameOrSlug);
  if (kind === "dashboard") {
    return {
      entryHtml: `<main class="dash">
  <header><h1>${safeTitle}</h1><span class="pill">Live Metrics</span></header>
  <section class="kpis">
    <div class="kpi"><small>Active Tasks</small><strong id="kpi-1">24</strong></div>
    <div class="kpi"><small>Completion Rate</small><strong id="kpi-2">92.4%</strong></div>
    <div class="kpi"><small>SLA Latency</small><strong id="kpi-3">140ms</strong></div>
  </section>
  <button id="refresh-btn" type="button">Refresh Sample</button>
</main>`,
      scriptJs: `const btn = document.getElementById("refresh-btn");
if (btn) {
  btn.addEventListener("click", () => {
    const el = document.getElementById("kpi-1");
    if (el) el.textContent = String(20 + Math.floor(Math.random() * 15));
  });
}`,
      stylesCss: `body{margin:0;padding:20px;font-family:system-ui,sans-serif;background:hsl(60 9% 98%);color:hsl(221 39% 11%)}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
.pill{font-size:12px;padding:3px 8px;border-radius:999px;background:hsl(204 94% 94%);color:hsl(201 96% 32%)}
.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}
.kpi{background:white;border:1px solid hsl(220 13% 91%);border-radius:10px;padding:12px}
.kpi small{display:block;color:hsl(220 9% 46%);font-size:12px}
.kpi strong{font-size:22px;font-variant-numeric:tabular-nums}
button{padding:8px 14px;border-radius:8px;border:1px solid hsl(221 39% 11%);background:hsl(221 39% 11%);color:white;cursor:pointer}`,
    };
  }
  if (kind === "form") {
    return {
      entryHtml: `<main class="form-wrap">
  <h1>${safeTitle}</h1>
  <form id="intake-form">
    <label>Title <input name="title" required placeholder="Request title" /></label>
    <label>Priority <select name="priority"><option>normal</option><option>high</option></select></label>
    <button type="submit">Submit Entry</button>
  </form>
  <pre id="out"></pre>
</main>`,
      scriptJs: `const form = document.getElementById("intake-form");
const out = document.getElementById("out");
if (form && out) {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    out.textContent = JSON.stringify({ submitted_at: new Date().toISOString(), ...data }, null, 2);
  });
}`,
      stylesCss: `body{margin:0;padding:20px;font-family:system-ui,sans-serif;background:hsl(60 9% 98%)}
form{display:grid;gap:12px;max-width:420px}
label{display:grid;gap:4px;font-size:13px;font-weight:500}
input,select{padding:8px;border:1px solid hsl(216 12% 84%);border-radius:8px}
button{padding:9px 14px;border:none;border-radius:8px;background:hsl(221 39% 11%);color:white;cursor:pointer}`,
    };
  }
  return {
    entryHtml: `<main class="widget">
  <h1>${safeTitle}</h1>
  <p>Zero-dependency interactive AI companion widget inside CSP sandbox.</p>
  <textarea id="prompt" rows="3" placeholder="Enter note to analyze..."></textarea>
  <button id="run" type="button">Analyze Text</button>
  <div id="result" class="card"></div>
</main>`,
    scriptJs: `const btn = document.getElementById("run");
if (btn) {
  btn.addEventListener("click", () => {
    const txt = (document.getElementById("prompt")?.value || "").trim();
    const words = txt ? txt.split(/\\s+/).length : 0;
    const res = document.getElementById("result");
    if (res) res.textContent = "Characters: " + txt.length + " | Words: " + words;
  });
}`,
    stylesCss: `body{margin:0;padding:20px;font-family:system-ui,sans-serif;background:hsl(60 9% 98%)}
textarea{width:100%;padding:10px;border:1px solid hsl(216 12% 84%);border-radius:8px;box-sizing:border-box}
button{margin-top:8px;padding:8px 14px;border:none;border-radius:8px;background:hsl(221 39% 11%);color:white;cursor:pointer}
.card{margin-top:12px;padding:12px;background:white;border:1px solid hsl(220 13% 91%);border-radius:8px;font-size:13px}`,
  };
}

export function l2DraftStorageKey(appId: string): string {
  return `fdbase:devstudio:l2-draft:${appId}`;
}

export function extractSourceObject(raw: unknown): L2SourceFiles | null {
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

export function detectBuiltL2Release(app: DevAppItem): {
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

export function resolveInitialL2SourceFromData(params: {
  app: DevAppItem;
  activeRelease: RichDevAppRelease | null;
  localDraft: L2SourceFiles | null;
  locale: string;
}): { source: L2SourceFiles; hydratedFromPersisted: boolean } {
  const { app, activeRelease, localDraft, locale } = params;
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
  if (localDraft) {
    return { source: localDraft, hydratedFromPersisted: true };
  }
  return { source: defaultL2Source(app.name, locale), hydratedFromPersisted: false };
}

export function resolveInitialAppVersion(app: DevAppItem): {
  hasAnyRelease: boolean;
  appVersion: string;
  initialNextVer: string;
} {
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
  return { hasAnyRelease, appVersion, initialNextVer };
}

export function nextPatchSemver(current?: string): string {
  const clean = (current || "v1.0.0").trim();
  const match = clean.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return "v1.0.1";
  const prefix = clean.startsWith("v") ? "v" : "";
  return `${prefix}${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export function formatArtifactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function logLevelTone(level: string): ToneBadgeTone {
  const lower = level.toLowerCase();
  if (lower === "error" || lower === "fatal") return "destructive";
  if (lower === "warn" || lower === "warning") return "warning";
  return "neutral";
}

export function mergeDeployLogs(
  existing: ReadonlyArray<DeployLogEntry>,
  incoming: ReadonlyArray<DeployLogEntry>,
): DeployLogEntry[] {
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

export function parseDeployLogEventPayload(
  rawData: string,
  appId: string,
  nowMs: number = Date.now(),
  nowIso: string = new Date(nowMs).toISOString(),
): DeployLogEntry[] | null {
  if (!rawData) return null;
  try {
    const parsed = JSON.parse(rawData) as Partial<DeployLogEntry> & {
      items?: DeployLogEntry[];
    };
    if (Array.isArray(parsed.items)) {
      return parsed.items;
    }
    if (typeof parsed.message === "string") {
      return [
        {
          seq: typeof parsed.seq === "number" ? parsed.seq : nowMs,
          app_id: parsed.app_id || appId,
          level: parsed.level || "info",
          stage: parsed.stage,
          message: parsed.message,
          timestamp: parsed.timestamp || nowIso,
        },
      ];
    }
  } catch {
    // Ignore keepalive / non-JSON lines
  }
  return null;
}

export function buildSandboxPreviewUrl(baseUrl: string, previewTick: number): string {
  if (!baseUrl) return "";
  return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}_v=${previewTick}`;
}
