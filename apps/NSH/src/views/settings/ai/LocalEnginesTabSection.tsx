/**
 * LocalEnginesTabSection — Built-in ZeroClaw, local CLI Agent harnesses, and
 * automatic multi-engine fallback routing in Tone UI grouped rows.
 */
import { type JSX, signal, Text, View } from "nsh";
import { t } from "../../../lib/i18n";
import { nativeBridge } from "../../../lib/native";
import { pushToast } from "../../../lib/store";
import type {
  DiscoveredCliAgent,
  FallbackProfile,
  HarnessAgentInfo,
  LocalIntelligenceDiscoveryResult,
} from "../../../lib/types";
import {
  EngineIcon,
  G2,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../../ui";
import { reorderFallbackProfiles } from "./aiSettingsHelpers";

export interface LocalEnginesTabSectionProps {
  harnesses: () => HarnessAgentInfo[];
  discovery: () => LocalIntelligenceDiscoveryResult | null;
  fallbackProfiles: () => FallbackProfile[];
  onRefresh: () => Promise<void>;
}

interface MergedCliEngine {
  id: string;
  name: string;
  tier: "L1" | "L2" | "L3";
  command: string;
  available: boolean;
  version: string | null;
  authReady?: boolean;
  resolvedPath?: string | null;
  removable: boolean;
}

const BUILTIN_CLI_IDS = new Set(["claude", "codex", "gemini", "opencode", "zeroclaw"]);

export function LocalEnginesTabSection(props: LocalEnginesTabSectionProps): JSX.Element {
  const registerOpen = signal(false);
  const customId = signal("");
  const customName = signal("");
  const customCommand = signal("");
  const customArgs = signal("");
  const customTier = signal<"L1" | "L2" | "L3">("L2");
  const savingCustom = signal(false);
  const formError = signal<string | null>(null);

  const removeTarget = signal<MergedCliEngine | null>(null);
  const removing = signal(false);
  const mutatingFallback = signal(false);

  const tierItems: ToneSegmentedItem<"L1" | "L2" | "L3">[] = [
    { value: "L1", label: "L1" },
    { value: "L2", label: "L2" },
    { value: "L3", label: "L3" },
  ];

  const mergedCliEngines = (): MergedCliEngine[] => {
    const discoveredList = props.discovery()?.cli_agents ?? [];
    const discoveredById = new Map<string, DiscoveredCliAgent>();
    for (const item of discoveredList) {
      discoveredById.set(item.id.toLowerCase(), item);
    }

    const result: MergedCliEngine[] = [];
    const seen = new Set<string>();

    for (const h of props.harnesses()) {
      const key = h.id.toLowerCase();
      seen.add(key);
      const disc = discoveredById.get(key);
      result.push({
        id: h.id,
        name: h.name,
        tier: h.tier,
        command: h.command,
        available: h.available || Boolean(disc?.available),
        version: h.version ?? disc?.version ?? null,
        authReady: disc ? disc.auth_ready : undefined,
        resolvedPath: disc?.resolved_path ?? null,
        removable: !BUILTIN_CLI_IDS.has(key),
      });
    }

    for (const disc of discoveredList) {
      const key = disc.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        id: disc.id,
        name: disc.display_name || disc.id,
        tier: disc.protocol.toLowerCase().includes("acp") ? "L1" : "L2",
        command: disc.binary,
        available: disc.available,
        version: disc.version ?? null,
        authReady: disc.auth_ready,
        resolvedPath: disc.resolved_path ?? null,
        removable: false,
      });
    }

    return result;
  };

  const sortedFallbackProfiles = (): FallbackProfile[] =>
    [...props.fallbackProfiles()].sort((a, b) => a.priority - b.priority);

  const openRegisterDialog = () => {
    customId.set("");
    customName.set("");
    customCommand.set("");
    customArgs.set("");
    customTier.set("L2");
    formError.set(null);
    registerOpen.set(true);
  };

  const handleSaveCustom = async () => {
    if (savingCustom()) return;
    const id = customId().trim();
    const name = customName().trim();
    const command = customCommand().trim();
    if (!id || !name || !command) {
      formError.set(t("settings.ai.engines.saveFailed"));
      return;
    }
    const args = customArgs()
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    formError.set(null);
    savingCustom.set(true);
    try {
      await nativeBridge.harnessUpsertAgent({
        id,
        name,
        command,
        args: args.length > 0 ? args : undefined,
        tier: customTier(),
      });
      registerOpen.set(false);
      pushToast({
        title: t("settings.ai.engines.savedToast", { name }),
        severity: "success",
      });
      await props.onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      formError.set(msg);
      pushToast({
        title: t("settings.ai.engines.saveFailed"),
        description: msg,
        severity: "danger",
      });
    } finally {
      savingCustom.set(false);
    }
  };

  const handleConfirmRemove = async () => {
    const target = removeTarget();
    if (!target || removing()) return;
    removing.set(true);
    try {
      await nativeBridge.harnessRemoveAgent(target.id);
      removeTarget.set(null);
      pushToast({
        title: t("settings.ai.engines.removedToast", { name: target.name }),
        severity: "success",
      });
      await props.onRefresh();
    } catch (err) {
      pushToast({
        title: t("settings.ai.engines.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      removing.set(false);
    }
  };

  const handleMoveFallback = async (id: string, direction: "up" | "down") => {
    if (mutatingFallback()) return;
    mutatingFallback.set(true);
    try {
      const next = reorderFallbackProfiles(props.fallbackProfiles(), id, direction);
      await nativeBridge.fallbackSetProfiles(next);
      await props.onRefresh();
    } catch (err) {
      pushToast({
        title: t("settings.ai.fallback.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutatingFallback.set(false);
    }
  };

  const handleToggleFallback = async (id: string, nextEnabled: boolean) => {
    if (mutatingFallback()) return;
    mutatingFallback.set(true);
    try {
      const next = sortedFallbackProfiles().map((fp) =>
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
      mutatingFallback.set(false);
    }
  };

  return (
    <View class="gap-6">
      {/* Section 1: Built-in Default Engine */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {t("settings.ai.engines.builtinSection")}
        </Text>
        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          <View
            testID="ai-engine-row-zeroclaw"
            class="min-h-[56px] px-4 py-3 flex-row items-center gap-3"
          >
            <EngineIcon engineId="space:default" size={18} />
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="text-sm font-medium text-foreground">ZeroClaw</Text>
                <ToneBadge label={t("settings.ai.engines.available")} tone="success" />
              </View>
              <Text class="text-xs text-ink-secondary">
                {t("settings.ai.engines.zeroclawDesc")}
              </Text>
            </View>
          </View>
        </View>
      </View>

      {/* Section 2: Local CLI Agent Engines */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between px-1">
          <Text class="text-xs font-medium text-ink-tertiary">
            {t("settings.ai.engines.cliSection")}
          </Text>
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("settings.ai.engines.addCustom")}
            testID="ai-engine-add-btn"
            onPress={openRegisterDialog}
          />
        </View>

        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          <If when={mergedCliEngines().length === 0}>
            <View class="px-4 py-3">
              <Text class="text-xs text-ink-secondary">
                {t("settings.ai.engines.emptyCli")}
              </Text>
            </View>
          </If>

          <If when={mergedCliEngines().length > 0}>
            <Each of={mergedCliEngines()} key={(item) => item.id}>
              {(item, idx) => (
                <View
                  testID={`ai-engine-row-${item().id}`}
                  class={`min-h-[56px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() > 0 ? "border-t border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 flex-row items-center gap-3">
                    <EngineIcon engineId={item().id} size={18} />
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <Text class="text-sm font-medium text-foreground">
                          {item().name}
                        </Text>
                        <ToneBadge label={item().tier} tone="neutral" />
                        <ToneBadge
                          label={
                            item().available
                              ? t("settings.ai.engines.available")
                              : t("settings.ai.engines.missing")
                          }
                          tone={item().available ? "success" : "neutral"}
                        />
                        <If when={item().available && item().authReady !== undefined}>
                          <ToneBadge
                            label={
                              item().authReady
                                ? t("settings.ai.engines.authReady")
                                : t("settings.ai.engines.authPending")
                            }
                            tone={item().authReady ? "success" : "warning"}
                          />
                        </If>
                      </View>

                      <View class="flex-row items-center flex-wrap gap-x-2 gap-y-0.5">
                        <If when={Boolean(item().version)}>
                          <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                            {item().version}
                          </Text>
                        </If>
                        <Text class="text-xs font-mono text-ink-tertiary truncate max-w-[360px]">
                          {item().resolvedPath || item().command}
                        </Text>
                      </View>
                    </View>
                  </View>

                  <If when={item().removable}>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("common.remove")}
                      testID={`ai-engine-remove-${item().id}`}
                      onPress={() => removeTarget.set(item())}
                    />
                  </If>
                </View>
              )}
            </Each>
          </If>
        </View>
      </View>

      {/* Section 3: Automatic Failover & Fallback Routing */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {t("settings.ai.fallback.section")}
        </Text>

        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          <If when={sortedFallbackProfiles().length === 0}>
            <View class="px-4 py-3">
              <Text class="text-xs text-ink-secondary">
                {t("settings.ai.fallback.empty")}
              </Text>
            </View>
          </If>

          <If when={sortedFallbackProfiles().length > 0}>
            <Each of={sortedFallbackProfiles()} key={(fp) => fp.id}>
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
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        accessibilityLabel={t("settings.ai.fallback.moveUp")}
                        disabled={idx() === 0 || mutatingFallback()}
                        testID={`ai-fallback-up-${fp().id}`}
                        onPress={() => void handleMoveFallback(fp().id, "up")}
                      >
                        <ToneIcon name="arrow-up" size={14} />
                      </ToneButton>

                      <ToneButton
                        variant="ghost"
                        size="icon"
                        accessibilityLabel={t("settings.ai.fallback.moveDown")}
                        disabled={
                          idx() === sortedFallbackProfiles().length - 1 ||
                          mutatingFallback()
                        }
                        testID={`ai-fallback-down-${fp().id}`}
                        onPress={() => void handleMoveFallback(fp().id, "down")}
                      >
                        <ToneIcon name="arrow-down" size={14} />
                      </ToneButton>

                      <ToneSwitch
                        size="sm"
                        checked={fp().enabled !== false}
                        disabled={mutatingFallback()}
                        accessibilityLabel={fp().name || fp().label || fp().id}
                        testID={`ai-fallback-toggle-${fp().id}`}
                        onChange={(checked) =>
                          void handleToggleFallback(fp().id, checked)
                        }
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>
        </View>
      </View>

      {/* Register Custom CLI Engine Dialog */}
      <If when={registerOpen()}>
        <ToneDialog
          open={registerOpen()}
          title={t("settings.ai.engines.dialogTitle")}
          testID="ai-engine-register-dialog"
          onClose={() => {
            if (!savingCustom()) registerOpen.set(false);
          }}
          footer={
            <>
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={savingCustom()}
                onPress={() => registerOpen.set(false)}
              />
              <ToneButton
                variant="primary"
                label={t("settings.ai.engines.saveAction")}
                busy={savingCustom()}
                testID="ai-engine-register-save"
                onPress={() => void handleSaveCustom()}
              />
            </>
          }
        >
          <View class="gap-3">
            <ToneInput
              label={t("settings.ai.engines.fieldId")}
              placeholder="my-agent"
              value={customId()}
              testID="ai-engine-input-id"
              onChange={(val) => {
                customId.set(val);
                if (formError()) formError.set(null);
              }}
            />
            <ToneInput
              label={t("settings.ai.engines.fieldName")}
              placeholder="My CLI Agent"
              value={customName()}
              testID="ai-engine-input-name"
              onChange={(val) => {
                customName.set(val);
                if (formError()) formError.set(null);
              }}
            />
            <ToneInput
              label={t("settings.ai.engines.fieldCommand")}
              placeholder="/usr/local/bin/my-agent"
              value={customCommand()}
              testID="ai-engine-input-command"
              onChange={(val) => {
                customCommand.set(val);
                if (formError()) formError.set(null);
              }}
            />
            <ToneInput
              label={t("settings.ai.engines.fieldArgs")}
              placeholder="--acp"
              value={customArgs()}
              testID="ai-engine-input-args"
              onChange={(val) => customArgs.set(val)}
            />
            <View class="gap-1">
              <Text class="text-xs font-medium text-ink-secondary">
                {t("settings.ai.engines.fieldTier")}
              </Text>
              <ToneSegmented
                size="sm"
                items={tierItems}
                value={() => customTier()}
                accessibilityLabel={t("settings.ai.engines.fieldTier")}
                testID="ai-engine-input-tier"
                onChange={(next) => customTier.set(next)}
              />
            </View>
            <If when={Boolean(formError())}>
              <Text class="text-xs text-destructive">{formError()}</Text>
            </If>
          </View>
        </ToneDialog>
      </If>

      {/* Remove Custom CLI Engine Confirmation Dialog */}
      <If when={Boolean(removeTarget())}>
        <ToneDialog
          open={Boolean(removeTarget())}
          role="alertdialog"
          title={t("settings.ai.engines.removeTitle")}
          description={t("settings.ai.engines.removeDesc", {
            name: removeTarget()?.name ?? "",
          })}
          onClose={() => {
            if (!removing()) removeTarget.set(null);
          }}
          footer={
            <>
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={removing()}
                onPress={() => removeTarget.set(null)}
              />
              <ToneButton
                variant="danger"
                label={t("settings.ai.engines.removeConfirm")}
                busy={removing()}
                testID="ai-engine-remove-confirm"
                onPress={() => void handleConfirmRemove()}
              />
            </>
          }
        />
      </If>
    </View>
  );
}
