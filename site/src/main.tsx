import { Component, type ErrorInfo, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";

interface AppErrorBoundaryState {
  hasError: boolean;
  isChunkError: boolean;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { hasError: false, isChunkError: false };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    const message = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? "");
    const isChunkError =
      /ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed/i.test(
        message,
      );
    return { hasError: true, isChunkError };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Error boundary captures render/chunk failures calmly without crashing the shell.
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isZh =
      typeof document !== "undefined" &&
      document.documentElement.lang.toLowerCase().startsWith("zh");

    return (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--tone-bg)] px-5 py-16 text-[var(--tone-ink)]">
        <div className="tone-card w-full max-w-[460px] p-6 sm:p-8">
          <p className="font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
            {this.state.isChunkError
              ? isZh
                ? "版本已更新"
                : "Update available"
              : isZh
                ? "页面渲染异常"
                : "Something went wrong"}
          </p>
          <h1 className="mt-2 text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
            {this.state.isChunkError
              ? isZh
                ? "检测到站点刚发布新版本"
                : "A newer version of FDBase is live"
              : isZh
                ? "当前页面未能正常加载"
                : "This page could not be rendered"}
          </h1>
          <p className="mt-2.5 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
            {this.state.isChunkError
              ? isZh
                ? "刷新页面即可获取最新资源，你的本地设置不会丢失。"
                : "Reload the page to fetch the latest assets. Your local preferences remain intact."
              : isZh
                ? "请刷新页面重试，或返回首页继续浏览。"
                : "Reload to try again, or return to the home page."}
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-10 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-4 text-[14px] font-medium text-[var(--tone-ink-on-primary)] hover:bg-[var(--tone-primary-hover)]"
            >
              {isZh ? "刷新页面" : "Reload page"}
            </button>
            <a
              href="/"
              className="tone-focus tone-pressable tone-touch-target inline-flex h-10 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 text-[14px] font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
            >
              {isZh ? "返回首页" : "Back to home"}
            </a>
          </div>
        </div>
      </div>
    );
  }
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </StrictMode>,
  );
}
