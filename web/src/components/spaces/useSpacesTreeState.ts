import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { type GitTreeEntry, type KBQuota, type KBTreeEntry, apiKb } from "@/lib/api-kb";
import { createAbortRegistry } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { AssetStoreItem, GitRepository } from "@/types";
import { type TreeSortBy, getAncestorPaths } from "./kb-tree-utils";
import {
  type RightPanelMode,
  loadTreePrefs,
  normalizeRelativePath,
  saveTreePrefs,
} from "./spaces-view-helpers";

const EMPTY_QUOTA: KBQuota = { used_bytes: 0, limit_bytes: 0, trash_count: 0 };

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface UseSpacesTreeStateOptions {
  spaceSlug: string;
  rightPanel: RightPanelMode;
  normalizedInitialPanel: RightPanelMode | null;
  gitEnabled: boolean;
  cloudEnabled: boolean;
  tRef: RefObject<TranslateFn>;
  onError: (msg: string | null) => void;
}

export function useSpacesTreeState({
  spaceSlug,
  rightPanel,
  normalizedInitialPanel,
  gitEnabled,
  cloudEnabled,
  tRef,
  onError,
}: UseSpacesTreeStateOptions) {
  // Persistent per-space tree preferences
  const [prefsSlug, setPrefsSlug] = useState(spaceSlug);
  const initialPrefs = useMemo(() => loadTreePrefs(spaceSlug), [spaceSlug]);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set(initialPrefs.expanded),
  );
  const [sortBy, setSortBy] = useState<TreeSortBy>(initialPrefs.sortBy);
  const [compactFolders, setCompactFolders] = useState<boolean>(initialPrefs.compactFolders);

  if (prefsSlug !== spaceSlug) {
    setPrefsSlug(spaceSlug);
    const nextPrefs = loadTreePrefs(spaceSlug);
    setExpandedPaths(new Set(nextPrefs.expanded));
    setSortBy(nextPrefs.sortBy);
    setCompactFolders(nextPrefs.compactFolders);
  }

  useEffect(() => {
    saveTreePrefs(spaceSlug, {
      expanded: Array.from(expandedPaths),
      sortBy,
      compactFolders,
    });
  }, [compactFolders, expandedPaths, sortBy, spaceSlug]);

  // Tree normalized store
  const [childrenByParent, setChildrenByParent] = useState<Record<string, KBTreeEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [pinnedEntries, setPinnedEntries] = useState<KBTreeEntry[]>([]);
  const [quota, setQuota] = useState<KBQuota>(EMPTY_QUOTA);
  const [loadedSpaceSlug, setLoadedSpaceSlug] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  // Multi-source: Git & Cloud state (lazy-loaded only when expanded or tab active)
  const [gitRepos, setGitRepos] = useState<GitRepository[]>([]);
  const [gitTreeByKey, setGitTreeByKey] = useState<Record<string, GitTreeEntry[]>>({});
  const [loadingGitKeys, setLoadingGitKeys] = useState<Set<string>>(() => new Set());
  const [cloudStores, setCloudStores] = useState<AssetStoreItem[]>([]);
  const [sourcesTick, setSourcesTick] = useState(0);
  const [gitSourcesRequested, setGitSourcesRequested] = useState(
    () => normalizedInitialPanel === "git",
  );
  const [cloudSourcesRequested, setCloudSourcesRequested] = useState(
    () => normalizedInitialPanel === "cloud",
  );

  const loadedSpaceSlugRef = useRef<string | null>(null);
  const expandedRef = useRef(expandedPaths);
  const [abortRegistry] = useState(() => createAbortRegistry());
  const reqSeqMapRef = useRef<Map<string, number>>(new Map());
  const spaceEpochRef = useRef(0);

  useEffect(() => {
    expandedRef.current = expandedPaths;
  }, [expandedPaths]);

  useEffect(() => {
    const seqMap = reqSeqMapRef.current;
    spaceEpochRef.current += 1;
    return () => {
      spaceEpochRef.current += 1;
      abortRegistry.abortAll();
      seqMap.clear();
    };
  }, [abortRegistry, spaceSlug]);

  const nextSeq = useCallback((key: string): number => {
    const next = (reqSeqMapRef.current.get(key) ?? 0) + 1;
    reqSeqMapRef.current.set(key, next);
    return next;
  }, []);

  const refreshTree = useCallback(() => {
    onError(null);
    setRefreshTick((tick) => tick + 1);
  }, [onError]);

  const bumpSourcesTick = useCallback(() => {
    setSourcesTick((n) => n + 1);
  }, []);

  // Load root + all currently expanded folders (1 batch request when backend supports /tree/batch)
  // Uses loadedSpaceSlugRef (not state dependency) so setting loadedSpaceSlug never triggers a second fetch.
  useEffect(() => {
    let active = true;
    const signal = abortRegistry.next("tree:all");
    const reqSeq = nextSeq("tree:all");
    const pathsToLoad = ["", ...Array.from(expandedRef.current)];

    const loadAll = async () => {
      try {
        if (pathsToLoad.length > 1) {
          try {
            const batch = await apiKb.getTreeBatch(spaceSlug, pathsToLoad, {
              signal,
            });
            if (!active || signal.aborted || reqSeq !== reqSeqMapRef.current.get("tree:all"))
              return;
            setChildrenByParent((prev) => ({
              ...(loadedSpaceSlugRef.current === spaceSlug ? prev : {}),
              ...batch.children_by_path,
            }));
            setPinnedEntries(batch.pinned);
            setQuota(batch.quota);
            onError(null);
            loadedSpaceSlugRef.current = spaceSlug;
            setLoadedSpaceSlug(spaceSlug);
            return;
          } catch (batchErr) {
            if (!active || signal.aborted || isAbortError(batchErr)) return;
            // Fallback to individual getTreeWithFallback calls
          }
        }

        const rootRes = await apiKb.getTreeWithFallback(spaceSlug, "", {
          signal,
        });
        if (!active || signal.aborted || reqSeq !== reqSeqMapRef.current.get("tree:all")) return;

        const nextMap: Record<string, KBTreeEntry[]> = { "": rootRes.entries };
        const extraDirs = pathsToLoad.filter((p) => p !== "");
        if (extraDirs.length > 0) {
          const results = await Promise.allSettled(
            extraDirs.map((dir) => apiKb.getTreeWithFallback(spaceSlug, dir, { signal })),
          );
          if (!active || signal.aborted || reqSeq !== reqSeqMapRef.current.get("tree:all")) return;
          results.forEach((res, idx) => {
            if (res.status === "fulfilled") {
              nextMap[extraDirs[idx]] = res.value.entries;
            }
          });
        }
        setChildrenByParent(nextMap);
        setPinnedEntries(rootRes.pinned);
        setQuota(rootRes.quota);
        onError(null);
        loadedSpaceSlugRef.current = spaceSlug;
        setLoadedSpaceSlug(spaceSlug);
      } catch (err) {
        if (
          !active ||
          signal.aborted ||
          reqSeq !== reqSeqMapRef.current.get("tree:all") ||
          isAbortError(err)
        ) {
          return;
        }
        onError(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
        loadedSpaceSlugRef.current = spaceSlug;
        setLoadedSpaceSlug(spaceSlug);
      }
    };

    void loadAll();
    return () => {
      active = false;
      abortRegistry.abort("tree:all");
    };
  }, [abortRegistry, nextSeq, onError, refreshTick, spaceSlug, tRef]);

  // Lazy-load Git repositories only when mod-git-kb is active and Git panel/section is opened
  useEffect(() => {
    if (!gitEnabled || (!gitSourcesRequested && rightPanel !== "git")) return;
    let active = true;
    void api
      .listGitRepositories(spaceSlug)
      .then((list) => {
        if (active) setGitRepos(list ?? []);
      })
      .catch(() => {
        if (active) setGitRepos([]);
      });
    return () => {
      active = false;
    };
  }, [gitEnabled, gitSourcesRequested, rightPanel, spaceSlug, sourcesTick, refreshTick]);

  // Lazy-load Cloud stores only when mod-cloud-assets is active and Cloud panel/section is opened
  useEffect(() => {
    if (!cloudEnabled || (!cloudSourcesRequested && rightPanel !== "cloud")) return;
    let active = true;
    void api
      .listAssetStores(spaceSlug)
      .then((list) => {
        if (active) setCloudStores(list ?? []);
      })
      .catch(() => {
        if (active) setCloudStores([]);
      });
    return () => {
      active = false;
    };
  }, [cloudEnabled, cloudSourcesRequested, rightPanel, spaceSlug, sourcesTick, refreshTick]);

  const loadDirectoryChildren = useCallback(
    async (dirPath: string) => {
      const reqKey = `dir:${dirPath}`;
      const signal = abortRegistry.next(reqKey);
      const reqSeq = nextSeq(reqKey);
      const epoch = spaceEpochRef.current;
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const res = await apiKb.getTreeWithFallback(spaceSlug, dirPath, { signal });
        if (
          signal.aborted ||
          epoch !== spaceEpochRef.current ||
          reqSeq !== reqSeqMapRef.current.get(reqKey)
        ) {
          return;
        }
        setChildrenByParent((prev) => ({ ...prev, [dirPath]: res.entries }));
        if (res.pinned.length > 0) setPinnedEntries(res.pinned);
        if (res.quota.limit_bytes > 0 || res.quota.used_bytes > 0 || res.quota.trash_count > 0) {
          setQuota(res.quota);
        }
      } catch (err) {
        if (
          isAbortError(err) ||
          signal.aborted ||
          epoch !== spaceEpochRef.current ||
          reqSeq !== reqSeqMapRef.current.get(reqKey)
        ) {
          return;
        }
        onError(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
      } finally {
        if (epoch === spaceEpochRef.current && reqSeq === reqSeqMapRef.current.get(reqKey)) {
          setLoadingDirs((prev) => {
            const next = new Set(prev);
            next.delete(dirPath);
            return next;
          });
        }
      }
    },
    [abortRegistry, nextSeq, onError, spaceSlug, tRef],
  );

  const handleExpandDir = useCallback(
    (relPath: string) => {
      setExpandedPaths((prev) => {
        if (prev.has(relPath)) return prev;
        const next = new Set(prev);
        next.add(relPath);
        return next;
      });
      if (!childrenByParent[relPath]) {
        void loadDirectoryChildren(relPath);
      }
    },
    [childrenByParent, loadDirectoryChildren],
  );

  const handleToggleDir = useCallback(
    (relPath: string) => {
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(relPath)) {
          next.delete(relPath);
        } else {
          next.add(relPath);
          if (!childrenByParent[relPath]) {
            void loadDirectoryChildren(relPath);
          }
        }
        return next;
      });
    },
    [childrenByParent, loadDirectoryChildren],
  );

  const revealPath = useCallback(
    async (relPath: string) => {
      const clean = normalizeRelativePath(relPath);
      if (!clean) return;
      const ancestors = getAncestorPaths(clean);
      const dirsToExpand = [...ancestors];
      if (
        childrenByParent[clean] !== undefined ||
        Object.values(childrenByParent).some((list) =>
          list.some((item) => item.rel_path === clean && (item.is_dir || item.kind === "folder")),
        )
      ) {
        dirsToExpand.push(clean);
      }
      if (dirsToExpand.length === 0) return;
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        for (const d of dirsToExpand) next.add(d);
        return next;
      });
      const missing = dirsToExpand.filter((d) => !childrenByParent[d]);
      if (missing.length > 0) {
        await Promise.allSettled(missing.map((d) => loadDirectoryChildren(d)));
      }
    },
    [childrenByParent, loadDirectoryChildren],
  );

  const handleToggleGitFolder = useCallback(
    async (repo: GitRepository, dirPath: string) => {
      const key = `${repo.id}:${dirPath}`;
      if (gitTreeByKey[key] || loadingGitKeys.has(key)) return;
      const reqKey = `git:${key}`;
      const signal = abortRegistry.next(reqKey);
      const reqSeq = nextSeq(reqKey);
      const epoch = spaceEpochRef.current;
      setLoadingGitKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        const res = await apiKb.getGitTree(repo.id, {
          ref: repo.default_ref || undefined,
          path: dirPath || undefined,
          signal,
        });
        if (
          signal.aborted ||
          epoch !== spaceEpochRef.current ||
          reqSeq !== reqSeqMapRef.current.get(reqKey)
        ) {
          return;
        }
        setGitTreeByKey((prev) => ({ ...prev, [key]: res.entries }));
      } catch (err) {
        if (
          isAbortError(err) ||
          signal.aborted ||
          epoch !== spaceEpochRef.current ||
          reqSeq !== reqSeqMapRef.current.get(reqKey)
        ) {
          return;
        }
        toneToast.error(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
      } finally {
        if (epoch === spaceEpochRef.current && reqSeq === reqSeqMapRef.current.get(reqKey)) {
          setLoadingGitKeys((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [abortRegistry, gitTreeByKey, loadingGitKeys, nextSeq, tRef],
  );

  return {
    childrenByParent,
    loadingDirs,
    expandedPaths,
    pinnedEntries,
    quota,
    sortBy,
    setSortBy,
    compactFolders,
    setCompactFolders,
    isInitialLoading: loadedSpaceSlug !== spaceSlug,
    gitRepos,
    gitTreeByKey,
    loadingGitKeys,
    cloudStores,
    setGitSourcesRequested,
    setCloudSourcesRequested,
    refreshTree,
    bumpSourcesTick,
    handleExpandDir,
    handleToggleDir,
    revealPath,
    handleToggleGitFolder,
  };
}
