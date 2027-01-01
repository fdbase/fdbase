import { useCallback, useEffect, useRef, useState } from 'react';

export type PrimaryWebNavKey = 'chat' | 'kb' | 'tables';

export const DEFAULT_WEB_NAV_ORDER: readonly PrimaryWebNavKey[] = [
  'chat',
  'kb',
  'tables',
] as const;

const STORAGE_KEY = 'fdbase.navOrder.v1';
const VALID_SET = new Set<PrimaryWebNavKey>(DEFAULT_WEB_NAV_ORDER);
const DRAG_THRESHOLD_PX = 6;
const CANCEL_DX_PX = 90;
export const WEB_NAV_STEP_PX = 44; // 40px button + 4px gap

export function sanitizeWebNavOrder(raw: unknown): PrimaryWebNavKey[] {
  const seen = new Set<PrimaryWebNavKey>();
  const out: PrimaryWebNavKey[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && VALID_SET.has(item as PrimaryWebNavKey)) {
        const key = item as PrimaryWebNavKey;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      }
    }
  }
  for (const fallback of DEFAULT_WEB_NAV_ORDER) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      out.push(fallback);
    }
  }
  return out;
}

export function reorderWebNavList<T>(
  list: readonly T[],
  fromIdx: number,
  toIdx: number,
): T[] {
  if (
    fromIdx === toIdx ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= list.length ||
    toIdx >= list.length
  ) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIdx, 1);
  if (moved === undefined) return [...list];
  next.splice(toIdx, 0, moved);
  return next;
}

export function loadWebNavOrder(): PrimaryWebNavKey[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [...DEFAULT_WEB_NAV_ORDER];
    return sanitizeWebNavOrder(JSON.parse(raw));
  } catch {
    return [...DEFAULT_WEB_NAV_ORDER];
  }
}

export function saveWebNavOrder(order: readonly PrimaryWebNavKey[]): void {
  try {
    const sanitized = sanitizeWebNavOrder(order);
    const isDefault = sanitized.every(
      (k, idx) => k === DEFAULT_WEB_NAV_ORDER[idx],
    );
    if (isDefault) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitized));
    }
  } catch {
    // ignore storage quota/privacy mode errors
  }
}

export interface WebNavDragState {
  key: PrimaryWebNavKey;
  originIdx: number;
  targetIdx: number;
  dx: number;
  dy: number;
  cancelled: boolean;
}

