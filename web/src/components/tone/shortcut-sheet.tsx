"use client";

/* @tone-ui-primitive */

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";
import { ToneKbd } from "@/components/ui/kbd";
import type { ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";
import { Search } from "lucide-react";
import * as React from "react";

export interface ToneShortcutBinding {
  id: string;
  /** e.g. "mod+k", "shift+?", "g i", "t" */
  keys: string;
  label: string;
  group?: string;
  enabled?: boolean;
  allowInInput?: boolean;
  handler: (event: KeyboardEvent) => void;
}

interface RegisteredShortcutMeta {
  id: string;
  keys: string;
  label: string;
  group: string;
  enabled: boolean;
}

interface ShortcutContextValue {
  register: (binding: ToneShortcutBinding) => () => void;
  shortcuts: ReadonlyArray<RegisteredShortcutMeta>;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  isMac: boolean;
}

const ShortcutContext = React.createContext<ShortcutContextValue | null>(null);

export function formatToneShortcutTokens(keys: string, isMac: boolean): string[] {
  return keys
    .trim()
    .split(/\s+/)
    .flatMap((stroke, strokeIdx, arr) => {
      const tokens = stroke.split("+").map((t) => {
        const lower = t.toLowerCase();
        if (lower === "mod") return isMac ? "⌘" : "Ctrl";
        if (lower === "shift") return isMac ? "⇧" : "Shift";
        if (lower === "alt") return isMac ? "⌥" : "Alt";
        if (lower === "esc") return "Esc";
        if (lower === "enter") return "↵";
        return t.toUpperCase();
      });
      return strokeIdx < arr.length - 1 ? [...tokens, "then"] : tokens;
    });
}

export function useToneShortcutRegistry() {
  const ctx = React.useContext(ShortcutContext);
  if (!ctx) {
    return {
      shortcuts: [] as ReadonlyArray<RegisteredShortcutMeta>,
      sheetOpen: false,
      setSheetOpen: () => {},
      isMac: true,
    };
  }
  return {
    shortcuts: ctx.shortcuts,
    sheetOpen: ctx.sheetOpen,
    setSheetOpen: ctx.setSheetOpen,
    isMac: ctx.isMac,
  };
}

export interface ToneShortcutSheetProps {
  open?: boolean;
  onClose?: () => void;
  extraShortcuts?: ReadonlyArray<{ id: string; keys: string; label: string; group?: string }>;
  locale?: ToneLocale;
}

export function ToneShortcutSheet({
  open: controlledOpen,
  onClose,
  extraShortcuts = [],
  locale: localeProp,
}: ToneShortcutSheetProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const { shortcuts, sheetOpen, setSheetOpen, isMac } = useToneShortcutRegistry();
  const [query, setQuery] = React.useState("");

  const isOpen = controlledOpen !== undefined ? controlledOpen : sheetOpen;
  const handleClose = () => {
    if (onClose) onClose();
    else setSheetOpen(false);
  };

  const merged = React.useMemo(() => {
    const map = new Map<string, { id: string; keys: string; label: string; group: string }>();
    for (const s of shortcuts) {
      if (s.enabled) map.set(s.id, { id: s.id, keys: s.keys, label: s.label, group: s.group });
    }
    for (const s of extraShortcuts) {
      map.set(s.id, {
        id: s.id,
        keys: s.keys,
        label: s.label,
        group: s.group ?? (isZh ? "通用" : "General"),
      });
    }
    if (!map.has("tone-sheet-toggle")) {
      map.set("tone-sheet-toggle", {
        id: "tone-sheet-toggle",
        keys: "shift+?",
        label: isZh ? "打开快捷键速查表" : "Toggle shortcuts sheet",
        group: isZh ? "系统" : "System",
      });
    }
    return [...map.values()];
  }, [shortcuts, extraShortcuts, isZh]);

  const grouped = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const groups = new Map<string, Array<{ id: string; keys: string; label: string }>>();
    for (const item of merged) {
      if (q && !`${item.label} ${item.keys} ${item.group}`.toLowerCase().includes(q)) continue;
      const list = groups.get(item.group) ?? [];
      list.push(item);
      groups.set(item.group, list);
    }
    return [...groups.entries()];
  }, [merged, query]);

  return (
    <ToneDialog
      open={isOpen}
      onClose={handleClose}
      maxWidth="md"
      title={isZh ? "键盘快捷键" : "Keyboard Shortcuts"}
    >
      <div data-slot="tone-shortcut-sheet" className="space-y-4">
        <ToneInput
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          clearable
          onClear={() => setQuery("")}
          leadingIcon={<Search size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          placeholder={isZh ? "搜索快捷键或动作..." : "Filter shortcuts..."}
        />

        <div className="tone-scrollbar max-h-[min(340px,calc(60dvh-var(--tone-keyboard-inset)))] space-y-4 overflow-y-auto pe-1">
          {grouped.length === 0 ? (
            <div
              style={{ fontSize: "var(--tone-text-sm)" }}
              className="py-6 text-center text-[var(--tone-ink-muted)]"
            >
              {isZh ? "未找到匹配的快捷键" : "No matching shortcuts"}
            </div>
          ) : (
            grouped.map(([group, items]) => (
              <div key={group} className="space-y-1.5">
                <div
                  style={{ fontSize: "var(--tone-text-sm)" }}
                  className="font-semibold text-[var(--tone-ink-muted)]"
                >
                  {group}
                </div>
                <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)]">
                  {items.map((item) => {
                    const tokens = formatToneShortcutTokens(item.keys, isMac);
                    return (
                      <div
                        key={item.id}
                        className="flex min-w-0 items-center justify-between gap-3 px-3 py-2.5"
                      >
                        <span
                          style={{ fontSize: "var(--tone-text-caption)" }}
                          className="min-w-0 flex-1 break-words text-[var(--tone-ink)]"
                        >
                          {item.label}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1">
                          {tokens.map((tok, idx) =>
                            tok === "then" ? (
                              <span
                                key={`${tok}-${idx}`}
                                style={{ fontSize: "var(--tone-text-sm)" }}
                                className="px-0.5 text-[var(--tone-ink-muted)]"
                              >
                                {isZh ? "后" : "then"}
                              </span>
                            ) : (
                              <ToneKbd key={`${tok}-${idx}`}>{tok}</ToneKbd>
                            ),
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </ToneDialog>
  );
}
