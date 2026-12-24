import { List } from "lucide-react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { WikiHeadingItem } from "./wiki-nodes-core";

export interface WikiTocSidebarProps {
  headings: ReadonlyArray<WikiHeadingItem>;
  activeId?: string | null;
  onSelectHeading: (item: WikiHeadingItem, index: number) => void;
  className?: string;
}

export function WikiTocSidebar({
  headings,
  activeId,
  onSelectHeading,
  className,
}: WikiTocSidebarProps) {
  const { t } = useI18n();

  if (headings.length === 0) return null;

  return (
    <aside
      aria-label={t("wiki.toc.title")}
      className={toneCn(
        "hidden w-52 shrink-0 border-l border-[var(--tone-border-subtle)] pl-3 lg:block",
        className,
      )}
    >
      <div className="sticky top-2 space-y-1.5">
        <div className="flex items-center gap-1.5 px-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
          <List className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{t("wiki.toc.title")}</span>
        </div>
        <nav className="tone-scrollbar max-h-[420px] space-y-0.5 overflow-y-auto pr-1">
          {headings.map((item, idx) => {
            const isActive = activeId === item.id;
            return (
              <button
                key={`${item.id}-${idx}`}
                type="button"
                onClick={() => onSelectHeading(item, idx)}
                className={toneCn(
                  "tone-focus block w-full truncate rounded-[var(--tone-radius-sm)] px-2 py-1 text-left text-[length:var(--tone-text-xs)] transition-colors",
                  item.level === 2 && "pl-4",
                  item.level === 3 && "pl-6",
                  isActive
                    ? "bg-[var(--tone-bg-hover)] font-medium text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-subtle)] hover:text-[var(--tone-ink)]",
                )}
                title={item.text}
              >
                {item.text}
              </button>
            );
          })}
        </nav>
      </div>
    </aside>
  );
}
