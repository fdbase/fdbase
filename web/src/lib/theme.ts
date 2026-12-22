import { useCallback, useEffect, useState } from "react";

export type ColorModePreference = "light" | "dark" | "system";

const STORAGE_KEY = "fdbase-color-mode";
const TONE_STORAGE_KEY = "tone-ui-color-mode";

function resolveEffectiveMode(pref: ColorModePreference): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function applyColorModeToDocument(pref: ColorModePreference): void {
  if (typeof document === "undefined") return;
  const resolved = resolveEffectiveMode(pref);
  const root = document.documentElement;
  if (resolved === "dark") {
    root.classList.add("dark");
    root.setAttribute("data-theme", "dark");
    root.setAttribute("data-tone-mode", "dark");
    root.setAttribute("data-tn-mode", "dark");
    root.style.colorScheme = "dark";
  } else {
    root.classList.remove("dark");
    root.setAttribute("data-theme", "light");
    root.removeAttribute("data-tone-mode");
    root.removeAttribute("data-tn-mode");
    root.style.colorScheme = "light";
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const bgToken = window.getComputedStyle(root).getPropertyValue("--tone-bg").trim();
    if (bgToken) {
      meta.setAttribute("content", bgToken);
    }
  }
}

function readStoredPreference(): ColorModePreference {
  if (typeof window === "undefined") return "system";
  try {
    const urlMode = new URLSearchParams(window.location.search).get("mode");
    if (urlMode === "light" || urlMode === "dark") return urlMode;
  } catch {
    // Ignore URL parsing errors.
  }
  try {
    const raw =
      window.localStorage.getItem(STORAGE_KEY) || window.localStorage.getItem(TONE_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return "system";
}

export function useToneColorMode() {
  const [preference, setPreferenceState] = useState<ColorModePreference>(readStoredPreference);

  const setPreference = useCallback((next: ColorModePreference) => {
    setPreferenceState(next);
    try {
      if (next === "system") {
        window.localStorage.removeItem(STORAGE_KEY);
        window.localStorage.removeItem(TONE_STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, next);
        window.localStorage.setItem(TONE_STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage write errors in restricted contexts.
    }
    applyColorModeToDocument(next);
  }, []);

  useEffect(() => {
    applyColorModeToDocument(preference);
    if (preference !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyColorModeToDocument("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [preference]);

  return { preference, setPreference };
}
