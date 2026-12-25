import { AlertTriangle, Check, CheckCircle2, Copy, RotateCcw, Send } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import {
  buildClientCrashPayload,
  generateClientUuid,
  recordBreadcrumb,
  redactSensitiveText,
  sendClientCrashReport,
} from "@/lib/crash-capture";
import type { ToneLocale } from "@/lib/tone-format";

const CHUNK_RELOAD_STORAGE_KEY = "fdbase:chunk-reload-once";
const CHUNK_RELOAD_WINDOW_MS = 60_000;

const CHUNK_LOAD_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /loading chunk [\w-]+ failed/i,
  /loading css chunk [\w-]+ failed/i,
  /chunkloaderror/i,
  /expected a javascript-or-wasm module script/i,
];

/**
 * Returns true when an error looks like a stale/missing dynamic import chunk
 * (e.g. an older cached index.html requesting hashed assets removed by a new deploy).
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const text = `${String(candidate.name ?? "")} ${String(candidate.message ?? "")}`;
  return CHUNK_LOAD_ERROR_PATTERNS.some((re) => re.test(text));
}

/**
 * Performs at most one automatic page reload within a 60s window per route when a dynamic
 * import chunk fails to load, preventing infinite reload loops while seamlessly recovering
 * stale browser sessions after a server release.
 */
export function tryAutoReloadOnceForChunkError(
  error: unknown,
  opts?: {
    storage?: Pick<Storage, "getItem" | "setItem"> | null;
    routeKey?: string;
    nowMs?: number;
    reload?: () => void;
  },
): boolean {
  if (!isChunkLoadError(error)) return false;
  const storage =
    opts && "storage" in opts
      ? opts.storage
      : typeof window !== "undefined"
        ? window.sessionStorage
        : null;
  const routeKey =
    opts?.routeKey ??
    (typeof window !== "undefined" ? `${window.location.pathname}${window.location.hash}` : "/");
  const nowMs = opts?.nowMs ?? Date.now();
  const reload =
    opts?.reload ?? (typeof window !== "undefined" ? () => window.location.reload() : undefined);

  if (!reload) return false;

  if (storage) {
    try {
      const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { key?: string; ts?: number };
        if (
          parsed.key === routeKey &&
          typeof parsed.ts === "number" &&
          nowMs - parsed.ts >= 0 &&
          nowMs - parsed.ts < CHUNK_RELOAD_WINDOW_MS
        ) {
          return false;
        }
      }
      storage.setItem(CHUNK_RELOAD_STORAGE_KEY, JSON.stringify({ key: routeKey, ts: nowMs }));
    } catch {
      // Storage unavailable (e.g. private browsing quota): skip auto-reload to avoid loops.
      return false;
    }
  }

  reload();
  return true;
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string | number;
  title?: string;
  description?: string;
  retryLabel?: string;
  homeLabel?: string;
  locale?: ToneLocale;
  onGoHome?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  prevResetKey?: string | number;
  crashId: string;
  userNote: string;
  noteSubmitted: boolean;
  sendingNote: boolean;
  autoReported: boolean;
  reportOffline: boolean;
  reloadingForUpdate: boolean;
  copiedDiag: boolean;
}

