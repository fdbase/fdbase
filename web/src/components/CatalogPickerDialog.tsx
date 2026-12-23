import { Check, Plus, Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { CatalogRadarEmptySvg } from "@/components/fabric-visuals/CatalogRadarEmptySvg";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import {
  ToneInputGroup,
  ToneInputGroupAddon,
  ToneInputGroupText,
} from "@/components/ui/input-group";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSpinner } from "@/components/ui/spinner";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { FALLBACK_GATEWAY_PRESETS, resolveCatalogGroup } from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { CatalogEntry } from "@/types";

import { ProviderLogo } from "./ProviderLogo";

type CatalogFilterGroup = "all" | "domestic" | "global" | "gateway" | "local";

export interface CatalogPickerDialogProps {
  open: boolean;
  onClose: () => void;
  onSelect: (entry: CatalogEntry) => void;
  onSelectCustom?: () => void;
  selectedSlug?: string;
  title?: string;
}

let cachedCatalog: CatalogEntry[] | null = null;

export function CatalogPickerDialog({
  open,
  onClose,
  onSelect,
  onSelectCustom,
  selectedSlug,
  title,
}: CatalogPickerDialogProps) {
  const { locale, toneLocale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [isComposing, setIsComposing] = useState(false);
  const [group, setGroup] = useState<CatalogFilterGroup>("all");
  const [items, setItems] = useState<CatalogEntry[]>(
    () => cachedCatalog ?? (FALLBACK_GATEWAY_PRESETS as CatalogEntry[]),
  );
  const [catalogLoaded, setCatalogLoaded] = useState<boolean>(() => Boolean(cachedCatalog));
  const [showMore, setShowMore] = useState(false);

  useEffect(() => {
    if (!open || cachedCatalog) return;
    let active = true;
    api
      .searchGatewayCatalog({ limit: 500 })
      .then((res) => {
        if (!active) return;
        if (res.items.length > 0) {
          cachedCatalog = res.items;
          setItems(res.items);
        }
      })
      .catch(() => {
        // Keep fallback presets when offline.
      })
      .finally(() => {
        if (active) setCatalogLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [open]);

  const loading = open && !catalogLoaded && items.length === 0;

  // Debounced server search when query is non-empty (falls back to client filter if offline)
  const [remoteSearch, setRemoteSearch] = useState<{
    query: string;
    items: CatalogEntry[];
  } | null>(null);

  useEffect(() => {
    if (!open || isComposing) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    let active = true;
    const timer = window.setTimeout(() => {
      api
        .searchGatewayCatalog({ q: trimmed, limit: 120 })
        .then((res) => {
          if (active) setRemoteSearch({ query: trimmed, items: res.items });
        })
        .catch(() => {
          if (active) setRemoteSearch(null);
        });
    }, 160);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [isComposing, open, query]);

  const remoteResults =
    remoteSearch && remoteSearch.query === query.trim() ? remoteSearch.items : null;

  function handleClose() {
    setQuery("");
    setShowMore(false);
    setRemoteSearch(null);
    onClose();
  }

  const groupOptions = useMemo<ReadonlyArray<ToneTabItem<CatalogFilterGroup>>>(
    () =>
      locale === "zh-CN"
        ? [
            { value: "all", label: t("fabric.catalog.all") },
            { value: "domestic", label: t("fabric.setup.group.domestic") },
            { value: "global", label: t("fabric.setup.group.global") },
            { value: "gateway", label: t("fabric.setup.group.gateway") },
            { value: "local", label: t("fabric.setup.group.local") },
          ]
        : [
            { value: "all", label: t("fabric.catalog.all") },
            { value: "global", label: t("fabric.setup.group.global") },
            { value: "domestic", label: t("fabric.setup.group.domestic") },
            { value: "gateway", label: t("fabric.setup.group.gateway") },
            { value: "local", label: t("fabric.setup.group.local") },
          ],
    [locale, t],
  );

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    const source = trimmed && remoteResults !== null ? remoteResults : items;
    return source.filter((entry) => {
      if (group !== "all" && resolveCatalogGroup(entry) !== group) return false;
      if (!trimmed || remoteResults !== null) return true;
      const hay = [
        entry.slug,
        entry.name,
        entry.name_zh ?? "",
        entry.base_url,
        ...(entry.aliases ?? []),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(trimmed);
    });
  }, [group, items, query, remoteResults]);

  const { curated, more } = useMemo(() => {
    const curatedList: CatalogEntry[] = [];
    const moreList: CatalogEntry[] = [];
    for (const entry of filtered) {
      if (entry.tier === "curated" || !entry.tier) {
        curatedList.push(entry);
      } else {
        moreList.push(entry);
      }
    }
    return { curated: curatedList, more: moreList };
  }, [filtered]);

  const isSearching = query.trim().length > 0;
  const visiblePrimary = isSearching ? filtered : curated;

  const renderRow = (entry: CatalogEntry) => {
    const active = selectedSlug === entry.slug;
    const displayName = locale === "zh-CN" && entry.name_zh ? entry.name_zh : entry.name;
    return (
      <ToneListCell
        key={entry.slug}
        showChevron={false}
        onClick={() => {
          onSelect(entry);
          handleClose();
        }}
        leadingIcon={
          <ProviderLogo
            name={displayName}
            iconPath={entry.icon_path}
            iconTone={entry.icon_tone}
            iconFrame={entry.icon_frame}
            size={20}
          />
        }
        title={
          <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
            {displayName}
          </span>
        }
        trailing={
          active ? (
            <Check
              className="h-4 w-4 shrink-0 text-[var(--tone-ink)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ) : undefined
        }
        className={toneCn(
          "min-h-[44px] rounded-[var(--tone-radius-md)] px-3 py-1.5",
          active &&
            "bg-[var(--tone-bg-selected)] shadow-[inset_0_0_0_1px_var(--tone-border-strong)]",
        )}
      />
    );
  };

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !isImeComposing(e) && !isComposing) {
      if (filtered.length === 1) {
        e.preventDefault();
        onSelect(filtered[0]);
        handleClose();
      }
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={handleClose}
      title={title ?? t("fabric.catalog.title")}
      maxWidth="xl"
      locale={toneLocale}
      footer={
        onSelectCustom ? (
          <div className="flex w-full items-center justify-start">
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => {
                onSelectCustom();
                handleClose();
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("fabric.catalog.custom")}
            </ToneButton>
          </div>
        ) : undefined
      }
    >
      <div className="min-w-0 max-w-full space-y-3">
        <div className="min-w-0 space-y-2.5">
          <ToneInputGroup size="sm">
            <ToneInputGroupAddon align="inline-start">
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneInputGroupAddon>
            <ToneInput
              size="sm"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              onKeyDown={handleSearchKeyDown}
              placeholder={t("fabric.catalog.searchPlaceholder")}
              aria-label={t("fabric.catalog.searchPlaceholder")}
              autoFocus
            />
            {query.trim() && (
              <ToneInputGroupAddon align="inline-end" className="px-1.5">
                <ToneInputGroupText className="tone-tabular px-1 text-[length:var(--tone-text-xs)]">
                  {filtered.length}
                </ToneInputGroupText>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target h-6 w-6"
                  aria-label={toneLocale === "zh" ? "清除搜索" : "Clear search"}
                  onClick={() => setQuery("")}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </ToneInputGroupAddon>
            )}
          </ToneInputGroup>
          <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
            <ToneTabs
              aria-label={t("fabric.catalog.title")}
              size="sm"
              items={groupOptions}
              value={group}
              onChange={setGroup}
              locale={toneLocale}
              rootClassName="max-w-full"
            />
          </div>
        </div>

        <ToneScrollArea className="h-[min(52dvh,340px)] min-w-0" viewportClassName="pr-0.5">
          {loading && items.length <= FALLBACK_GATEWAY_PRESETS.length ? (
            <div className="flex h-[min(52dvh,340px)] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          ) : filtered.length === 0 ? (
            <ToneEmptyState
              compact
              icon={<CatalogRadarEmptySvg size={64} />}
              title={t("fabric.catalog.empty")}
              action={
                query.trim() ? (
                  <ToneButton variant="secondary" size="sm" onClick={() => setQuery("")}>
                    {toneLocale === "zh" ? "清除搜索" : "Clear search"}
                  </ToneButton>
                ) : undefined
              }
              className="h-[min(52dvh,340px)]"
            />
          ) : (
            <div className="min-w-0 space-y-2">
              <div className="grid min-w-0 gap-1 sm:grid-cols-2">
                {visiblePrimary.map(renderRow)}
              </div>

              {!isSearching && more.length > 0 && (
                <div className="min-w-0 space-y-2 pt-1">
                  <ToneSeparator />
                  <ToneCollapsible
                    open={showMore}
                    onOpenChange={setShowMore}
                    trigger={
                      <span className="tone-tabular">
                        {t("fabric.catalog.moreCount", { count: more.length })}
                      </span>
                    }
                  >
                    <div className="grid min-w-0 gap-1 sm:grid-cols-2">{more.map(renderRow)}</div>
                  </ToneCollapsible>
                </div>
              )}
            </div>
          )}
        </ToneScrollArea>
      </div>
    </ToneDialog>
  );
}
