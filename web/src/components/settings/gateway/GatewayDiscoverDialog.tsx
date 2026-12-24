import { Check, Search, X } from "lucide-react";

import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import {
  ToneInputGroup,
  ToneInputGroupAddon,
  ToneInputGroupText,
} from "@/components/ui/input-group";
import { useI18n } from "@/lib/i18n";
import type { DiscoveredModel } from "@/types";

export interface GatewayDiscoverDialogProps {
  open: boolean;
  onClose: () => void;
  discoverFilter: string;
  onDiscoverFilterChange: (value: string) => void;
  filteredCandidates: ReadonlyArray<DiscoveredModel>;
  selectedCandidateIds: ReadonlySet<string>;
  onToggleCandidate: (id: string, checked: boolean) => void;
  onSelectAllFiltered: () => void;
  onClearSelection: () => void;
  onApply: () => void;
}

export function GatewayDiscoverDialog({
  open,
  onClose,
  discoverFilter,
  onDiscoverFilterChange,
  filteredCandidates,
  selectedCandidateIds,
  onToggleCandidate,
  onSelectAllFiltered,
  onClearSelection,
  onApply,
}: GatewayDiscoverDialogProps) {
  const { toneLocale, t } = useI18n();

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={t("fabric.gw.fetchDialogTitle")}
      maxWidth="lg"
      locale={toneLocale}
      footer={
        <>
          <ToneButton variant="secondary" size="sm" onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            className="tone-tabular"
            disabled={selectedCandidateIds.size === 0}
            onClick={onApply}
          >
            <Check className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("fabric.gw.addSelected", { count: selectedCandidateIds.size })}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[180px] flex-1">
            <ToneInputGroup size="sm">
              <ToneInputGroupAddon align="inline-start">
                <Search
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneInputGroupAddon>
              <ToneInput
                size="sm"
                value={discoverFilter}
                onChange={(e) => onDiscoverFilterChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
                    e.preventDefault();
                  }
                }}
                placeholder={t("fabric.gw.fetchSearchPlaceholder")}
                aria-label={t("fabric.gw.fetchSearchPlaceholder")}
              />
              {discoverFilter.trim() && (
                <ToneInputGroupAddon align="inline-end" className="px-1.5">
                  <ToneInputGroupText className="tone-tabular px-1 text-[length:var(--tone-text-xs)]">
                    {filteredCandidates.length}
                  </ToneInputGroupText>
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="h-6 w-6"
                    aria-label={toneLocale === "zh" ? "清除筛选" : "Clear filter"}
                    onClick={() => onDiscoverFilterChange("")}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </ToneInputGroupAddon>
              )}
            </ToneInputGroup>
          </div>
          <ToneButton variant="ghost" size="xs" onClick={onSelectAllFiltered}>
            {t("fabric.gw.selectAll")}
          </ToneButton>
          <ToneButton variant="ghost" size="xs" onClick={onClearSelection}>
            {t("fabric.gw.clearSelection")}
          </ToneButton>
        </div>

        <div className="tone-scrollbar max-h-72 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]">
          {filteredCandidates.length === 0 ? (
            <p className="px-3 py-6 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("fabric.catalog.empty")}
            </p>
          ) : (
            filteredCandidates.map((model) => {
              const checked = selectedCandidateIds.has(model.id);
              return (
                <div key={model.id} className="flex items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <ToneCheckbox
                      checked={checked}
                      onCheckedChange={(val) => onToggleCandidate(model.id, Boolean(val))}
                      label={model.id}
                      labelClassName="break-all font-mono text-[length:var(--tone-text-xs)]"
                      locale={toneLocale}
                    />
                  </div>
                  {model.context_window ? (
                    <span className="shrink-0 font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {Math.round(model.context_window / 1000)}k
                    </span>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
    </ToneDialog>
  );
}
