import { RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneStatusView } from "@/components/ui/status-view";
import type { ToneLocale } from "@/lib/tone-format";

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
      title = isZh ? "当前视图渲染遇到异常" : "Something went wrong",
      description,
      retryLabel = isZh ? "重新加载" : "Reload view",
      homeLabel = isZh ? "返回 AI 指挥中心" : "Back to AI Hub",
      locale,
      onGoHome,
    } = this.props;
    const errorDetail = error.message || String(error);

    return (
      <div role="alert" className="mx-auto my-8 max-w-lg">
        <ToneStatusView
          status="500"
          code=""
          locale={locale}
          title={title}
          description={description ?? errorDetail}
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
        {description && errorDetail && (
          <p
            title={errorDetail}
            className="mt-2 line-clamp-3 break-words px-4 text-center font-mono text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
          >
            {errorDetail}
          </p>
        )}
      </div>
    );
  }
}
