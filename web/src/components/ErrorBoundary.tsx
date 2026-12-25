import { CheckCircle2, RotateCcw, Send } from "lucide-react";
import { Component, Suspense, lazy, type ErrorInfo, type ReactNode } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import {
  buildClientCrashPayload,
  generateClientUuid,
  recordBreadcrumb,
  redactSensitiveText,
  sendClientCrashReport,
} from "@/lib/crash-capture";
import type { ToneLocale } from "@/lib/tone-format";

const LazyToneStatusView = lazy(() =>
  import("@/components/ui/status-view").then((m) => ({ default: m.ToneStatusView })),
);
const LazyToneL2Disclosure = lazy(() =>
  import("@/components/ui/l2-disclosure").then((m) => ({ default: m.ToneL2Disclosure })),
);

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
}

const CRASH_FEEDBACK_COPY = {
  zh: {
    savedOffline: "离线模式下已保存脱敏崩溃记录，可在帮助与反馈中导出离线包。",
    sentOk: "崩溃反馈已提交，感谢帮助我们快速修复！",
    autoHint: "已自动记录脱敏崩溃摘要。如有余力，可以补充一句刚才的操作帮助我们更快复现：",
    manualHint: "遇到意外异常？一键发送脱敏崩溃报告，帮助我们尽快修复：",
    placeholder: "刚才点按了什么？（选填）",
    sending: "提交中…",
    send: "发送崩溃反馈",
  },
  en: {
    savedOffline:
      "Saved locally in offline mode. You can export an offline bundle via Help & Feedback.",
    sentOk: "Crash report sent. Thank you for helping us fix this!",
    autoHint: "A redacted crash summary was recorded. Optionally tell us what you were doing:",
    manualHint: "Help us fix this faster by sending a redacted crash report:",
    placeholder: "What were you doing just now? (optional)",
    sending: "Sending…",
    send: "Send report",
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
    };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { error: null, prevResetKey: props.resetKey };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[FDBase ErrorBoundary]", error, info.componentStack);
    recordBreadcrumb("error_boundary", error.message || error.name || "render_error");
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
    this.setState({ error: null, userNote: "", noteSubmitted: false, sendingNote: false });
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
    const { error, crashId, userNote, noteSubmitted, sendingNote, autoReported, reportOffline } =
      this.state;
    if (!error) return this.props.children;

    const isZh = this.props.locale === "zh";
    const {
      title = isZh ? "页面暂时无法显示" : "This page ran into a problem",
      description = isZh
        ? "请尝试重新加载，或返回首页继续工作。"
        : "Try reloading this page, or return to the home workspace.",
      retryLabel = isZh ? "重新加载" : "Reload view",
      homeLabel = isZh ? "返回 AI 指挥中心" : "Back to AI Hub",
      locale,
      onGoHome,
    } = this.props;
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

    const minimalFallback = (
      <div
        role="alert"
        className="space-y-3 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-6 text-center"
      >
        <h2 className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
          {title}
        </h2>
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {description}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <button
            type="button"
            onClick={this.handleReset}
            className="tone-focus inline-flex items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-accent-solid)] px-3 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-on-accent)]"
          >
            <RotateCcw
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
            {retryLabel}
          </button>
          {onGoHome && (
            <button
              type="button"
              onClick={() => {
                this.setState({ error: null });
                onGoHome();
              }}
              className="tone-focus inline-flex items-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
            >
              {homeLabel}
            </button>
          )}
        </div>
      </div>
    );

    return (
      <div className="mx-auto my-8 max-w-lg space-y-3">
        <Suspense fallback={minimalFallback}>
          <LazyToneStatusView
            status="500"
            code=""
            locale={locale}
            title={title}
            description={description}
            primaryAction={{
              label: retryLabel,
              onClick: this.handleReset,
              icon: (
                <RotateCcw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              ),
            }}
            secondaryAction={
              onGoHome
                ? {
                    label: homeLabel,
                    onClick: () => {
                      this.setState({ error: null });
                      onGoHome();
                    },
                  }
                : undefined
            }
          />
        </Suspense>

        <div className="space-y-2.5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
          {(() => {
            const copy = CRASH_FEEDBACK_COPY[locale === "zh" ? "zh" : "en"];
            if (noteSubmitted) {
              return (
                <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] text-[var(--tone-success)]">
                  <CheckCircle2
                    className="h-4 w-4 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{reportOffline ? copy.savedOffline : copy.sentOk}</span>
                </div>
              );
            }
            return (
              <>
                <p className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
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
                    className="tone-focus inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] disabled:opacity-60"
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
            );
          })()}
        </div>

        {errorDetail && (
          <Suspense fallback={null}>
            <LazyToneL2Disclosure
              variant="bordered"
              label={
                isZh
                  ? "查看脱敏技术详情与将发送的数据（供管理员排障）"
                  : "Redacted technical details & report payload"
              }
              copyValue={diagnosticText}
              copyLabel={isZh ? "复制脱敏诊断 JSON" : "Copy redacted JSON"}
              locale={locale}
            >
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {errorDetail}
              </pre>
            </LazyToneL2Disclosure>
          </Suspense>
        )}
      </div>
    );
  }
}
