import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Globe,
  Lock,
  Menu,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  Component,
  type ErrorInfo,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { FdbaseMark } from "@/components/FdbaseMark";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneLocaleSwitcher } from "@/components/ui/locale-switcher";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import {
  apiKbPortal,
  PortalApiError,
  type PortalSearchHit,
  type PortalTreeNode,
  type PublicPortalDocResponse,
  type PublicPortalMeta,
} from "@/lib/api-kb-portal";
import { createAbortRegistry, isAbortError } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown, stripLeadingDuplicateHeading } from "@/lib/markdown";
import { parsePortalDocParamFromHash } from "@/lib/portal-route";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  collectPortalDirPaths,
  findFirstPortalDocPath,
  formatPortalTimestamp,
  parsePortalInternalDocHref,
} from "./portal-helpers";

export interface PublicPortalViewProps {
  token: string;
}

interface PortalErrorBoundaryProps {
  fallbackTitle: string;
  fallbackDesc: string;
  retryLabel: string;
  children: ReactNode;
}

interface PortalErrorBoundaryState {
  hasError: boolean;
}

/**
 * Hard-locked copyright footer required by DECISIONS #25 and ADR-0007 §4.7.
 * Accepts zero visibility/hide props and renders unconditionally on every public portal screen.
 */
function PortalPoweredByFooter() {
  return (
    <footer
      data-slot="portal-powered-by"
      className="mt-auto border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg)] px-4 py-4"
    >
      <div className="mx-auto flex max-w-6xl items-center justify-center">
        <a
          href="https://fdbase.com"
          target="_blank"
          rel="noopener noreferrer"
          className="tone-focus inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-2 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:text-[var(--tone-ink)]"
        >
          <FdbaseMark size={14} />
          <span>Powered by FDBase</span>
        </a>
      </div>
    </footer>
  );
}

class PublicPortalErrorBoundary extends Component<
  PortalErrorBoundaryProps,
  PortalErrorBoundaryState
> {
  state: PortalErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PortalErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_err: Error, _info: ErrorInfo) {
    // Isolated public portal error boundary.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)]">
          <main className="flex flex-1 items-center justify-center px-4 py-10">
            <ToneCard radius="lg" className="w-full max-w-md p-6">
              <ToneEmptyState
                icon={
                  <AlertTriangle
                    className="h-8 w-8 text-[var(--tone-danger-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                title={this.props.fallbackTitle}
                description={this.props.fallbackDesc}
                action={
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    onClick={() => this.setState({ hasError: false })}
                  >
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {this.props.retryLabel}
                  </ToneButton>
                }
              />
            </ToneCard>
          </main>
          <PortalPoweredByFooter />
        </div>
      );
    }
    return this.props.children;
  }
}

interface PortalTocListProps {
  nodes: ReadonlyArray<PortalTreeNode>;
  activePath: string | null;
  expandedDirs: ReadonlySet<string>;
  depth?: number;
  onToggleDir: (dirPath: string) => void;
  onSelectDoc: (docPath: string) => void;
}

