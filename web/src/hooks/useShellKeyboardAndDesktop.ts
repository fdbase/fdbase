import { type Dispatch, type MutableRefObject, type SetStateAction, useEffect } from "react";
import { tinykeys } from "tinykeys";

import { shellApi } from "@/api/shell";
import { getDesktopBridge } from "@/lib/desktop-bridge";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  type AppGate,
  buildDesktopAutoEnrollRequest,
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

  // Silent personal ComputeNode auto-enrollment after login in Desktop
  useEffect(() => {
    if (gate !== "ready" || !inDesktop || mustChangePassword || autoBindAttemptedRef.current) {
      return;
    }
    const bridge = getDesktopBridge();
    if (
      !bridge ||
      typeof bridge.getNodeBindingStatus !== "function" ||
      typeof bridge.bindNodeCredentials !== "function"
    ) {
      return;
    }
    autoBindAttemptedRef.current = true;
    let active = true;
    void (async () => {
      try {
        const [binding, info] = await Promise.all([
          bridge.getNodeBindingStatus(),
          typeof bridge.getAppInfo === "function" ? bridge.getAppInfo() : Promise.resolve(null),
        ]);
        if (!active || !binding || binding.bound) return;
        const enrolled = await shellApi.enrollComputeNode(buildDesktopAutoEnrollRequest(info));
        if (!active) return;
        await bridge.bindNodeCredentials({
          slug: enrolled.node.slug,
          nodeToken: enrolled.node_token,
        });
      } catch {
        // Silent best-effort auto-enrollment; manual bind remains available in Settings.
      }
    })();
    return () => {
      active = false;
    };
  }, [autoBindAttemptedRef, gate, inDesktop, mustChangePassword]);
}
