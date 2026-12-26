import { type FormEvent, useCallback, useEffect, useState } from "react";

import { type HeadlessAgentRunItem, shellApi } from "@/api/shell";
import { classifyHumanError } from "@/lib/human-error";

export interface HeadlessAgentRunsPanelProps {
  spaceSlug?: string;
  locale?: string;
}

const ACTIVE_STATUSES = new Set(["queued", "pending", "running", "in_progress"]);

const HEADLESS_RUNS_COPY = Object.freeze({
  zh: {
    loadFailed: "暂时无法获取无头 Agent 运行记录。",
    createFailed: "创建 Agent 运行失败，请重试。",
    cancelFailed: "取消运行失败。",
    title: "无头 Agent 运行面板",
    subtitle: "直接调度与观测 /api/v1/agent/runs 内核任务。",
    refreshing: "刷新中…",
    refresh: "刷新",
    promptPlaceholder: "输入无头 Agent 任务指令…",
    promptLabel: "Agent 任务指令",
    starting: "启动中…",
    startRun: "启动运行",
    loadingList: "正在加载运行列表…",
    emptyList: "暂无运行记录，输入指令即可启动。",
    cancel: "取消",
  },
  en: {
    loadFailed: "Unable to load headless agent runs.",
    createFailed: "Failed to start agent run.",
    cancelFailed: "Failed to cancel agent run.",
    title: "Headless Agent Runs",
    subtitle: "Dispatch and inspect /api/v1/agent/runs directly on the bare kernel.",
    refreshing: "Refreshing…",
    refresh: "Refresh",
    promptPlaceholder: "Enter a headless agent run prompt…",
    promptLabel: "Agent run prompt",
    starting: "Starting…",
    startRun: "Start Run",
    loadingList: "Loading agent runs…",
    emptyList: "No agent runs yet. Submit a prompt above to start one.",
    cancel: "Cancel",
  },
});

function getHeadlessRunsCopy(locale: string) {
  return locale.toLowerCase().startsWith("zh") ? HEADLESS_RUNS_COPY.zh : HEADLESS_RUNS_COPY.en;
}

/**
 * Lightweight Layer-1/2 headless `/api/v1/agent/runs` control panel for minimal / bare-kernel
 * workspaces where L3 conversation or workflow views are not mounted.
 */
export function HeadlessAgentRunsPanel({
  spaceSlug = "",
  locale = "en",
}: HeadlessAgentRunsPanelProps) {
  const copy = getHeadlessRunsCopy(locale);
  const [runs, setRuns] = useState<HeadlessAgentRunItem[]>([]);
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadRuns = useCallback(
    async (signal?: AbortSignal) => {
      if (typeof window === "undefined") return;
      setLoading(true);
      setErrorMsg(null);
      try {
        const items = await shellApi.listAgentRuns(
          { space_slug: spaceSlug || undefined, limit: 20 },
          { signal },
        );
        if (!signal?.aborted) setRuns(items);
      } catch (err) {
        if (signal?.aborted) return;
        const desc = classifyHumanError(err);
        setErrorMsg(desc.technicalDetail || copy.loadFailed);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [copy.loadFailed, spaceSlug],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const controller = new AbortController();
    let active = true;
    void (async () => {
      try {
        const items = await shellApi.listAgentRuns(
          { space_slug: spaceSlug || undefined, limit: 20 },
          { signal: controller.signal },
        );
        if (active && !controller.signal.aborted) {
          setRuns(items);
          setErrorMsg(null);
        }
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        const desc = classifyHumanError(err);
        setErrorMsg(desc.technicalDetail || copy.loadFailed);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [copy.loadFailed, spaceSlug]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const created = await shellApi.createAgentRun({
        space_slug: spaceSlug || "org-all",
        prompt: trimmed,
        wait: false,
      });
      setPrompt("");
      setRuns((prev) => [created, ...prev.filter((r) => r.id !== created.id)]);
    } catch (err) {
      const desc = classifyHumanError(err);
      setErrorMsg(desc.technicalDetail || copy.createFailed);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (runId: string) => {
    try {
      await shellApi.cancelAgentRun(runId);
      setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, status: "cancelled" } : r)));
    } catch (err) {
      const desc = classifyHumanError(err);
      setErrorMsg(desc.technicalDetail || copy.cancelFailed);
    }
  };

  return (
    <section
      data-testid="headless-agent-runs-panel"
      className="mx-auto flex w-full max-w-4xl flex-col gap-4 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-5"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-[var(--tone-ink)]">{copy.title}</h2>
          <p className="text-xs text-[var(--tone-ink-secondary)]">{copy.subtitle}</p>
        </div>
        <button
          type="button"
          onClick={() => void loadRuns()}
          disabled={loading}
          className="tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] disabled:opacity-50"
        >
          {loading ? copy.refreshing : copy.refresh}
        </button>
      </header>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-wrap gap-2">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={copy.promptPlaceholder}
          aria-label={copy.promptLabel}
          className="tone-focus min-w-0 flex-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-3 py-1.5 text-base text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)] focus:border-[var(--tone-accent)] sm:text-xs"
        />
        <button
          type="submit"
          disabled={submitting || !prompt.trim()}
          className="tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent)] bg-[var(--tone-accent-solid)] px-3.5 py-1.5 text-xs font-medium text-[var(--tone-ink-on-accent)] hover:bg-[var(--tone-accent-solid-hover)] disabled:opacity-50"
        >
          {submitting ? copy.starting : copy.startRun}
        </button>
      </form>

      {errorMsg ? (
        <div role="alert" className="text-xs text-[var(--tone-danger-ink)]">
          {errorMsg}
        </div>
      ) : null}

      {runs.length === 0 ? (
        <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-4 py-6 text-center text-xs text-[var(--tone-ink-secondary)]">
          {loading ? copy.loadingList : copy.emptyList}
        </div>
      ) : (
        <ul className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]">
          {runs.map((run) => {
            const statusText = run.status ?? "queued";
            const isActive = ACTIVE_STATUSES.has(statusText.toLowerCase());
            return (
              <li
                key={run.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="truncate font-medium text-[var(--tone-ink)]">
                    {run.prompt || run.summary || run.id}
                  </div>
                  <div className="tone-tabular text-[var(--tone-ink-muted)]">
                    {run.id}
                    {run.created_at ? ` · ${run.created_at}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-2 py-0.5 text-xs text-[var(--tone-ink-secondary)]">
                    {statusText}
                  </span>
                  {isActive ? (
                    <button
                      type="button"
                      onClick={() => void handleCancel(run.id)}
                      className="tone-focus cursor-pointer rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-danger-ink)]"
                    >
                      {copy.cancel}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
