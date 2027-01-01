/**
 * FallbackChainSubpane — ZC-22 Fallback chain priority reorder, enable/disable toggle,
 * health state inspection, and one-click cooldown reset (`fallbackClearHealth`).
 */
import { type JSX, signal, Text, View } from "nsh";
import { t } from "../../../lib/i18n";
import { nativeBridge } from "../../../lib/native";
import { pushToast } from "../../../lib/store";
import type { FallbackProfile } from "../../../lib/types";
import { G2, ToneBadge, ToneButton, ToneIcon, ToneSwitch } from "../../../ui";
import { settingsApiCompat } from "../settingsApiCompat";
import { st } from "../settingsI18n";
import { highlightedSettingAnchor } from "../settingsSearchIndex";
import { reorderFallbackProfiles } from "./aiSettingsHelpers";

export interface FallbackChainSubpaneProps {
  profiles: () => FallbackProfile[];
  onRefresh: () => Promise<void>;
}

export function FallbackChainSubpane(props: FallbackChainSubpaneProps): JSX.Element {
  const mutating = signal(false);

  const sortedProfiles = (): FallbackProfile[] =>
    [...props.profiles()].sort((a, b) => a.priority - b.priority);

  const hasUnhealthy = (): boolean =>
    sortedProfiles().some(
      (fp) => fp.healthState === "quota_cooldown" || fp.healthState === "auth_blocked",
    );

  const handleMove = async (id: string, direction: "up" | "down") => {
    if (mutating()) return;
    mutating.set(true);
    try {
      const next = reorderFallbackProfiles(props.profiles(), id, direction);
      await nativeBridge.fallbackSetProfiles(next);
      await props.onRefresh();
    } catch (err) {
      pushToast({
        title: t("settings.ai.fallback.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutating.set(false);
    }
  };

  const handleToggle = async (id: string, nextEnabled: boolean) => {
    if (mutating()) return;
    mutating.set(true);
    try {
      const next = sortedProfiles().map((fp) =>
        fp.id === id ? { ...fp, enabled: nextEnabled } : fp,
      );
      await nativeBridge.fallbackSetProfiles(next);
      await props.onRefresh();
    } catch (err) {
      pushToast({
        title: t("settings.ai.fallback.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutating.set(false);
    }
  };

  const handleClearHealth = async (profileId?: string) => {
    if (mutating()) return;
    mutating.set(true);
    try {
      await settingsApiCompat.fallbackClearHealth(profileId);
      pushToast({
        title: st("fallback.clearedToast"),
        severity: "success",
      });
      await props.onRefresh();
    } catch (err) {
      pushToast({
        title: t("settings.ai.fallback.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutating.set(false);
    }
  };

  return (
    <View
      testID="ai-fallback-subpane"
      class={`gap-2 rounded-[14px] ${
        highlightedSettingAnchor() === "ai-fallback-subpane"
          ? "ring-2 ring-primary p-1"
          : ""
      }`}
    >
      <View class="flex-row items-center justify-between px-1 gap-2">
        <Text class="text-xs font-medium text-ink-tertiary">
          {t("settings.ai.fallback.section")}
        </Text>
        <If when={hasUnhealthy()}>
          <ToneButton
            variant="ghost"
            size="sm"
            label={st("fallback.clearCooldown")}
            busy={mutating()}
            testID="ai-fallback-clear-all"
            onPress={() => void handleClearHealth()}
          />
        </If>
      </View>

      <View
        style={G2}
        class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
      >
        <If when={sortedProfiles().length === 0}>
          <View class="px-4 py-3">
            <Text class="text-xs text-ink-secondary">
              {t("settings.ai.fallback.empty")}
            </Text>
          </View>
        </If>

        <If when={sortedProfiles().length > 0}>
          <Each of={sortedProfiles()} key={(fp) => fp.id}>
            {(fp, idx) => {
              const healthBadge = (): {
                label: string;
                tone: "success" | "warning" | "danger";
              } => {
                const state = fp().healthState;
                if (state === "quota_cooldown") {
                  return {
                    label: t("settings.ai.fallback.cooldown", {
                      secs: Math.max(0, Math.round(fp().cooldownRemainingSecs ?? 0)),
                    }),
                    tone: "warning",
                  };
                }
                if (state === "auth_blocked") {
                  return {
                    label: t("settings.ai.fallback.authBlocked"),
                    tone: "danger",
                  };
                }
                return {
                  label: t("settings.ai.fallback.healthy"),
                  tone: "success",
                };
              };

              const metaLine = () =>
                [fp().engine || fp().provider, fp().model]
                  .filter((part): part is string => Boolean(part && part.trim()))
                  .join(" · ");

              const needsClear = () =>
                fp().healthState === "quota_cooldown" ||
                fp().healthState === "auth_blocked";

              return (
                <View
                  testID={`ai-fallback-row-${fp().id}`}
                  class={`min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() > 0 ? "border-t border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 flex-row items-center gap-3">
                    <Text class="text-xs font-mono font-medium text-ink-tertiary tabular-nums w-6">
                      {`#${fp().priority}`}
                    </Text>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <Text class="text-sm font-medium text-foreground">
                          {fp().name || fp().label || fp().id}
                        </Text>
                        <ToneBadge
                          label={healthBadge().label}
                          tone={healthBadge().tone}
                        />
                      </View>
                      <If when={Boolean(metaLine())}>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {metaLine()}
                        </Text>
                      </If>
                    </View>
                  </View>

                  <View class="flex-row items-center gap-1 shrink-0">
                    <If when={needsClear()}>
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={st("fallback.clearCooldown")}
                        disabled={mutating()}
                        testID={`ai-fallback-clear-${fp().id}`}
                        onPress={() => void handleClearHealth(fp().id)}
                      />
                    </If>

                    <ToneButton
                      variant="ghost"
                      size="icon"
                      accessibilityLabel={t("settings.ai.fallback.moveUp")}
                      disabled={idx() === 0 || mutating()}
                      testID={`ai-fallback-up-${fp().id}`}
                      onPress={() => void handleMove(fp().id, "up")}
                    >
                      <ToneIcon name="arrow-up" size={14} />
                    </ToneButton>

                    <ToneButton
                      variant="ghost"
                      size="icon"
                      accessibilityLabel={t("settings.ai.fallback.moveDown")}
                      disabled={idx() === sortedProfiles().length - 1 || mutating()}
                      testID={`ai-fallback-down-${fp().id}`}
                      onPress={() => void handleMove(fp().id, "down")}
                    >
                      <ToneIcon name="arrow-down" size={14} />
                    </ToneButton>

                    <ToneSwitch
                      size="sm"
                      checked={fp().enabled !== false}
                      disabled={mutating()}
                      accessibilityLabel={fp().name || fp().label || fp().id}
                      testID={`ai-fallback-toggle-${fp().id}`}
                      onChange={(checked) => void handleToggle(fp().id, checked)}
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </If>
      </View>
    </View>
  );
}
