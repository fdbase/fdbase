import type { PortalTreeNode } from "@/lib/api-kb-portal";

export const PORTAL_DOC_LINK_PREFIX = "#portal-doc/";

/**
 * Extracts a portal-relative document path from a server-rewritten internal portal link
 * (`#portal-doc/<url-encoded-rel-path>` or `#portal-doc/<rel-path>#<section-anchor>`).
 * Strips any trailing `#anchor` / `?query` before decoding. Returns `null` for unrelated hrefs.
 */
export function parsePortalInternalDocHref(href: string | null | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith(PORTAL_DOC_LINK_PREFIX)) return null;
  let raw = trimmed.slice(PORTAL_DOC_LINK_PREFIX.length);
  const hashIdx = raw.indexOf("#");
  if (hashIdx >= 0) {
    raw = raw.slice(0, hashIdx);
  }
  const queryIdx = raw.indexOf("?");
  if (queryIdx >= 0) {
    raw = raw.slice(0, queryIdx);
  }
  raw = raw.trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).replace(/^\/+/, "") || null;
  } catch {
    return raw.replace(/^\/+/, "") || null;
  }
}

/**
 * Finds the first readable document path in a portal tree (depth-first).
 */
export function findFirstPortalDocPath(nodes: ReadonlyArray<PortalTreeNode>): string | null {
  for (const node of nodes) {
    if (!node.is_dir && node.path) return node.path;
    if (node.children?.length) {
      const found = findFirstPortalDocPath(node.children);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Collects all directory paths in a portal tree so initial navigation expands cleanly.
 */
export function collectPortalDirPaths(nodes: ReadonlyArray<PortalTreeNode>): string[] {
  const dirs: string[] = [];
  for (const node of nodes) {
    if (node.is_dir && node.path) {
      dirs.push(node.path);
    }
    if (node.children?.length) {
      dirs.push(...collectPortalDirPaths(node.children));
    }
  }
  return dirs;
}

/**
 * Formats an ISO timestamp into a clean locale-aware date/time string.
 */
export function formatPortalTimestamp(raw: string | undefined, locale: string): string {
  if (!raw) return "";
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale.startsWith("zh") ? "zh-CN" : "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(dt);
  } catch {
    return raw.slice(0, 10);
  }
}
