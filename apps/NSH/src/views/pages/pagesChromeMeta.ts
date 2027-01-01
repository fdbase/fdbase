/**
 * Page chrome metadata (icon / cover / pin / reading width / font size) factory extracted from
 * `PageEditorCanvas`. Owns the local fallback signals and Storage persistence; external
 * `nodeMeta` (from unified WorkspaceView) always wins when provided.
 * Props are only ever read through the injected getters (never snapshotted).
 */
import { computed, signal, Storage } from "nsh";
import {
  type ChromeFontSize,
  type ChromePageWidth,
  type PageChromeMeta,
} from "../workspace/chrome/WorkspacePageChrome";
import { pageChromeStorageKey } from "./pagesEditorHelpers";

export interface PageChromeMetaPatch {
  icon?: string | null;
  cover_url?: string | null;
  cover_position?: number;
  is_pinned?: boolean;
}

export interface PageChromeMetaOptions {
  getNodeMeta: () => PageChromeMeta | null | undefined;
  getSelectedPageId: () => string | null;
  getOnUpdateNodeMeta: () => ((patch: PageChromeMetaPatch) => void) | undefined;
}

interface PersistedChromeMeta {
  icon: string | null;
  coverUrl: string | null;
  coverPosition: number;
  isPinned: boolean;
  pageWidth: ChromePageWidth;
  fontSize: ChromeFontSize;
}

export function createPageChromeMeta(opts: PageChromeMetaOptions) {
  // W13 reading layout & typography state
  const pageWidth = signal<ChromePageWidth>("narrow");
  const fontSize = signal<ChromeFontSize>("default");

  // Local fallback chrome state when `PagesView` runs standalone without external `nodeMeta`
  const localIcon = signal<string | null>(null);
  const localCoverUrl = signal<string | null>(null);
  const localCoverPosition = signal<number>(0.5);
  const localIsPinned = signal<boolean>(false);

  const effectiveIcon = computed<string | null>(() => {
    const meta = opts.getNodeMeta();
    if (meta && meta.icon !== undefined) return meta.icon ?? null;
    return localIcon();
  });

  const effectiveCoverUrl = computed<string | null>(() => {
    const meta = opts.getNodeMeta();
    if (meta && meta.coverUrl !== undefined) return meta.coverUrl ?? null;
    return localCoverUrl();
  });

  const effectiveCoverPosition = computed<number>(() => {
    const meta = opts.getNodeMeta();
    if (meta && typeof meta.coverPosition === "number") return meta.coverPosition;
    return localCoverPosition();
  });

  const effectiveIsPinned = computed<boolean>(() => {
    const meta = opts.getNodeMeta();
    if (meta && typeof meta.isPinned === "boolean") return meta.isPinned;
    return localIsPinned();
  });

  const resetLocalChromeMeta = () => {
    localIcon.set(null);
    localCoverUrl.set(null);
    localCoverPosition.set(0.5);
    localIsPinned.set(false);
    pageWidth.set("narrow");
    fontSize.set("default");
  };

  const loadLocalChromeMeta = async (pageId: string | null) => {
    if (!pageId) {
      resetLocalChromeMeta();
      return;
    }
    try {
      const raw = await Storage.getItem(pageChromeStorageKey(pageId));
      if (!raw) {
        resetLocalChromeMeta();
        return;
      }
      const parsed = JSON.parse(raw) as Partial<PersistedChromeMeta>;
      if (opts.getSelectedPageId() !== pageId) return;
      localIcon.set(parsed.icon ?? null);
      localCoverUrl.set(parsed.coverUrl ?? null);
      localCoverPosition.set(typeof parsed.coverPosition === "number" ? parsed.coverPosition : 0.5);
      localIsPinned.set(Boolean(parsed.isPinned));
      pageWidth.set(parsed.pageWidth === "wide" ? "wide" : "narrow");
      fontSize.set(
        parsed.fontSize === "small" || parsed.fontSize === "large" ? parsed.fontSize : "default",
      );
    } catch {
      // ignore storage errors
    }
  };

  const persistLocalChromeMeta = (pageId: string, next: PersistedChromeMeta) => {
    void Storage.setItem(pageChromeStorageKey(pageId), JSON.stringify(next)).catch(() => undefined);
  };

  const snapshot = (overrides: Partial<PersistedChromeMeta>): PersistedChromeMeta => ({
    icon: effectiveIcon(),
    coverUrl: effectiveCoverUrl(),
    coverPosition: effectiveCoverPosition(),
    isPinned: effectiveIsPinned(),
    pageWidth: pageWidth(),
    fontSize: fontSize(),
    ...overrides,
  });

  const handleChangePageWidth = (nextWidth: ChromePageWidth) => {
    pageWidth.set(nextWidth);
    const pid = opts.getSelectedPageId();
    if (pid) persistLocalChromeMeta(pid, snapshot({ pageWidth: nextWidth }));
  };

  const handleChangeFontSize = (nextSize: ChromeFontSize) => {
    fontSize.set(nextSize);
    const pid = opts.getSelectedPageId();
    if (pid) persistLocalChromeMeta(pid, snapshot({ fontSize: nextSize }));
  };

  const updatePageChromeMeta = (patch: PageChromeMetaPatch) => {
    const nextIcon = patch.icon !== undefined ? patch.icon : effectiveIcon();
    const nextCoverUrl = patch.cover_url !== undefined ? patch.cover_url : effectiveCoverUrl();
    const nextCoverPos =
      patch.cover_position !== undefined ? patch.cover_position : effectiveCoverPosition();
    const nextPinned = patch.is_pinned !== undefined ? patch.is_pinned : effectiveIsPinned();

    localIcon.set(nextIcon);
    localCoverUrl.set(nextCoverUrl);
    localCoverPosition.set(nextCoverPos);
    localIsPinned.set(nextPinned);

    const pid = opts.getSelectedPageId();
    if (pid) {
      persistLocalChromeMeta(
        pid,
        snapshot({
          icon: nextIcon,
          coverUrl: nextCoverUrl,
          coverPosition: nextCoverPos,
          isPinned: nextPinned,
        }),
      );
    }
    opts.getOnUpdateNodeMeta()?.(patch);
  };

  return {
    pageWidth,
    fontSize,
    effectiveIcon,
    effectiveCoverUrl,
    effectiveCoverPosition,
    effectiveIsPinned,
    loadLocalChromeMeta,
    handleChangePageWidth,
    handleChangeFontSize,
    updatePageChromeMeta,
  };
}
