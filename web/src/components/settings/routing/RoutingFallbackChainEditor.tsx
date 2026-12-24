import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { FallbackTarget } from "@/types";

import {
  type AliasSlotDraft,
  CUSTOM_MODEL_SENTINEL,
  removeFallbackHop,
  reorderFallbackChain,
} from "./routing-utils";

export interface RoutingFallbackChainEditorProps {
  aliasKey: string;
  fallbackChain: ReadonlyArray<FallbackTarget>;
  providerOptions: ReadonlyArray<ToneSelectOption>;
  modelsForProvider: (providerId: string) => string[];
  canSave: boolean;
  onUpdateDraft: (updater: (prev: AliasSlotDraft) => AliasSlotDraft) => void;
  onSave: () => void;
}

export function RoutingFallbackChainEditor({
  aliasKey,
  fallbackChain,
  providerOptions,
  modelsForProvider,
  canSave,
  onUpdateDraft,
  onSave,
}: RoutingFallbackChainEditorProps) {
  const { t } = useI18n();
  const tOps = useOpsT();
  const [fallbackCustomRows, setFallbackCustomRows] = useState<Record<number, boolean>>({});

  return (
    <div className="space-y-2.5">
      {fallbackChain.map((hop, idx) => {
        const hopModels = modelsForProvider(hop.provider_id || "");
        const hopModelInSamples = Boolean(hop.model && hopModels.includes(hop.model));
        const hopIsCustom =
          hopModels.length === 0 ||
          Boolean(fallbackCustomRows[idx]) ||
          (Boolean(hop.model) && !hopModelInSamples);
        const hopModelOptions: ToneSelectOption[] = [
          ...hopModels.map((m) => ({ value: m, label: m })),
          { value: CUSTOM_MODEL_SENTINEL, label: t("fabric.catalog.custom") },
        ];
        return (
          <div
            key={`${aliasKey}-hop-${idx}`}
            className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2 sm:grid sm:grid-cols-12 sm:items-center sm:bg-transparent sm:p-0"
          >
            <div className="sm:col-span-4">
              <ToneSelect
                size="sm"
                value={hop.provider_id || ""}
                onValueChange={(val) => {
                  const nextModels = modelsForProvider(val);
                  setFallbackCustomRows((prev) => ({ ...prev, [idx]: false }));
                  onUpdateDraft((prev) => ({
                    ...prev,
                    fallback_chain: prev.fallback_chain.map((item, i) =>
                      i === idx
                        ? {
                            ...item,
                            provider_id: val,
                            provider_slug: undefined,
                            model: nextModels[0] ?? "",
                          }
                        : item,
                    ),
                  }));
                }}
                options={providerOptions}
                placeholder={t("settings.aliases.selectProvider")}
                aria-label={t("settings.aliases.provider")}
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-6 sm:flex-row sm:items-center">
              {hopModels.length > 0 && (
                <div className={hopIsCustom ? "w-full sm:w-28 sm:shrink-0" : "min-w-0 flex-1"}>
                  <ToneSelect
                    size="sm"
                    value={hopIsCustom ? CUSTOM_MODEL_SENTINEL : hop.model}
                    onValueChange={(val) => {
                      if (val === CUSTOM_MODEL_SENTINEL) {
                        setFallbackCustomRows((prev) => ({ ...prev, [idx]: true }));
                      } else {
                        setFallbackCustomRows((prev) => ({ ...prev, [idx]: false }));
                        onUpdateDraft((prev) => ({
                          ...prev,
                          fallback_chain: prev.fallback_chain.map((item, i) =>
                            i === idx ? { ...item, model: val } : item,
                          ),
                        }));
                      }
                    }}
                    options={hopModelOptions}
                    placeholder={t("settings.aliases.modelPlaceholder")}
                    aria-label={`${t("settings.aliases.model")} #${idx + 1}`}
                  />
                </div>
              )}
              {hopIsCustom && (
                <div className="min-w-0 flex-1">
                  <ToneInput
                    size="sm"
                    value={hop.model}
                    onChange={(e) =>
                      onUpdateDraft((prev) => ({
                        ...prev,
                        fallback_chain: prev.fallback_chain.map((item, i) =>
                          i === idx ? { ...item, model: e.target.value } : item,
                        ),
                      }))
                    }
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        !e.nativeEvent.isComposing &&
                        e.keyCode !== 229 &&
                        canSave
                      ) {
                        e.preventDefault();
                        onSave();
                      }
                    }}
                    aria-label={`${t("settings.aliases.model")} #${idx + 1}`}
                    placeholder={t("settings.aliases.modelPlaceholder")}
                    className="font-mono"
                  />
                </div>
              )}
            </div>
            <div className="flex items-center justify-end gap-0.5 sm:col-span-2">
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={idx === 0}
                aria-label={t("fabric.routing.moveUp")}
                onClick={() =>
                  onUpdateDraft((prev) => ({
                    ...prev,
                    fallback_chain: reorderFallbackChain(prev.fallback_chain, idx, "up"),
                  }))
                }
              >
                <ArrowUp
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={idx === fallbackChain.length - 1}
                aria-label={t("fabric.routing.moveDown")}
                onClick={() =>
                  onUpdateDraft((prev) => ({
                    ...prev,
                    fallback_chain: reorderFallbackChain(prev.fallback_chain, idx, "down"),
                  }))
                }
              >
                <ArrowDown
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={tOps("ops.settings.aliases.removeFallback", {
                  index: idx + 1,
                })}
                onClick={() =>
                  onUpdateDraft((prev) => ({
                    ...prev,
                    fallback_chain: removeFallbackHop(prev.fallback_chain, idx),
                  }))
                }
              >
                <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
          </div>
        );
      })}
    </div>
  );
}