function PortalTocList({
  nodes,
  activePath,
  expandedDirs,
  depth = 0,
  onToggleDir,
  onSelectDoc,
}: PortalTocListProps) {
  return (
    <ul
      className={toneCn(
        "space-y-0.5",
        depth > 0 && "ml-3 border-l border-[var(--tone-border-subtle)] pl-2",
      )}
    >
      {nodes.map((node) => {
        if (node.is_dir) {
          const isOpen = expandedDirs.has(node.path);
          return (
            <li key={`dir:${node.path}`}>
              <button
                type="button"
                onClick={() => onToggleDir(node.path)}
                aria-expanded={isOpen}
                className="tone-focus flex w-full cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-2 py-1.5 text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                {isOpen ? (
                  <ChevronDown
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : (
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
                <Folder
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="min-w-0 truncate">{node.title || node.name}</span>
              </button>
              {isOpen && node.children && node.children.length > 0 && (
                <PortalTocList
                  nodes={node.children}
                  activePath={activePath}
                  expandedDirs={expandedDirs}
                  depth={depth + 1}
                  onToggleDir={onToggleDir}
                  onSelectDoc={onSelectDoc}
                />
              )}
            </li>
          );
        }

        const isActive = activePath === node.path;
        return (
          <li key={`doc:${node.path}`}>
            <button
              type="button"
              onClick={() => onSelectDoc(node.path)}
              aria-current={isActive ? "page" : undefined}
              className={toneCn(
                "tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-2 py-1.5 text-left text-[length:var(--tone-text-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                isActive
                  ? "bg-[var(--tone-accent-soft)] font-medium text-[var(--tone-accent-ink)]"
                  : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
              )}
            >
              <FileText
                className={toneCn(
                  "h-3.5 w-3.5 shrink-0",
                  isActive ? "text-[var(--tone-accent)]" : "text-[var(--tone-ink-muted)]",
                )}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="min-w-0 truncate">{node.title || node.name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

type PortalViewState =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "error" }
  | { kind: "locked"; meta: PublicPortalMeta }
  | { kind: "ready"; meta: PublicPortalMeta };

function PublicPortalInner({ token }: PublicPortalViewProps) {
  const { locale, toneLocale, setLocale, t } = useI18n();
  const tokenRef = useRef(token);
  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  const abortRegistryRef = useRef(createAbortRegistry());
  const metaSeqRef = useRef(0);
  const treeSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const docSeqRef = useRef(0);

  const [viewState, setViewState] = useState<PortalViewState>(() =>
    token.trim() ? { kind: "loading" } : { kind: "unavailable" },
  );
  const [reloadTick, setReloadTick] = useState(0);

  // Unlock card state
  const [passcode, setPasscode] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);

  // Tree, search & document state
  const [treeNodes, setTreeNodes] = useState<PortalTreeNode[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [treeLoading, setTreeLoading] = useState(false);
  const [activeDocPath, setActiveDocPath] = useState<string | null>(null);
  const [docData, setDocData] = useState<PublicPortalDocResponse | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<"unavailable" | "failed" | null>(null);

  // Zero-token full-text search state
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<PortalSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  // Mobile TOC drawer state
  const [mobileTocOpen, setMobileTocOpen] = useState(false);

  useEffect(() => {
    const registry = abortRegistryRef.current;
    return () => {
      registry.abortAll();
    };
  }, []);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const timer = window.setInterval(() => {
      setRetryAfterSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAfterSec]);

  const handleMidSessionAuthFailure = useCallback(
    (err: unknown, currentMeta?: PublicPortalMeta) => {
      if (err instanceof PortalApiError) {
        if (err.status === 404 && err.code !== "PORTAL_DOC_NOT_FOUND") {
          setViewState({ kind: "unavailable" });
          return true;
        }
        if (err.status === 401 && err.code === "PORTAL_LOCKED") {
          setUnlockError(null);
          setPasscode("");
          setViewState((prev) => {
            const meta =
              currentMeta ??
              (prev.kind === "ready" || prev.kind === "locked" ? prev.meta : undefined);
            return meta
              ? { kind: "locked", meta: { ...meta, password_required: true, unlocked: false } }
              : { kind: "unavailable" };
          });
          return true;
        }
        if (err.status === 401 && err.code === "PORTAL_TOKEN_REQUIRED") {
          setViewState({ kind: "unavailable" });
          return true;
        }
      }
      return false;
    },
    [],
  );

  const loadDocument = useCallback(
    async (docPath: string, currentMeta?: PublicPortalMeta) => {
      const cleanPath = docPath.replace(/^\/+/, "");
      if (!cleanPath) return;
      const seq = ++docSeqRef.current;
      const signal = abortRegistryRef.current.next("doc");
      setActiveDocPath(cleanPath);
      setDocLoading(true);
      setDocError(null);
      try {
        const res = await apiKbPortal.getPublicDoc(tokenRef.current, cleanPath, { signal });
        if (seq !== docSeqRef.current) return;
        setDocData(res);
      } catch (err: unknown) {
        if (seq !== docSeqRef.current || isAbortError(err)) return;
        if (handleMidSessionAuthFailure(err, currentMeta)) return;
        setDocData(null);
        if (err instanceof PortalApiError && err.status === 404) {
          setDocError("unavailable");
        } else {
          setDocError("failed");
        }
      } finally {
        if (seq === docSeqRef.current) {
          setDocLoading(false);
        }
      }
    },
    [handleMidSessionAuthFailure],
  );

  const loadTreeAndInitialDoc = useCallback(
    async (meta: PublicPortalMeta) => {
      const seq = ++treeSeqRef.current;
      const signal = abortRegistryRef.current.next("tree");
      setTreeLoading(true);
      try {
        const res = await apiKbPortal.getPublicTree(tokenRef.current, undefined, { signal });
        if (seq !== treeSeqRef.current) return;
        setTreeNodes(res.nodes);
        setExpandedDirs(new Set(collectPortalDirPaths(res.nodes)));
        const hashDoc = parsePortalDocParamFromHash();
        const initialPath = hashDoc || res.default_doc_path || findFirstPortalDocPath(res.nodes);
        if (initialPath) {
          void loadDocument(initialPath, meta);
        } else {
          setActiveDocPath(null);
          setDocData(null);
          setDocError(null);
        }
      } catch (err: unknown) {
        if (seq !== treeSeqRef.current || isAbortError(err)) return;
        if (handleMidSessionAuthFailure(err, meta)) return;
        setViewState({ kind: "error" });
      } finally {
        if (seq === treeSeqRef.current) {
          setTreeLoading(false);
        }
      }
    },
    [handleMidSessionAuthFailure, loadDocument],
  );

  // Initial bootstrap: GET /api/v1/public/portal/meta
  useEffect(() => {
    if (!token.trim()) return;
    const seq = ++metaSeqRef.current;
    const signal = abortRegistryRef.current.next("meta");

    apiKbPortal
      .getPublicMeta(token, { signal })
      .then((meta) => {
        if (seq !== metaSeqRef.current) return;
        if (meta.password_required && !meta.unlocked) {
          setViewState({ kind: "locked", meta });
          return;
        }
        setViewState({ kind: "ready", meta });
        void loadTreeAndInitialDoc(meta);
      })
      .catch((err: unknown) => {
        if (seq !== metaSeqRef.current || isAbortError(err)) return;
        if (err instanceof PortalApiError && (err.status === 404 || err.status === 401)) {
          setViewState({ kind: "unavailable" });
          return;
        }
        setViewState({ kind: "error" });
      });
  }, [loadTreeAndInitialDoc, reloadTick, token]);

  // Debounced zero-token full-text search via GET /api/v1/public/portal/tree?q=...
  useEffect(() => {
    if (viewState.kind !== "ready") return;
    const trimmed = searchInput.trim();
    if (!trimmed) {
      abortRegistryRef.current.abort("search");
      searchSeqRef.current += 1;
      return;
    }

    const timer = window.setTimeout(() => {
      const seq = ++searchSeqRef.current;
      const signal = abortRegistryRef.current.next("search");
      setSearching(true);
      apiKbPortal
        .getPublicTree(tokenRef.current, { q: trimmed }, { signal })
        .then((res) => {
          if (seq !== searchSeqRef.current) return;
          setSearchQuery(res.query || trimmed);
          setSearchHits(res.search_hits);
        })
        .catch((err: unknown) => {
          if (seq !== searchSeqRef.current || isAbortError(err)) return;
          if (handleMidSessionAuthFailure(err, viewState.meta)) return;
          setSearchQuery(trimmed);
          setSearchHits([]);
        })
        .finally(() => {
          if (seq === searchSeqRef.current) {
            setSearching(false);
          }
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
    };
  }, [handleMidSessionAuthFailure, searchInput, viewState]);

  const handleSearchInputChange = useCallback((nextValue: string) => {
    setSearchInput(nextValue);
    if (!nextValue.trim()) {
      abortRegistryRef.current.abort("search");
      searchSeqRef.current += 1;
      setSearchQuery("");
      setSearchHits([]);
      setSearching(false);
    }
  }, []);

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (viewState.kind !== "locked" || unlocking || retryAfterSec > 0) return;
    const trimmed = passcode.trim();
    if (!trimmed) {
      setUnlockError(t("kbLiving.portal.unlockWrongPasscode"));
      return;
    }

    setUnlocking(true);
    setUnlockError(null);
    const signal = abortRegistryRef.current.next("unlock");
    try {
      await apiKbPortal.unlockPublicPortal(tokenRef.current, trimmed, { signal });
      const unlockedMeta: PublicPortalMeta = { ...viewState.meta, unlocked: true };
      setPasscode("");
      setViewState({ kind: "ready", meta: unlockedMeta });
      void loadTreeAndInitialDoc(unlockedMeta);
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      if (err instanceof PortalApiError) {
        if (err.status === 429 || err.code === "PORTAL_RATE_LIMITED") {
          const sec = err.retryAfterSec ?? 30;
          setRetryAfterSec(sec);
          setUnlockError(
            err.retryAfterSec
              ? t("kbLiving.portal.unlockRateLimited", { seconds: sec })
              : t("kbLiving.portal.unlockRateLimitedGeneric"),
          );
          return;
        }
        if (err.status === 404 || err.code === "PORTAL_NOT_FOUND") {
          setViewState({ kind: "unavailable" });
          return;
        }
        if (err.status === 401 || err.code === "PORTAL_INVALID_PASSWORD") {
          setUnlockError(t("kbLiving.portal.unlockWrongPasscode"));
          return;
        }
      }
      setUnlockError(t("kbLiving.portal.unlockFailed"));
    } finally {
      setUnlocking(false);
    }
  };

  const handleToggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const handleSelectDoc = useCallback(
    (docPath: string) => {
      setMobileTocOpen(false);
      void loadDocument(docPath, viewState.kind === "ready" ? viewState.meta : undefined);
    },
    [loadDocument, viewState],
  );

  const handleArticleClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const rawHref = anchor.getAttribute("href");
      const internalPath = parsePortalInternalDocHref(rawHref);
      if (!internalPath) return;
      e.preventDefault();
      handleSelectDoc(internalPath);
    },
    [handleSelectDoc],
  );

  const formattedUpdatedAt = useMemo(
    () => formatPortalTimestamp(docData?.updated_at, locale),
    [docData?.updated_at, locale],
  );

  const isSearchActive = searchInput.trim().length > 0;

  const sidebarContent = (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {isSearchActive ? (
        <div data-slot="portal-search-results" className="min-h-0 flex-1 space-y-2 overflow-y-auto">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
              {t("kbLiving.portal.searchResultsTitle", { count: searchHits.length })}
            </span>
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => handleSearchInputChange("")}
            >
              {t("kbLiving.portal.searchClear")}
            </ToneButton>
          </div>
          {searching ? (
            <div className="space-y-2 px-1 py-2">
              <ToneSkeleton className="h-12 w-full" rounded="md" />
              <ToneSkeleton className="h-12 w-full" rounded="md" />
            </div>
          ) : searchHits.length === 0 ? (
            <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-4 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("kbLiving.portal.searchNoResults", { query: searchQuery || searchInput.trim() })}
            </div>
          ) : (
            <ul className="space-y-1">
              {searchHits.map((hit) => {
                const active = activeDocPath === hit.path;
                return (
                  <li key={hit.path}>
                    <button
                      type="button"
                      onClick={() => handleSelectDoc(hit.path)}
                      className={toneCn(
                        "tone-focus w-full cursor-pointer rounded-[var(--tone-radius-md)] border px-2.5 py-2 text-left transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                        active
                          ? "border-[var(--tone-accent)] bg-[var(--tone-accent-soft)]"
                          : "border-transparent bg-[var(--tone-bg-surface)] hover:border-[var(--tone-border)] hover:bg-[var(--tone-bg-hover)]",
                      )}
                    >
                      <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                        {hit.title || hit.path}
                      </div>
                      {hit.snippet && (
                        <p className="mt-0.5 line-clamp-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {hit.snippet}
                        </p>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <nav
          aria-label={t("kbLiving.portal.tocTitle")}
          data-slot="portal-toc"
          className="tone-scrollbar min-h-0 flex-1 overflow-y-auto pr-1"
        >
          {treeLoading && treeNodes.length === 0 ? (
            <div className="space-y-2 py-1">
              <ToneSkeleton className="h-7 w-4/5" rounded="sm" />
              <ToneSkeleton className="h-7 w-3/4" rounded="sm" />
              <ToneSkeleton className="h-7 w-5/6" rounded="sm" />
            </div>
          ) : treeNodes.length === 0 ? (
            <p className="px-2 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("kbLiving.portal.emptyPortalTitle")}
            </p>
          ) : (
            <PortalTocList
              nodes={treeNodes}
              activePath={activeDocPath}
              expandedDirs={expandedDirs}
              onToggleDir={handleToggleDir}
              onSelectDoc={handleSelectDoc}
            />
          )}
        </nav>
      )}
    </div>
  );

  return (
    <div
      data-slot="public-portal-view"
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)]"
    >
      {viewState.kind === "loading" ? (
        <main className="flex flex-1 flex-col items-center justify-center gap-3 px-4 py-12">
          <ToneSpinner size="md" />
          <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {t("kbLiving.portal.loading")}
          </p>
        </main>
      ) : viewState.kind === "unavailable" ? (
        <main className="flex flex-1 flex-col items-center justify-center px-4 py-10">
          <div className="w-full max-w-md space-y-4">
            <div className="flex items-center justify-end">
              <ToneLocaleSwitcher
                value={toneLocale}
                onValueChange={(next) => setLocale(next === "zh" ? "zh-CN" : "en")}
                size="sm"
              />
            </div>
            <ToneCard radius="lg" className="p-6" data-slot="portal-unavailable-card">
              <ToneEmptyState
                illustration="not-found"
                title={t("kbLiving.portal.unavailableTitle")}
                description={t("kbLiving.portal.unavailableDesc")}
              />
            </ToneCard>
          </div>
        </main>
      ) : viewState.kind === "error" ? (
        <main className="flex flex-1 flex-col items-center justify-center px-4 py-10">
          <ToneCard radius="lg" className="w-full max-w-md p-6">
            <ToneEmptyState
              illustration="error"
              title={t("kbLiving.portal.loadErrorTitle")}
              description={t("kbLiving.portal.loadErrorDesc")}
              action={
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setViewState({ kind: "loading" });
                    setReloadTick((n) => n + 1);
                  }}
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("common.retry")}
                </ToneButton>
              }
            />
          </ToneCard>
        </main>
      ) : viewState.kind === "locked" ? (
        <main className="flex flex-1 flex-col items-center justify-center px-4 py-10">
          <div className="w-full max-w-md space-y-4">
            <div className="flex items-center justify-between gap-2">
              <ToneBadge tone="neutral" size="sm">
                <Globe className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("kbLiving.portal.readOnlyBadge")}
              </ToneBadge>
              <ToneLocaleSwitcher
                value={toneLocale}
                onValueChange={(next) => setLocale(next === "zh" ? "zh-CN" : "en")}
                size="sm"
              />
            </div>
            <ToneCard radius="lg" className="p-6" data-slot="portal-unlock-card">
              <form
                onSubmit={(e) => void handleUnlockSubmit(e)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && isImeComposing(e)) e.preventDefault();
                }}
                className="space-y-5"
                noValidate
              >
                <div className="space-y-2 text-center">
                  <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
                    <Lock className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </div>
                  <h1 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                    {viewState.meta.title ||
                      viewState.meta.space_name ||
                      t("kbLiving.portal.unlockTitle")}
                  </h1>
                  <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                    {viewState.meta.subtitle || t("kbLiving.portal.unlockDesc")}
                  </p>
                </div>

                {unlockError && (
                  <ToneAlert
                    tone={retryAfterSec > 0 ? "warning" : "destructive"}
                    locale={toneLocale}
                    dismissible
                    onDismiss={() => setUnlockError(null)}
                  >
                    {unlockError}
                  </ToneAlert>
                )}

                <div className="space-y-3">
                  <ToneInput
                    type="password"
                    togglePassword
                    autoFocus
                    disabled={unlocking || retryAfterSec > 0}
                    value={passcode}
                    placeholder={t("kbLiving.portal.unlockPlaceholder")}
                    aria-label={t("kbLiving.portal.unlockPlaceholder")}
                    onChange={(e) => {
                      setPasscode(e.target.value);
                      if (unlockError) setUnlockError(null);
                    }}
                  />
                  <ToneButton
                    type="submit"
                    variant="primary"
                    size="md"
                    className="w-full"
                    loading={unlocking}
                    disabled={unlocking || retryAfterSec > 0}
                  >
                    {retryAfterSec > 0
                      ? t("kbLiving.portal.unlockRateLimited", { seconds: retryAfterSec })
                      : t("kbLiving.portal.unlockSubmit")}
                  </ToneButton>
                </div>
              </form>
            </ToneCard>
          </div>
        </main>
      ) : (
        <>
          <header className="sticky top-0 z-20 border-b border-[var(--tone-border)] bg-[var(--tone-bg)]">
            <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
              <div className="flex min-w-0 items-center gap-2.5">
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target md:hidden"
                  aria-label={t("kbLiving.portal.openToc")}
                  onClick={() => setMobileTocOpen(true)}
                >
                  <Menu className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
                  <BookOpen
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h1 className="truncate text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
                      {viewState.meta.title || viewState.meta.space_name}
                    </h1>
                    <ToneBadge tone="neutral" size="sm" className="hidden sm:inline-flex">
                      {t("kbLiving.portal.readOnlyBadge")}
                    </ToneBadge>
                  </div>
                  {viewState.meta.subtitle && (
                    <p className="truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {viewState.meta.subtitle}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex w-full items-center gap-2 sm:w-auto">
                <div className="min-w-0 flex-1 sm:w-64">
                  <ToneInput
                    type="search"
                    size="sm"
                    value={searchInput}
                    placeholder={t("kbLiving.portal.searchPlaceholder")}
                    aria-label={t("kbLiving.portal.searchAriaLabel")}
                    data-slot="portal-search-input"
                    leadingIcon={
                      <Search
                        className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    }
                    trailing={
                      searchInput ? (
                        <button
                          type="button"
                          onClick={() => handleSearchInputChange("")}
                          aria-label={t("kbLiving.portal.searchClear")}
                          className="tone-focus inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] p-0.5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                        >
                          <X
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </button>
                      ) : undefined
                    }
                    onChange={(e) => handleSearchInputChange(e.target.value)}
                  />
                </div>
                <ToneLocaleSwitcher
                  value={toneLocale}
                  onValueChange={(next) => setLocale(next === "zh" ? "zh-CN" : "en")}
                  size="sm"
                />
              </div>
            </div>
          </header>

          <div className="mx-auto flex w-full max-w-6xl flex-1 gap-6 px-4 py-6 sm:px-6">
            <aside className="hidden w-64 shrink-0 md:block">
              <div className="sticky top-20 max-h-[calc(100dvh-7rem)] overflow-hidden">
                {sidebarContent}
              </div>
            </aside>

            <main className="min-w-0 flex-1">
              {docLoading ? (
                <div className="max-w-[72ch] space-y-4 py-2" data-slot="portal-doc-loading">
                  <ToneSkeleton className="h-8 w-1/2" />
                  <ToneSkeleton variant="text" lines={6} />
                </div>
              ) : docError ? (
                <ToneCard radius="lg" className="max-w-[72ch] p-6">
                  <ToneEmptyState
                    illustration={docError === "unavailable" ? "not-found" : "error"}
                    title={
                      docError === "unavailable"
                        ? t("kbLiving.portal.docUnavailable")
                        : t("kbLiving.portal.docLoadFailed")
                    }
                    action={
                      docError === "failed" && activeDocPath ? (
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          onClick={() => void loadDocument(activeDocPath, viewState.meta)}
                        >
                          <RefreshCw
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("common.retry")}
                        </ToneButton>
                      ) : undefined
                    }
                  />
                </ToneCard>
              ) : docData ? (
                <article
                  data-slot="portal-doc-article"
                  onClick={handleArticleClick}
                  className="min-w-0 max-w-[72ch] space-y-5"
                >
                  <header className="space-y-2 border-b border-[var(--tone-border-subtle)] pb-4">
                    <h2 className="text-[length:var(--tone-text-2xl)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                      {docData.title || docData.path}
                    </h2>
                    <div className="flex flex-wrap items-center gap-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {formattedUpdatedAt && (
                        <span>{t("kbLiving.portal.updatedAt", { time: formattedUpdatedAt })}</span>
                      )}
                      {docData.published_version_no > 0 && (
                        <span className="tone-tabular">
                          {t("kbLiving.portal.publishedVersion", {
                            version: docData.published_version_no,
                          })}
                        </span>
                      )}
                    </div>
                  </header>
                  <div className="min-w-0 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
                    <SafeMarkdown
                      content={stripLeadingDuplicateHeading(
                        docData.content_md,
                        docData.title || "",
                      )}
                      locale={toneLocale}
                    />
                  </div>
                </article>
              ) : treeLoading ? (
                <div className="max-w-[72ch] space-y-4 py-2">
                  <ToneSkeleton className="h-8 w-2/5" />
                  <ToneSkeleton variant="text" lines={5} />
                </div>
              ) : (
                <ToneCard radius="lg" className="max-w-[72ch] p-6">
                  <ToneEmptyState
                    illustration="empty"
                    title={
                      treeNodes.length === 0
                        ? t("kbLiving.portal.emptyPortalTitle")
                        : t("kbLiving.portal.selectPagePrompt")
                    }
                    description={
                      treeNodes.length === 0 ? t("kbLiving.portal.emptyPortalDesc") : undefined
                    }
                  />
                </ToneCard>
              )}
            </main>
          </div>

          <ToneSheet
            side="left"
            open={mobileTocOpen}
            onClose={() => setMobileTocOpen(false)}
            title={t("kbLiving.portal.tocTitle")}
            size="sm"
            locale={toneLocale}
          >
            {sidebarContent}
          </ToneSheet>
        </>
      )}

      <PortalPoweredByFooter />
    </div>
  );
}

export function PublicPortalView({ token }: PublicPortalViewProps) {
  const { t } = useI18n();
  return (
    <PublicPortalErrorBoundary
      fallbackTitle={t("kbLiving.portal.boundaryTitle")}
      fallbackDesc={t("kbLiving.portal.boundaryDesc")}
      retryLabel={t("common.retry")}
    >
      <PublicPortalInner key={token} token={token} />
    </PublicPortalErrorBoundary>
  );
}

export default PublicPortalView;
