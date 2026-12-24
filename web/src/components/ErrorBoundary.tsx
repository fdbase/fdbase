import { RotateCcw } from "lucide-react";
import { Component, Suspense, lazy, type ErrorInfo, type ReactNode } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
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
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, prevResetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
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
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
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
    const errorDetail = [error.name, error.message].filter(Boolean).join(": ") || String(error);
    const diagnosticText = error.stack ? `${errorDetail}\n\n${error.stack}` : errorDetail;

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
        {errorDetail && (
          <Suspense fallback={null}>
            <LazyToneL2Disclosure
              variant="bordered"
              label={
                isZh ? "查看技术详情（供管理员排障）" : "Technical details (for troubleshooting)"
              }
              copyValue={diagnosticText}
              copyLabel={isZh ? "复制诊断信息" : "Copy diagnostics"}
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
