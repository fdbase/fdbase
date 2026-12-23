import {
  CircleDot,
  Code2,
  GitBranch,
  History,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { EcosystemLogo } from "@/components/ProviderLogo";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneBanner } from "@/components/ui/banner";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import { SpacesVaultIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { apiData, type GitFileBlob, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import type { GitIssue, GitProvider, GitRepository, GitSyncRun } from "@/types";

interface SpacesGitTabProps {
  spaceSlug: string;
  onCountChange?: (count: number) => void;
  onNavigateUri?: FdbNavigateHandler;
}

function gitStatusTone(status?: string): ToneBadgeTone {
  if (status === "synced" || status === "ready" || status === "active") return "success";
  if (status === "syncing") return "info";
  if (status === "error" || status === "failed") return "destructive";
  return "neutral";
}

function resolveGitLogoKey(repo: Pick<GitRepository, "provider" | "remote_url">): string {
  const hint = `${repo.provider} ${repo.remote_url}`.toLowerCase();
  if (hint.includes("gitlab")) return "gitlab";
  if (hint.includes("gitea") || hint.includes("forgejo")) return "gitea";
  if (hint.includes("github")) return "github";
  return repo.provider || "gitea";
}

function gitStatusLabelKey(status?: string): TranslationKey {
  if (status === "synced" || status === "ready" || status === "active") {
    return "vault.git.status.synced";
  }
  if (status === "syncing") return "vault.git.status.syncing";
  if (status === "error" || status === "failed") return "vault.git.status.error";
  return "vault.git.status.pending";
}

export function SpacesGitTab({ spaceSlug, onCountChange, onNavigateUri }: SpacesGitTabProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  const [repos, setRepos] = useState<GitRepository[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [syncingRepoId, setSyncingRepoId] = useState<string | null>(null);
  const [lastFailedSyncRepo, setLastFailedSyncRepo] = useState<GitRepository | null>(null);
  const [pendingUnbindRepo, setPendingUnbindRepo] = useState<GitRepository | null>(null);
  const [unbindingRepo, setUnbindingRepo] = useState(false);

  // Bind dialog
  const [bindOpen, setBindOpen] = useState(false);
  const [bindingRepo, setBindingRepo] = useState(false);
  const [bindError, setBindError] = useState<string | null>(null);
  const [repoName, setRepoName] = useState("");
  const [repoSlug, setRepoSlug] = useState("");
  const [repoProvider, setRepoProvider] = useState<GitProvider>("github");
  const [repoRemoteUrl, setRepoRemoteUrl] = useState("");
  const [repoDefaultRef, setRepoDefaultRef] = useState("main");
  const [repoAuthToken, setRepoAuthToken] = useState("");
  const [repoPathFilters, setRepoPathFilters] = useState("");
  const [repoAllowLan, setRepoAllowLan] = useState(false);

  // Issues sheet
  const [issuesRepo, setIssuesRepo] = useState<GitRepository | null>(null);
  const [issuesList, setIssuesList] = useState<GitIssue[]>([]);
  const [loadingIssues, setLoadingIssues] = useState(false);
  const [issuesError, setIssuesError] = useState<string | null>(null);

  // Sync runs sheet
  const [runsRepo, setRunsRepo] = useState<GitRepository | null>(null);
  const [syncRuns, setSyncRuns] = useState<GitSyncRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);

  // Code blob viewer sheet
  const [codeRepo, setCodeRepo] = useState<GitRepository | null>(null);
  const [blobPath, setBlobPath] = useState("README.md");
  const [blobRef, setBlobRef] = useState("main");
  const [blobData, setBlobData] = useState<GitFileBlob | null>(null);
  const [loadingBlob, setLoadingBlob] = useState(false);
  const [blobError, setBlobError] = useState<string | null>(null);
  const [repoFileSearch, setRepoFileSearch] = useState("");
  const [searchingRepoFiles, setSearchingRepoFiles] = useState(false);
  const [indexedRepoFiles, setIndexedRepoFiles] = useState<Array<{ path: string; ref: string }>>(
    [],
  );
  const [recentBlobPaths, setRecentBlobPaths] = useState<string[]>([]);

  const loading = loadedKey !== `${spaceSlug}:${refreshTick}`;

  const reload = useCallback(() => {
    setRefreshTick((tick) => tick + 1);
  }, []);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    let active = true;
    const key = `${spaceSlug}:${refreshTick}`;
    api
      .listGitRepositories(spaceSlug)
      .then((list) => {
        if (!active) return;
        setRepos(list);
        setError(null);
        onCountChange?.(list.length);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setRepos([]);
        setError(formatHumanError(err, tRef.current, "vault.git.syncFailed").message);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [onCountChange, refreshTick, spaceSlug]);

  const gitProviderOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "github", label: "GitHub" },
      { value: "gitlab", label: "GitLab" },
      { value: "gitee", label: "Gitee" },
      { value: "generic", label: "Self-Hosted Git" },
    ],
    [],
  );

  async function handleBindRepo() {
    if (bindingRepo) return;
    const name = repoName.trim();
    const remoteUrl = repoRemoteUrl.trim();
    if (!name || !remoteUrl) {
      setBindError(t("vault.git.dialog.requiredError"));
      return;
    }
    const pathFilters = repoPathFilters
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    setBindingRepo(true);
    setBindError(null);
    try {
      const defaultRef = repoDefaultRef.trim() || "main";
      const token = repoAuthToken.trim() || undefined;
      const created = await api.bindGitRepository(spaceSlug, {
        name,
        slug: repoSlug.trim() || undefined,
        provider: repoProvider,
        remote_url: remoteUrl,
        default_ref: defaultRef,
        tracked_refs: [defaultRef],
        auth_token: token,
        auth_secret: token,
        allow_lan: repoAllowLan,
        path_filters: pathFilters.length > 0 ? { include: pathFilters, exclude: [] } : undefined,
      });
      setRepos((prev) => {
        const next = [created, ...prev];
        onCountChange?.(next.length);
        return next;
      });
      setBindOpen(false);
      setRepoName("");
      setRepoSlug("");
      setRepoRemoteUrl("");
      setRepoDefaultRef("main");
      setRepoAuthToken("");
      setRepoPathFilters("");
      setRepoAllowLan(false);
      toneToast.success(t("vault.git.boundToast", { name: created.name }));
    } catch (err) {
      setBindError(formatHumanError(err, t, "vault.git.syncFailed").message);
    } finally {
      setBindingRepo(false);
    }
  }

  async function handleSyncRepo(repo: GitRepository) {
    if (syncingRepoId) return;
    setSyncingRepoId(repo.id);
    setLastFailedSyncRepo(null);
    setError(null);
    try {
      const run = await api.syncGitRepository(repo.id);
      reload();
      toneToast.success(
        t("vault.git.syncSuccess", {
          files: run.files_indexed ?? 0,
          chunks: run.chunks_written ?? 0,
        }),
      );
    } catch (err) {
      setLastFailedSyncRepo(repo);
      setError(formatHumanError(err, t, "vault.git.syncFailed").message);
    } finally {
      setSyncingRepoId(null);
    }
  }

  async function handleConfirmUnbind() {
    if (!pendingUnbindRepo || unbindingRepo) return;
    const target = pendingUnbindRepo;
    setUnbindingRepo(true);
    setError(null);
    try {
      await api.deleteGitRepository(target.id);
      setRepos((prev) => {
        const next = prev.filter((r) => r.id !== target.id);
        onCountChange?.(next.length);
        return next;
      });
      setPendingUnbindRepo(null);
      toneToast.success(t("vault.git.unboundToast", { name: target.name }));
    } catch (err) {
      setError(formatHumanError(err, t, "vault.deleteFailed").message);
    } finally {
      setUnbindingRepo(false);
    }
  }

  async function openRepoIssues(repo: GitRepository) {
    setIssuesRepo(repo);
    setIssuesList([]);
    setIssuesError(null);
    setLoadingIssues(true);
    try {
      const list = await api.listGitRepositoryIssues(repo.id);
      setIssuesList(list);
    } catch (err) {
      setIssuesError(formatHumanError(err, t, "vault.git.syncFailed").message);
    } finally {
      setLoadingIssues(false);
    }
  }

  async function openRepoSyncRuns(repo: GitRepository) {
    setRunsRepo(repo);
    setSyncRuns([]);
    setRunsError(null);
    setLoadingRuns(true);
    try {
      const list = await apiData.listGitSyncRuns(repo.id);
      setSyncRuns(list);
    } catch (err) {
      setSyncRuns([]);
      setRunsError(formatHumanError(err, t, "vault.git.syncFailed").message);
    } finally {
      setLoadingRuns(false);
    }
  }

  async function fetchBlob(repo: GitRepository, path: string, ref: string) {
    const cleanPath = path.trim();
    if (!cleanPath) return;
    setLoadingBlob(true);
    setBlobError(null);
    try {
      const res = await apiData.readGitBlob(repo.id, cleanPath, ref.trim() || undefined);
      setBlobData(res);
      setRecentBlobPaths((prev) => [cleanPath, ...prev.filter((p) => p !== cleanPath)].slice(0, 6));
    } catch (err) {
      setBlobData(null);
      setBlobError(formatHumanError(err, t, "vault.readFileFailed").message);
    } finally {
      setLoadingBlob(false);
    }
  }

  async function searchIndexedRepoFiles(repo: GitRepository, query: string) {
    const q = query.trim();
    if (!q) {
      setIndexedRepoFiles([]);
      return;
    }
    setSearchingRepoFiles(true);
    try {
      const hits = await api.searchSpaceKB(spaceSlug, q, 20);
      const seen = new Set<string>();
      const matched: Array<{ path: string; ref: string }> = [];
      for (const hit of hits) {
        const uri = hit.source_uri ?? "";
        const m = uri.match(/\/ext:git-kb\/code\/([^@]+)@([^:]+):(.+)$/);
        if (!m) continue;
        const [, repoId, hitRef, hitPath] = m;
        if (repoId !== repo.id) continue;
        const decodedPath = (() => {
          try {
            return decodeURIComponent(hitPath);
          } catch {
            return hitPath;
          }
        })();
        if (seen.has(decodedPath)) continue;
        seen.add(decodedPath);
        matched.push({ path: decodedPath, ref: hitRef || repo.default_ref || "main" });
      }
      setIndexedRepoFiles(matched.slice(0, 12));
    } catch {
      setIndexedRepoFiles([]);
    } finally {
      setSearchingRepoFiles(false);
    }
  }

  function openCodeViewer(repo: GitRepository) {
    const defaultRef = repo.default_ref || "main";
    setCodeRepo(repo);
    setBlobPath("README.md");
    setBlobRef(defaultRef);
    setBlobData(null);
    setBlobError(null);
    setRepoFileSearch("");
    setIndexedRepoFiles([]);
    void fetchBlob(repo, "README.md", defaultRef);
  }

  const quickPickPaths = useMemo(() => {
    const base = ["README.md", "package.json", "go.mod", "Makefile", "AGENTS.md"];
    const fromFilters = (codeRepo?.path_filters?.include ?? []).filter(
      (p) => p && !p.includes("*"),
    );
    const merged = [...recentBlobPaths, ...fromFilters, ...base];
    return Array.from(new Set(merged)).slice(0, 8);
  }, [codeRepo, recentBlobPaths]);

  const failedRepos = useMemo(
    () =>
      repos.filter((r) => r.status === "error" || r.status === "failed" || Boolean(r.last_error)),
    [repos],
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-end gap-2">
        <ToneButton
          variant={!loading && repos.length === 0 ? "secondary" : "primary"}
          size="sm"
          onClick={() => {
            setBindError(null);
            setBindOpen(true);
          }}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("vault.git.bindBtn")}
        </ToneButton>
        <ToneButton
          variant="ghost"
          size="icon-sm"
          loading={loading}
          onClick={reload}
          aria-label={t("common.refresh")}
          className="tone-touch-target"
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </div>

      {error && (
        <ToneBanner
          tone="destructive"
          dismissible
          locale={toneLocale}
          onDismiss={() => {
            setLastFailedSyncRepo(null);
            setError(null);
          }}
          action={
            lastFailedSyncRepo ? (
              <ToneButton
                variant="secondary"
                size="xs"
                loading={syncingRepoId === lastFailedSyncRepo.id}
                onClick={() => void handleSyncRepo(lastFailedSyncRepo)}
              >
                {t("vault.git.syncNow")}
              </ToneButton>
            ) : (
              <ToneButton variant="secondary" size="xs" onClick={reload}>
                {t("common.refresh")}
              </ToneButton>
            )
          }
        >
          {error}
        </ToneBanner>
      )}

      {!error && failedRepos.length > 0 && (
        <ToneBanner
          tone="warning"
          title={t("vault.git.status.error")}
          locale={toneLocale}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              loading={syncingRepoId === failedRepos[0].id}
              disabled={Boolean(syncingRepoId)}
              onClick={() => void handleSyncRepo(failedRepos[0])}
            >
              {t("vault.git.syncNow")}
            </ToneButton>
          }
        >
          {failedRepos[0].name}
          {failedRepos[0].last_error ? ` · ${failedRepos[0].last_error}` : ""}
        </ToneBanner>
      )}

      {loading && repos.length === 0 ? (
        <div className="py-4">
          <ToneSkeleton variant="text" lines={4} />
        </div>
      ) : repos.length === 0 ? (
        <div className="py-6">
          <ToneEmptyState
            compact
            illustration={<SpacesVaultIllustration size="md" animated />}
            title={t("vault.git.emptyTitle")}
            description={t("vault.git.emptyDesc")}
            action={
              <ToneButton
                variant="primary"
                size="sm"
                onClick={() => {
                  setBindError(null);
                  setBindOpen(true);
                }}
              >
                <GitBranch
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("vault.git.bindBtn")}
              </ToneButton>
            }
          />
        </div>
      ) : (
        <ToneCard radius="lg" className="p-4">
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="divide-y divide-[var(--tone-border-subtle)]"
          >
            {repos.map((repo, idx) => {
              const isSyncing = syncingRepoId === repo.id;
              return (
                <ToneAnimatedItem
                  key={repo.id}
                  staggerIndex={idx}
                  className="flex flex-col gap-3 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <EcosystemLogo
                        tool={resolveGitLogoKey(repo)}
                        name={repo.provider || repo.name}
                        size={18}
                        variant="duotone"
                      />
                      <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                        {repo.name}
                      </span>
                      <ToneBadge tone={gitStatusTone(repo.status)}>
                        {t(gitStatusLabelKey(repo.status))}
                      </ToneBadge>
                      <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {repo.provider}
                        {repo.default_ref ? ` · ${repo.default_ref}` : ""}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {repo.remote_url}
                    </div>
                    {repo.last_error && (
                      <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-danger-ink)]">
                        {repo.last_error}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={isSyncing}
                      disabled={Boolean(syncingRepoId)}
                      onClick={() => void handleSyncRepo(repo)}
                    >
                      <RefreshCw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isSyncing ? t("vault.git.syncing") : t("vault.git.syncNow")}
                    </ToneButton>
                    <ToneButton variant="secondary" size="xs" onClick={() => openCodeViewer(repo)}>
                      <Code2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {td("vault.ext.browseCode")}
                    </ToneButton>
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => void openRepoIssues(repo)}
                    >
                      <CircleDot
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("vault.git.viewIssues")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={td("vault.ext.syncHistory")}
                      className="tone-touch-target"
                      onClick={() => void openRepoSyncRuns(repo)}
                    >
                      <History
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("vault.git.unbind")}
                      onClick={() => setPendingUnbindRepo(repo)}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        </ToneCard>
      )}

      {/* Bind Repo Dialog */}
      <ToneDialog
        open={bindOpen}
        onClose={() => {
          if (!bindingRepo) setBindOpen(false);
        }}
        closeDisabled={bindingRepo}
        title={t("vault.git.dialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={bindingRepo}
              onClick={() => setBindOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={bindingRepo}
              onClick={() => void handleBindRepo()}
            >
              {t("vault.git.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {bindError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "绑定仓库失败" : "Could not bind repository"}
              dismissible
              onDismiss={() => setBindError(null)}
            >
              {bindError}
            </ToneAlert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="git-repo-name" required>
                {t("vault.git.dialog.name")}
              </ToneLabel>
              <ToneInput
                id="git-repo-name"
                value={repoName}
                onChange={(e) => setRepoName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                    e.preventDefault();
                    void handleBindRepo();
                  }
                }}
                placeholder={t("vault.git.dialog.namePlaceholder")}
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="git-repo-provider">{t("vault.git.dialog.provider")}</ToneLabel>
              <ToneSelect
                id="git-repo-provider"
                value={repoProvider}
                onValueChange={(v) => setRepoProvider(v as GitProvider)}
                options={gitProviderOptions}
                aria-label={t("vault.git.dialog.provider")}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="git-repo-url" required>
              {t("vault.git.dialog.remoteUrl")}
            </ToneLabel>
            <ToneInput
              id="git-repo-url"
              value={repoRemoteUrl}
              onChange={(e) => setRepoRemoteUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                  e.preventDefault();
                  void handleBindRepo();
                }
              }}
              placeholder={t("vault.git.dialog.remoteUrlPlaceholder")}
              className="font-mono"
            />
          </div>

          <ToneCollapsible
            trigger={
              <span className="flex items-center justify-between gap-2 text-[var(--tone-ink-secondary)]">
                <span>
                  {t("setup.provider.advanced")} · {t("vault.git.dialog.authToken")} /{" "}
                  {t("vault.git.dialog.defaultRef")}
                </span>
                <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {repoDefaultRef || "main"}
                </span>
              </span>
            }
            className="border-t border-[var(--tone-border-subtle)] pt-2"
          >
            <div className="space-y-3 pt-2">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="git-repo-ref">{t("vault.git.dialog.defaultRef")}</ToneLabel>
                  <ToneInput
                    id="git-repo-ref"
                    value={repoDefaultRef}
                    onChange={(e) => setRepoDefaultRef(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                        e.preventDefault();
                        void handleBindRepo();
                      }
                    }}
                    placeholder="main"
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="git-repo-slug" optionalLabel={t("common.optional")}>
                    {t("vault.git.dialog.slug")}
                  </ToneLabel>
                  <ToneInput
                    id="git-repo-slug"
                    value={repoSlug}
                    onChange={(e) => setRepoSlug(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                        e.preventDefault();
                        void handleBindRepo();
                      }
                    }}
                    placeholder={t("vault.git.dialog.slugPlaceholder")}
                    className="font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <ToneLabel htmlFor="git-repo-token" optionalLabel={t("common.optional")}>
                  {t("vault.git.dialog.authToken")}
                </ToneLabel>
                <ToneInput
                  id="git-repo-token"
                  type="password"
                  togglePassword
                  value={repoAuthToken}
                  onChange={(e) => setRepoAuthToken(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                      e.preventDefault();
                      void handleBindRepo();
                    }
                  }}
                  placeholder="ghp_..."
                  className="font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel htmlFor="git-repo-paths" optionalLabel={t("common.optional")}>
                  {t("vault.git.dialog.pathFilters")}
                </ToneLabel>
                <ToneInput
                  id="git-repo-paths"
                  value={repoPathFilters}
                  onChange={(e) => setRepoPathFilters(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                      e.preventDefault();
                      void handleBindRepo();
                    }
                  }}
                  placeholder={t("vault.git.dialog.pathFiltersPlaceholder")}
                  className="font-mono"
                />
              </div>

              <ToneSwitch
                checked={repoAllowLan}
                onCheckedChange={setRepoAllowLan}
                label={t("vault.git.dialog.allowLan")}
                locale={toneLocale}
              />
            </div>
          </ToneCollapsible>
        </div>
      </ToneDialog>

      {/* Issues Drawer */}
      <ToneSheet
        open={issuesRepo !== null}
        onClose={() => setIssuesRepo(null)}
        side="right"
        title={issuesRepo ? t("vault.git.issuesTitle", { name: issuesRepo.name }) : ""}
        locale={toneLocale}
      >
        <div className="space-y-3">
          {issuesError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "Issues 加载失败" : "Could not load issues"}
              action={
                issuesRepo ? (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={loadingIssues}
                    onClick={() => void openRepoIssues(issuesRepo)}
                  >
                    {t("common.refresh")}
                  </ToneButton>
                ) : undefined
              }
            >
              {issuesError}
            </ToneAlert>
          )}
          {loadingIssues ? (
            <div className="py-4">
              <ToneSkeleton variant="text" lines={4} />
            </div>
          ) : issuesList.length === 0 ? (
            <ToneEmptyState compact illustration="empty" title={t("vault.git.issuesEmpty")} />
          ) : (
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {issuesList.map((issue) => (
                <div key={issue.id} className="space-y-1.5 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <ToneBadge tone={issue.state === "closed" ? "neutral" : "success"}>
                      {issue.state === "closed"
                        ? t("vault.git.issueClosed")
                        : t("vault.git.issueOpen")}
                    </ToneBadge>
                    <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      #{issue.number}
                    </span>
                    <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                      {issue.title}
                    </span>
                  </div>
                  {issue.body && (
                    <p className="tn-prose-cjk line-clamp-3 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                      {issue.body}
                    </p>
                  )}
                  {issue.source_uri && onNavigateUri && issue.source_uri.startsWith("fdb://") && (
                    <ToneButton
                      variant="link"
                      size="xs"
                      className="h-auto px-0 py-0 font-mono text-[length:var(--tone-text-xs)]"
                      onClick={() => onNavigateUri(issue.source_uri!)}
                    >
                      {issue.source_uri}
                    </ToneButton>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </ToneSheet>

      {/* Sync Runs Drawer */}
      <ToneSheet
        open={runsRepo !== null}
        onClose={() => setRunsRepo(null)}
        side="right"
        title={runsRepo ? `${td("vault.ext.syncHistory")} · ${runsRepo.name}` : ""}
        locale={toneLocale}
      >
        {loadingRuns ? (
          <div className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : runsError ? (
          <ToneAlert
            tone="destructive"
            title={toneLocale === "zh" ? "同步记录加载失败" : "Could not load sync history"}
            action={
              runsRepo ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => void openRepoSyncRuns(runsRepo)}
                >
                  {t("common.refresh")}
                </ToneButton>
              ) : undefined
            }
          >
            {runsError}
          </ToneAlert>
        ) : syncRuns.length === 0 ? (
          <ToneEmptyState compact illustration="empty" title={td("vault.ext.syncHistoryEmpty")} />
        ) : (
          <ToneTimeline
            items={syncRuns.map((run, idx): ToneTimelineItem => ({
              id: run.id ?? `git-run-${idx}`,
              title: t("vault.git.syncRunSummary", {
                files: run.files_indexed ?? 0,
                chunks: run.chunks_written ?? 0,
              }),
              time: "",
              badge: (
                <ToneBadge tone={gitStatusTone(run.status)}>
                  {t(gitStatusLabelKey(run.status))}
                </ToneBadge>
              ),
              tone:
                run.status === "synced" || run.status === "ready" || run.status === "active"
                  ? "success"
                  : run.status === "error" || run.status === "failed"
                    ? "danger"
                    : "neutral",
              detail: run.error || undefined,
            }))}
          />
        )}
      </ToneSheet>

      {/* Read-Only Git Code Viewer Drawer */}
      <ToneSheet
        open={codeRepo !== null}
        onClose={() => setCodeRepo(null)}
        side="right"
        title={codeRepo ? `${td("vault.ext.codeViewerTitle")} · ${codeRepo.name}` : ""}
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-2xl"
      >
        {codeRepo && (
          <div className="min-w-0 max-w-full space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1 basis-[150px]">
                <ToneInput
                  size="sm"
                  value={blobPath}
                  onChange={(e) => setBlobPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                      e.preventDefault();
                      void fetchBlob(codeRepo, blobPath, blobRef);
                    }
                  }}
                  placeholder={td("vault.ext.codePathPlaceholder")}
                  aria-label={td("vault.ext.codePathPlaceholder")}
                  className="font-mono"
                />
              </div>
              <div className="w-28">
                <ToneInput
                  size="sm"
                  value={blobRef}
                  onChange={(e) => setBlobRef(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                      e.preventDefault();
                      void fetchBlob(codeRepo, blobPath, blobRef);
                    }
                  }}
                  placeholder={td("vault.ext.codeRefPlaceholder")}
                  aria-label={td("vault.ext.codeRefPlaceholder")}
                  className="font-mono"
                />
              </div>
              <ToneButton
                variant="primary"
                size="sm"
                loading={loadingBlob}
                disabled={!blobPath.trim()}
                onClick={() => void fetchBlob(codeRepo, blobPath, blobRef)}
              >
                {td("vault.ext.loadBlob")}
              </ToneButton>
            </div>

            {/* Quick-pick common/recent paths & KB search for indexed repo files */}
            <div className="space-y-2 border-b border-[var(--tone-border-subtle)] pb-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {td("vault.ext.quickPickFiles")}:
                </span>
                {quickPickPaths.map((p) => (
                  <ToneButton
                    key={p}
                    variant={blobPath === p ? "secondary" : "ghost"}
                    size="xs"
                    className="font-mono"
                    onClick={() => {
                      setBlobPath(p);
                      void fetchBlob(codeRepo, p, blobRef);
                    }}
                  >
                    {p}
                  </ToneButton>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <ToneInput
                    size="sm"
                    value={repoFileSearch}
                    onChange={(e) => setRepoFileSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                        e.preventDefault();
                        void searchIndexedRepoFiles(codeRepo, repoFileSearch);
                      }
                    }}
                    placeholder={td("vault.ext.searchRepoFilesPlaceholder")}
                    aria-label={td("vault.ext.searchRepoFilesPlaceholder")}
                  />
                </div>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  loading={searchingRepoFiles}
                  disabled={!repoFileSearch.trim()}
                  onClick={() => void searchIndexedRepoFiles(codeRepo, repoFileSearch)}
                >
                  {td("vault.ext.searchBtn")}
                </ToneButton>
              </div>

              {indexedRepoFiles.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {indexedRepoFiles.map((item) => (
                    <ToneButton
                      key={item.path}
                      variant={blobPath === item.path ? "secondary" : "ghost"}
                      size="xs"
                      className="font-mono"
                      onClick={() => {
                        setBlobPath(item.path);
                        setBlobRef(item.ref);
                        void fetchBlob(codeRepo, item.path, item.ref);
                      }}
                    >
                      {item.path}
                    </ToneButton>
                  ))}
                </div>
              )}
            </div>

            {blobError && (
              <ToneAlert
                tone="destructive"
                title={toneLocale === "zh" ? "文件加载失败" : "Could not load file"}
                action={
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={loadingBlob}
                    onClick={() => void fetchBlob(codeRepo, blobPath, blobRef)}
                  >
                    {td("vault.ext.loadBlob")}
                  </ToneButton>
                }
              >
                {blobError}
              </ToneAlert>
            )}

            {loadingBlob ? (
              <div className="py-4">
                <ToneSkeleton variant="text" lines={8} />
              </div>
            ) : blobData ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {blobData.path}
                    </span>
                    {blobData.language && <ToneBadge tone="neutral">{blobData.language}</ToneBadge>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!blobData.is_binary && (
                      <ToneCopyButton value={blobData.content} variant="ghost" size="xs" />
                    )}
                    {onNavigateUri && blobData.source_uri && (
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        onClick={() => {
                          setCodeRepo(null);
                          const prompt = td("vault.ext.askAiCodePrompt", {
                            uri: blobData.source_uri,
                          });
                          onNavigateUri(
                            `fdb://${encodeURIComponent(spaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                          );
                        }}
                      >
                        <MessageSquarePlus
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {td("vault.ext.askAiFile")}
                      </ToneButton>
                    )}
                  </div>
                </div>

                {blobData.is_binary ? (
                  <ToneAlert
                    tone="warning"
                    title={toneLocale === "zh" ? "二进制文件" : "Binary file"}
                  >
                    {td("vault.ext.binaryBlobNotice")}
                  </ToneAlert>
                ) : (
                  <ToneCodeBlock
                    code={blobData.content}
                    title={blobData.path}
                    showLineNumbers
                    maxHeight={520}
                    locale={toneLocale}
                  />
                )}
              </div>
            ) : null}
          </div>
        )}
      </ToneSheet>

      <ToneConfirmDialog
        open={pendingUnbindRepo !== null}
        onClose={() => {
          if (!unbindingRepo) setPendingUnbindRepo(null);
        }}
        onConfirm={() => void handleConfirmUnbind()}
        title={t("vault.git.unbindTitle")}
        message={
          pendingUnbindRepo
            ? t("vault.git.unbindConfirm", { name: pendingUnbindRepo.name })
            : undefined
        }
        confirmLabel={t("vault.git.unbind")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={unbindingRepo}
        locale={toneLocale}
      />
    </div>
  );
}
