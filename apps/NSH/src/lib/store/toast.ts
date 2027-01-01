/**
 * Headless ToastManager integration (JS Map preserves onAction callbacks; 100ms tick).
 */
import { signal } from "nsh";
import { ToastManager } from "nsh/base";
import { t } from "../i18n";
import type { ToastRecord } from "../types";
import { windowActive } from "./navigation";

export const toastManager = new ToastManager();
const toastActions = new Map<string, () => void>();
export const visibleToasts = signal<
  { id: string; record: ToastRecord; status: "starting" | "present" | "ending" }[]
>([]);
export const toastPaused = signal<boolean>(false);

let toastTickTimer: ReturnType<typeof setInterval> | null = null;

function syncToasts(): void {
  const entries = toastManager.visible(4);
  const activeIds = new Set(toastManager.entries().map((e) => e.id));
  for (const key of toastActions.keys()) {
    if (!activeIds.has(key)) toastActions.delete(key);
  }
  visibleToasts.set(
    entries.map((e) => {
      const serialized = e.value as ToastRecord;
      const onAction = toastActions.get(e.id);
      return {
        id: e.id,
        record: onAction ? { ...serialized, onAction } : serialized,
        status: e.status as "starting" | "present" | "ending",
      };
    }),
  );
  if (toastManager.isEmpty() && toastTickTimer) {
    clearInterval(toastTickTimer);
    toastTickTimer = null;
  }
}

function ensureToastTimer(): void {
  if (toastTickTimer) return;
  toastTickTimer = setInterval(() => {
    toastManager.advance(toastPaused() || !windowActive());
    syncToasts();
  }, 100);
}

export function pushToast(record: Omit<ToastRecord, "id"> & { id?: string }): string {
  const id = record.id ?? `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  if (record.onAction) {
    toastActions.set(id, record.onAction);
  }
  const { onAction: _fn, ...serializable } = record;
  toastManager.push(id, { ...serializable, id }, { timeout: record.timeout ?? 4200 });
  syncToasts();
  ensureToastTimer();
  return id;
}

export function dismissToast(id: string): void {
  toastActions.delete(id);
  toastManager.dismiss(id);
  syncToasts();
}

export function toastUndo(title: string, onUndo: () => void, description?: string): string {
  return pushToast({
    title,
    description,
    severity: "neutral",
    actionLabel: t("common.undo"),
    onAction: onUndo,
    timeout: 6000,
  });
}

export function cleanupToastTimer(): void {
  if (toastTickTimer) {
    clearInterval(toastTickTimer);
    toastTickTimer = null;
  }
}
