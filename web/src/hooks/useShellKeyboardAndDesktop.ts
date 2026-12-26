import { type Dispatch, type MutableRefObject, type SetStateAction, useEffect } from "react";
import { tinykeys } from "tinykeys";

import { shellApi } from "@/api/shell";
import { apiOps } from "@/lib/api-ops";
import { getDesktopBridge } from "@/lib/desktop-bridge";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  type AppGate,
  buildDesktopAutoEnrollRequest,
  canBindDesktopVfsTokenForView,
  isDesktopOriginAligned,
  isEditableEventTarget,
} from "@/shell/app-shell-utils";

export interface UseShellKeyboardAndDesktopParams {
  gate: AppGate;
  inDesktop: boolean;
  mustChangePassword: boolean;
  autoBindAttemptedRef: MutableRefObject<boolean>;
  togglePalette: () => void;
  setShortcutsMounted: Dispatch<SetStateAction<boolean>>;
  setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  handleNavigateUri: FdbNavigateHandler;
}

export function useShellKeyboardAndDesktop({
  gate,
  inDesktop,
  mustChangePassword,
  autoBindAttemptedRef,
  togglePalette,
  setShortcutsMounted,
  setShortcutsOpen,
  handleNavigateUri,
}: UseShellKeyboardAndDesktopParams): void {
  // Global ⌘K / Ctrl+K Command Palette & ? / ⌘/ Shortcut Sheet
  useEffect(() => {
    if (gate !== "ready") return;
    const unsubscribe = tinykeys(window, {
      "$mod+KeyK": (event) => {
        if (isImeComposing(event)) return;
        event.preventDefault();
        togglePalette();
      },
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === "/") {
        event.preventDefault();
        setShortcutsMounted(true);
        setShortcutsOpen((prev) => !prev);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "?") return;
      if (isEditableEventTarget(event.target)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      setShortcutsMounted(true);
      setShortcutsOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unsubscribe();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [gate, setShortcutsMounted, setShortcutsOpen, togglePalette]);

  // Desktop deep-link listener
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onDeepLink !== "function") return;
    return bridge.onDeepLink((link) => {
      const target = link?.raw || link?.uri || link?.routePath;
      if (target) handleNavigateUri(target);
    });
  }, [handleNavigateUri]);

  // Silent personal ComputeNode auto-enrollment & Desktop VFS token bind after login in Desktop
  useEffect(() => {
    if (gate !== "ready" || !inDesktop || mustChangePassword || autoBindAttemptedRef.current) {
      return;
    }
    const bridge = getDesktopBridge();
    if (!bridge) {
      return;
    }
    const canBindNode =
      typeof bridge.getNodeBindingStatus === "function" &&
      typeof bridge.bindNodeCredentials === "function";
    const canBindVfs = typeof bridge.bindServerVfsToken === "function";
    if (!canBindNode && !canBindVfs) {
      return;
    }
    autoBindAttemptedRef.current = true;
    let active = true;
    void (async () => {
      try {
        const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
        const [binding, info, activeServer, serverMeta] = await Promise.all([
          canBindNode ? bridge.getNodeBindingStatus().catch(() => null) : Promise.resolve(null),
          typeof bridge.getAppInfo === "function"
            ? bridge.getAppInfo().catch(() => null)
            : Promise.resolve(null),
          canBindVfs && typeof bridge.getActiveServer === "function"
            ? bridge.getActiveServer().catch(() => null)
            : Promise.resolve(null),
          typeof bridge.getServerMeta === "function"
            ? bridge.getServerMeta().catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!active) return;

        // Bind a scoped VFS token for Watch-Folder uploads only when this view's origin
        // matches the unbound Desktop workspace (prevents cross-tab or cross-origin PAT mismatch).
        if (
          canBindVfs &&
          canBindDesktopVfsTokenForView({
            windowOrigin: currentOrigin,
            serverMeta,
            activeServer,
            requireUnboundActiveServer: true,
          })
        ) {
          try {
            const rawHost = info?.hostname?.trim() ?? "";
            const tokenName = rawHost
              ? rawHost.toLowerCase().startsWith("desktop:")
                ? rawHost
                : `Desktop: ${rawHost}`
              : "Desktop: FDBase Desktop";
            const minted = await apiOps.createAuthToken({
              name: tokenName,
              scopes: ["desktop", "read", "write"],
              expires_in_days: 90,
            });
            if (active && minted?.raw_token) {
              await bridge.bindServerVfsToken?.(minted.raw_token);
            }
          } catch {
            // Silent best-effort VFS token bind; user can re-authorize from Desktop Preferences.
          }
        }

        const viewOriginAligned =
          !serverMeta?.serverOrigin ||
          isDesktopOriginAligned(currentOrigin, serverMeta.serverOrigin);
        if (canBindNode && viewOriginAligned && binding && !binding.bound) {
          const enrolled = await shellApi.enrollComputeNode(buildDesktopAutoEnrollRequest(info));
          if (!active) return;
          await bridge.bindNodeCredentials({
            slug: enrolled.node.slug,
            nodeToken: enrolled.node_token,
          });
        }
      } catch {
        // Silent best-effort auto-enrollment; manual bind remains available in Settings.
      }
    })();
    return () => {
      active = false;
    };
  }, [autoBindAttemptedRef, gate, inDesktop, mustChangePassword]);
}