export function useWebNavMagneticOrder(
  visibleKeys: readonly PrimaryWebNavKey[],
) {
  const [order, setOrder] = useState<PrimaryWebNavKey[]>(() =>
    loadWebNavOrder(),
  );
  const [drag, setDrag] = useState<WebNavDragState | null>(null);
  const pendingRef = useRef<{
    key: PrimaryWebNavKey;
    pointerId: number;
    startX: number;
    startY: number;
    originIdx: number;
    active: boolean;
  } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const visibleRef = useRef(visibleKeys);
  visibleRef.current = visibleKeys;

  const isCustomOrder = order.some(
    (k, idx) => k !== DEFAULT_WEB_NAV_ORDER[idx],
  );

  const cancelDrag = useCallback(() => {
    pendingRef.current = null;
    setDrag(null);
    suppressClickUntilRef.current = Date.now() + 180;
  }, []);

  useEffect(() => {
    if (!drag) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelDrag();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drag, cancelDrag]);

  const commitMove = useCallback(
    (key: PrimaryWebNavKey, targetVisibleIdx: number) => {
      const visible = visibleRef.current;
      const fromVisible = visible.indexOf(key);
      if (fromVisible < 0) return;
      const clamped = Math.max(0, Math.min(targetVisibleIdx, visible.length - 1));
      if (fromVisible === clamped) return;
      const nextVisible = reorderWebNavList(visible, fromVisible, clamped);
      const visibleSet = new Set<PrimaryWebNavKey>(visible);
      setOrder((prev) => {
        let cursor = 0;
        const merged = prev.map((entry) => {
          if (visibleSet.has(entry)) {
            const replacement = nextVisible[cursor];
            cursor += 1;
            return replacement ?? entry;
          }
          return entry;
        });
        const sanitized = sanitizeWebNavOrder(merged);
        saveWebNavOrder(sanitized);
        return sanitized;
      });
    },
    [],
  );

  const resetOrder = useCallback(() => {
    const defaults = [...DEFAULT_WEB_NAV_ORDER];
    setOrder(defaults);
    saveWebNavOrder(defaults);
  }, []);

  const bindItemPointer = useCallback(
    (key: PrimaryWebNavKey) => ({
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        if (event.button !== 0 || visibleRef.current.length <= 1) return;
        const originIdx = visibleRef.current.indexOf(key);
        if (originIdx < 0) return;
        pendingRef.current = {
          key,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          originIdx,
          active: false,
        };
      },
      onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
        const p = pendingRef.current;
        if (!p || p.key !== key || p.pointerId !== event.pointerId) return;
        const dx = event.clientX - p.startX;
        const dy = event.clientY - p.startY;
        if (!p.active) {
          if (
            Math.abs(dy) < DRAG_THRESHOLD_PX ||
            Math.abs(dy) < Math.abs(dx) * 0.65
          ) {
            return;
          }
          p.active = true;
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // ignore synthetic events
          }
        }
        const cancelled = Math.abs(dx) > CANCEL_DX_PX;
        const count = visibleRef.current.length;
        const rawTarget = p.originIdx + Math.round(dy / WEB_NAV_STEP_PX);
        const targetIdx = cancelled
          ? p.originIdx
          : Math.max(0, Math.min(rawTarget, count - 1));
        setDrag({
          key,
          originIdx: p.originIdx,
          targetIdx,
          dx,
          dy,
          cancelled,
        });
      },
      onPointerUp: (event: React.PointerEvent<HTMLElement>) => {
        const p = pendingRef.current;
        if (!p || p.key !== key || p.pointerId !== event.pointerId) return;
        const wasActive = p.active;
        pendingRef.current = null;
        if (!wasActive) return;
        suppressClickUntilRef.current = Date.now() + 180;
        const dx = event.clientX - p.startX;
        const dy = event.clientY - p.startY;
        const cancelled = Math.abs(dx) > CANCEL_DX_PX;
        const count = visibleRef.current.length;
        const targetIdx = Math.max(
          0,
          Math.min(p.originIdx + Math.round(dy / WEB_NAV_STEP_PX), count - 1),
        );
        setDrag(null);
        if (!cancelled && targetIdx !== p.originIdx) {
          commitMove(key, targetIdx);
        }
      },
      onPointerCancel: () => {
        if (pendingRef.current?.key === key) {
          cancelDrag();
        }
      },
    }),
    [cancelDrag, commitMove],
  );

  const shouldSuppressClick = useCallback(
    () => drag !== null || Date.now() < suppressClickUntilRef.current,
    [drag],
  );

  const getItemOffsetY = useCallback(
    (key: PrimaryWebNavKey, index: number): number => {
      if (!drag || drag.cancelled) return 0;
      if (drag.key === key) return drag.dy;
      if (
        drag.originIdx < drag.targetIdx &&
        index > drag.originIdx &&
        index <= drag.targetIdx
      ) {
        return -WEB_NAV_STEP_PX;
      }
      if (
        drag.originIdx > drag.targetIdx &&
        index >= drag.targetIdx &&
        index < drag.originIdx
      ) {
        return WEB_NAV_STEP_PX;
      }
      return 0;
    },
    [drag],
  );

  return {
    order,
    isCustomOrder,
    drag,
    resetOrder,
    bindItemPointer,
    shouldSuppressClick,
    getItemOffsetY,
  };
}
