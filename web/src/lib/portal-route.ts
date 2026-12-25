import { useEffect, useState } from "react";

const PORTAL_HASH_RE = /^#\/?p\/([^/?#]+)/;

/**
 * Extracts the public portal token from a hash URL (`#/p/{token}`).
 * Tokens stay in the URL fragment (never sent to servers via Referer or access logs)
 * and are held in memory by `PublicPortalView` for `X-Portal-Token` requests.
 */
export function parsePortalTokenFromHash(hash?: string): string | null {
  const rawHash =
    typeof hash === "string" ? hash : typeof window !== "undefined" ? window.location.hash : "";
  const match = PORTAL_HASH_RE.exec(rawHash.trim());
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]).trim() || null;
  } catch {
    return match[1].trim() || null;
  }
}

/**
 * Extracts an optional initial document path query from `#/p/{token}?doc=...`.
 */
export function parsePortalDocParamFromHash(hash?: string): string | null {
  const rawHash =
    typeof hash === "string" ? hash : typeof window !== "undefined" ? window.location.hash : "";
  const qIdx = rawHash.indexOf("?");
  if (qIdx < 0) return null;
  const params = new URLSearchParams(rawHash.slice(qIdx + 1));
  const raw = params.get("doc")?.trim();
  return raw || null;
}

/**
 * Builds the shareable hash URL (`${origin}/#/p/${token}`) for a newly created portal link.
 */
export function buildPortalShareUrl(token: string, origin?: string): string {
  const base =
    typeof origin === "string" && origin.trim()
      ? origin.replace(/\/+$/, "")
      : typeof window !== "undefined"
        ? window.location.origin.replace(/\/+$/, "")
        : "";
  return `${base}/#/p/${encodeURIComponent(token.trim())}`;
}

/**
 * Subscribes to `hashchange` / `popstate` and returns the active `#/p/{token}` portal token,
 * or `null` when the browser is on a normal authenticated/form route.
 */
export function usePortalHashToken(): string | null {
  const [token, setToken] = useState<string | null>(() => parsePortalTokenFromHash());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setToken(parsePortalTokenFromHash());
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  return token;
}