const BOUNDARY_COPY = {
  zh: {
    defaultTitle: "页面暂时无法显示",
    defaultDesc: "请尝试重新加载，或返回首页继续工作。",
    chunkTitle: "系统已更新，需要刷新页面",
    chunkDesc: "检测到新版本资源，请刷新页面以加载最新界面。",
    chunkReloadingDesc: "检测到新版本资源，正在为您自动刷新页面…",
    retryLabel: "重新加载",
    refreshPageLabel: "刷新页面",
    homeLabel: "返回 AI 指挥中心",
    savedOffline: "离线模式下已保存脱敏崩溃记录，可在帮助与反馈中导出离线包。",
    sentOk: "崩溃反馈已提交，感谢帮助我们快速修复！",
    autoHint: "已自动记录脱敏崩溃摘要。如有余力，可以补充一句刚才的操作帮助我们更快复现：",
    manualHint: "遇到意外异常？一键发送脱敏崩溃报告，帮助我们尽快修复：",
    placeholder: "刚才点按了什么？（选填）",
    sending: "提交中…",
    send: "发送崩溃反馈",
    detailsLabel: "查看脱敏技术详情与将发送的数据（供管理员排障）",
    copyDiag: "复制脱敏诊断 JSON",
    copiedDiag: "已复制",
  },
  en: {
    defaultTitle: "This page ran into a problem",
    defaultDesc: "Try reloading this page, or return to the home workspace.",
    chunkTitle: "A new version is available",
    chunkDesc: "Updated application assets were detected. Refresh the page to continue.",
    chunkReloadingDesc: "Updated application assets were detected. Refreshing automatically…",
    retryLabel: "Reload view",
    refreshPageLabel: "Refresh page",
    homeLabel: "Back to AI Hub",
    savedOffline:
      "Saved locally in offline mode. You can export an offline bundle via Help & Feedback.",
    sentOk: "Crash report sent. Thank you for helping us fix this!",
    autoHint: "A redacted crash summary was recorded. Optionally tell us what you were doing:",
    manualHint: "Help us fix this faster by sending a redacted crash report:",
    placeholder: "What were you doing just now? (optional)",
    sending: "Sending…",
    send: "Send report",
    detailsLabel: "Redacted technical details & report payload",
    copyDiag: "Copy redacted JSON",
    copiedDiag: "Copied",
  },
} as const;

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    prevResetKey: this.props.resetKey,
    crashId: "",
    userNote: "",
    noteSubmitted: false,
    sendingNote: false,
    autoReported: false,
    reportOffline: false,
    reloadingForUpdate: false,
    copiedDiag: false,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      error,
      crashId: generateClientUuid(),
      userNote: "",
      noteSubmitted: false,
      sendingNote: false,
      autoReported: false,
      reportOffline: false,
      reloadingForUpdate: false,
      copiedDiag: false,
    };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { error: null, prevResetKey: props.resetKey, reloadingForUpdate: false };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[FDBase ErrorBoundary]", error, info.componentStack);
    recordBreadcrumb("error_boundary", error.message || error.name || "render_error");

    if (tryAutoReloadOnceForChunkError(error)) {
      this.setState({ reloadingForUpdate: true });
      return;
    }

    const crashId = this.state.crashId || generateClientUuid();
    const payload = buildClientCrashPayload({
      crashId,
      error,
      source: "web_boundary",
      fatal: true,
      triggeredBy: "auto_background",
    });
    void sendClientCrashReport(payload).then((res) => {
      if (this.state.error !== error) return;
      this.setState({
        crashId: res.crashId,
        autoReported: Boolean(res.forwarded),
        reportOffline: Boolean(res.offline),
      });
    });
  }

  private handleReset = () => {
    if (this.state.error && isChunkLoadError(this.state.error) && typeof window !== "undefined") {
      window.location.reload();
      return;
    }
    this.setState({
      error: null,
      userNote: "",
      noteSubmitted: false,
      sendingNote: false,
      reloadingForUpdate: false,
    });
  };

  private handleCopyDiag = async (diagnosticText: string) => {
    try {
      await navigator.clipboard.writeText(diagnosticText);
      this.setState({ copiedDiag: true });
      window.setTimeout(() => this.setState({ copiedDiag: false }), 2000);
    } catch {
      // Clipboard API unavailable in non-secure contexts
    }
  };

  private handleSubmitNote = async () => {
    const { error, crashId, userNote, sendingNote } = this.state;
    if (!error || sendingNote) return;
    this.setState({ sendingNote: true });
    const payload = buildClientCrashPayload({
      crashId: crashId || generateClientUuid(),
      error,
      source: "web_boundary",
      fatal: true,
      userNote: userNote.trim() || undefined,
      triggeredBy: "user_confirmed",
    });
    const res = await sendClientCrashReport(payload);
    this.setState({
      sendingNote: false,
      noteSubmitted: true,
      autoReported: Boolean(res.forwarded) || this.state.autoReported,
      reportOffline: Boolean(res.offline),
    });
  };

  render() {
    const {
      error,
      crashId,
      userNote,
      noteSubmitted,
      sendingNote,
      autoReported,
      reportOffline,
      reloadingForUpdate,
      copiedDiag,
    } = this.state;
    if (!error) return this.props.children;

    const copy = BOUNDARY_COPY[this.props.locale === "zh" ? "zh" : "en"];
    const chunkErr = isChunkLoadError(error);
    const title = chunkErr ? copy.chunkTitle : (this.props.title ?? copy.defaultTitle);
    const description = chunkErr
      ? reloadingForUpdate
        ? copy.chunkReloadingDesc
        : copy.chunkDesc
      : (this.props.description ?? copy.defaultDesc);
    const retryLabel = chunkErr
      ? copy.refreshPageLabel
      : (this.props.retryLabel ?? copy.retryLabel);
    const homeLabel = this.props.homeLabel ?? copy.homeLabel;
    const { onGoHome } = this.props;

    const rawDetail = [error.name, error.message].filter(Boolean).join(": ") || String(error);
    const errorDetail = redactSensitiveText(rawDetail);
    const previewPayload = buildClientCrashPayload({
      crashId: crashId || "pending",
      error,
      source: "web_boundary",
      fatal: true,
      userNote: userNote.trim() || undefined,
      triggeredBy: "user_confirmed",
    });
    const diagnosticText = JSON.stringify(previewPayload, null, 2);

    // Inline zero-lazy fallback UI: NEVER depends on React.lazy chunks so stale deploy
    // asset errors can never cascade into a blank white screen.
    return (
      <div className="mx-auto my-8 max-w-lg space-y-3 px-4" data-slot="error-boundary-fallback">
        <div
          role="alert"
          className="space-y-3 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-6 text-center"
        >
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-danger-ink)]">
            <AlertTriangle
              className="h-5 w-5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </div>
          <h2 className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
            {title}
          </h2>
          <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
            {description}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={this.handleReset}
              className="tone-focus inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-accent-solid)] px-3.5 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-on-accent)] transition-opacity duration-[var(--tone-dur-micro)] hover:opacity-90"
            >
              <RotateCcw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              {retryLabel}
            </button>
            {onGoHome && !chunkErr && (
              <button
                type="button"
                onClick={() => {
                  this.setState({ error: null });
                  onGoHome();
                }}
                className="tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
              >
                {homeLabel}
              </button>
            )}
          </div>
        </div>

        {!chunkErr && (
          <div className="space-y-2.5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
            {noteSubmitted ? (
              <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] text-[var(--tone-success)]">
                <CheckCircle2
                  className="h-4 w-4 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span>{reportOffline ? copy.savedOffline : copy.sentOk}</span>
              </div>
            ) : (
              <>
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                  {autoReported ? copy.autoHint : copy.manualHint}
                </p>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    value={userNote}
                    onChange={(e) => this.setState({ userNote: e.target.value })}
                    placeholder={copy.placeholder}
                    className="tone-focus min-w-0 flex-1 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg)] px-3 py-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)]"
                  />
                  <button
                    type="button"
                    disabled={sendingNote}
                    onClick={() => void this.handleSubmitNote()}
                    className="tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] disabled:opacity-60"
                  >
                    <Send
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                    {sendingNote ? copy.sending : copy.send}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {errorDetail && (
          <details className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3">
            <summary className="cursor-pointer select-none text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {copy.detailsLabel}
            </summary>
            <div className="mt-2.5 space-y-2">
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {errorDetail}
              </pre>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void this.handleCopyDiag(diagnosticText)}
                  className="tone-focus inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                >
                  {copiedDiag ? (
                    <Check
                      className="h-3.5 w-3.5 text-[var(--tone-success)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ) : (
                    <Copy
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  {copiedDiag ? copy.copiedDiag : copy.copyDiag}
                </button>
              </div>
            </div>
          </details>
        )}
      </div>
    );
  }
}
