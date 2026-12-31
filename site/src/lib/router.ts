import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";

export type SiteRoute =
  | { name: "home" }
  | { name: "extensions" }
  | { name: "extension-detail"; slug: string }
  | { name: "solutions"; slug?: string }
  | { name: "playground" }
  | { name: "compare"; slug?: string }
  | { name: "download" }
  | { name: "architecture" }
  | { name: "security" }
  | { name: "changelog" }
  | { name: "fde" }
  | { name: "docs" }
  | { name: "not-found"; path: string };

function decodeSlugSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function normalizePathname(raw: string): string {
  const pathOnly = raw.split(/[?#]/)[0] || "/";
  const trimmed = pathOnly.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function parseRoute(rawPathname: string): SiteRoute {
  const pathname = normalizePathname(rawPathname);

  if (pathname === "/") {
    return { name: "home" };
  }
  if (pathname === "/extensions") {
    return { name: "extensions" };
  }
  if (pathname.startsWith("/extensions/")) {
    const rest = pathname.slice("/extensions/".length);
    if (rest && !rest.includes("/")) {
      return { name: "extension-detail", slug: decodeSlugSegment(rest) };
    }
  }
  if (pathname === "/solutions") {
    return { name: "solutions" };
  }
  if (pathname.startsWith("/solutions/")) {
    const rest = pathname.slice("/solutions/".length);
    if (rest && !rest.includes("/")) {
      const decoded = decodeSlugSegment(rest);
      const canonicalSlug =
        decoded === "foreign-trade"
          ? "trade"
          : decoded === "renovation"
            ? "interior-renovation"
            : decoded === "manufacturing"
              ? "oem-manufacturing"
              : decoded;
      return { name: "solutions", slug: canonicalSlug };
    }
  }
  if (pathname === "/playground") {
    return { name: "playground" };
  }
  if (pathname === "/compare") {
    return { name: "compare" };
  }
  if (pathname.startsWith("/compare/")) {
    const rest = pathname.slice("/compare/".length);
    if (rest && !rest.includes("/")) {
      return { name: "compare", slug: decodeSlugSegment(rest) };
    }
  }
  if (pathname === "/download") {
    return { name: "download" };
  }
  if (pathname === "/architecture") {
    return { name: "architecture" };
  }
  if (pathname === "/security") {
    return { name: "security" };
  }
  if (pathname === "/changelog") {
    return { name: "changelog" };
  }
  if (pathname === "/fde") {
    return { name: "fde" };
  }
  if (pathname === "/docs") {
    return { name: "docs" };
  }

  return { name: "not-found", path: pathname };
}

function scrollToHashElement(hash: string, smooth: boolean): boolean {
  if (typeof document === "undefined") return false;
  const rawId = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!rawId) return false;

  let decodedId = rawId;
  try {
    decodedId = decodeURIComponent(rawId);
  } catch {
    // keep rawId
  }

  const target = document.getElementById(decodedId);
  if (!target) return false;

  const prefersReduced =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const instantAttr = document.documentElement.getAttribute("data-tone-motion") === "instant";

  target.scrollIntoView({
    behavior: smooth && !prefersReduced && !instantAttr ? "smooth" : "auto",
    block: "start",
  });
  return true;
}

function scrollToTopInstant(): void {
  if (typeof window === "undefined") return;
  window.scrollTo({ top: 0, left: 0, behavior: "instant" as ScrollBehavior });
}

const HASH_SCROLL_TIMEOUT_MS = 2000;

/**
 * Wait for a lazy-loaded route target element matching `hash` to mount,
 * using MutationObserver + RAF fallback up to ~2000ms.
 * Auto-cancels on user scroll/wheel/touch or when the returned cleanup is invoked.
 */
function scheduleHashScroll(hash: string, smooth: boolean): () => void {
  if (typeof window === "undefined" || typeof document === "undefined" || !hash) {
    return () => {};
  }

  if (scrollToHashElement(hash, smooth)) {
    return () => {};
  }

  let active = true;
  let rafId = 0;
  let timeoutId = 0;
  let observer: MutationObserver | null = null;

  const cleanup = () => {
    if (!active) return;
    active = false;
    if (rafId) window.cancelAnimationFrame(rafId);
    if (timeoutId) window.clearTimeout(timeoutId);
    observer?.disconnect();
    observer = null;
    window.removeEventListener("wheel", onUserInteract);
    window.removeEventListener("touchstart", onUserInteract);
    window.removeEventListener("pointerdown", onUserInteract);
    window.removeEventListener("scroll", onUserScroll);
  };

  const onUserInteract = () => cleanup();
  const initialScrollY = window.scrollY;
  const onUserScroll = () => {
    if (Math.abs(window.scrollY - initialScrollY) > 24) {
      cleanup();
    }
  };

  const tryScroll = (): boolean => {
    if (!active) return true;
    if (scrollToHashElement(hash, smooth)) {
      cleanup();
      return true;
    }
    return false;
  };

  window.addEventListener("wheel", onUserInteract, { passive: true });
  window.addEventListener("touchstart", onUserInteract, { passive: true });
  window.addEventListener("pointerdown", onUserInteract, { passive: true });
  window.addEventListener("scroll", onUserScroll, { passive: true });

  if (typeof MutationObserver !== "undefined" && document.body) {
    observer = new MutationObserver(() => {
      tryScroll();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  const deadline = performance.now() + HASH_SCROLL_TIMEOUT_MS;
  const tick = () => {
    if (!active) return;
    if (tryScroll()) return;
    if (performance.now() >= deadline) {
      cleanup();
      return;
    }
    rafId = window.requestAnimationFrame(tick);
  };
  rafId = window.requestAnimationFrame(tick);

  timeoutId = window.setTimeout(cleanup, HASH_SCROLL_TIMEOUT_MS + 50);

  return cleanup;
}

export function shouldInterceptLinkClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  if (event.defaultPrevented) return false;
  if (event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  return true;
}

export interface SiteRouterState {
  route: SiteRoute;
  pathname: string;
  navigate: (to: string) => void;
}

export function useSiteRouter(): SiteRouterState {
  const [pathname, setPathname] = useState<string>(() => {
    if (typeof window === "undefined") return "/";
    return normalizePathname(window.location.pathname);
  });

  const cancelHashScrollRef = useRef<(() => void) | null>(null);

  const runHashScroll = useCallback((hash: string, smooth: boolean) => {
    cancelHashScrollRef.current?.();
    cancelHashScrollRef.current = scheduleHashScroll(hash, smooth);
  }, []);

  const route = parseRoute(pathname);

  // Trigger hash scroll on initial page load (e.g. /download#server-deploy)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.location.hash) {
      runHashScroll(window.location.hash, false);
    }
    return () => {
      cancelHashScrollRef.current?.();
      cancelHashScrollRef.current = null;
    };
  }, [runHashScroll]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const onPopState = () => {
      cancelHashScrollRef.current?.();
      cancelHashScrollRef.current = null;
      const nextPath = normalizePathname(window.location.pathname);
      const nextHash = window.location.hash;
      setPathname(nextPath);

      if (nextHash) {
        runHashScroll(nextHash, false);
      }
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [runHashScroll]);

  const navigate = useCallback(
    (to: string) => {
      if (typeof window === "undefined") return;

      cancelHashScrollRef.current?.();
      cancelHashScrollRef.current = null;

      if (to.startsWith("#")) {
        const currentPath = normalizePathname(window.location.pathname);
        if (currentPath !== "/") {
          window.history.pushState(null, "", `/${to}`);
          setPathname("/");
          runHashScroll(to, true);
        } else {
          window.history.pushState(null, "", `${currentPath}${to}`);
          runHashScroll(to, true);
        }
        return;
      }

      const hashIndex = to.indexOf("#");
      const rawPath = hashIndex >= 0 ? to.slice(0, hashIndex) : to;
      const hash = hashIndex >= 0 ? to.slice(hashIndex) : "";
      const nextPath = normalizePathname(rawPath || "/");
      const currentPath = normalizePathname(window.location.pathname);
      const targetUrl = `${nextPath}${hash}`;

      if (window.location.pathname + window.location.hash !== targetUrl) {
        window.history.pushState(null, "", targetUrl);
      }

      if (nextPath !== currentPath) {
        setPathname(nextPath);
        if (hash) {
          runHashScroll(hash, true);
        } else {
          scrollToTopInstant();
        }
        return;
      }

      if (hash) {
        runHashScroll(hash, true);
      } else {
        scrollToTopInstant();
      }
    },
    [runHashScroll],
  );

  return { route, pathname, navigate };
}
