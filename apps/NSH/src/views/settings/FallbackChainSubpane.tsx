/**
 * FallbackChainSubpane — Dedicated secondary page for Edge fallback chain priority ordering,
 * enable toggle, node add/remove, and cooldown health reset (`fallbackClearHealth`).
 */
import { type JSX, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import type { FallbackProfile } from "../../lib/types";
import {
  animateLayout,
  ProviderBrandIcon,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { SettingsGroupCard, SettingsSubpageHeader } from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export interface FallbackChainSubpaneProps {
  readOnly?: boolean;
  onBack?: () => void;
  onProfilesChanged?: (profiles: FallbackProfile[]) => void;
}

function normalizePriorities(list: FallbackProfile[]): FallbackProfile[] {
  return list.map((item, idx) => ({ ...item, priority: idx + 1 }));
}

export function FallbackChainSubpane(props?: FallbackChainSubpaneProps): JSX.Element {
  const profiles = signal<FallbackProfile[]>([]);
  const loading = signal(false);
  const saving = signal(false);
  const clearingId = signal<string | null>(null);
  const addOpen = signal(false);

  const newName = signal("");
  const newProvider = signal("");
  const newModel = signal("");

  const isReadOnly = () => Boolean(props?.readOnly);

  const loadProfiles = async () => {
    loading.set(true);
    try {
      const list = await nativeBridge.fallbackStatus();
      const sorted = [...(Array.isArray(list) ? list : [])].sort(
        (a, b) => (a.priority ?? 999) - (b.priority ?? 999),
      );
      profiles.set(sorted);
      props?.onProfilesChanged?.(sorted);
    } catch {
      profiles.set([]);
    } finally {
      loading.set(false);
    }
  };
  void loadProfiles();

  const persistProfiles = async (next: FallbackProfile[]) => {
    const normalized = normalizePriorities(next);
    saving.set(true);
    try {
      const res = await nativeBridge.fallbackSetProfiles(normalized);
      const saved = Array.isArray(res?.profiles)
        ? [...res.profiles].sort((a, b) => a.priority - b.priority)
        : normalized;
      profiles.set(saved);
      props?.onProfilesChanged?.(saved);
    } catch (err) {
      pushToast({
        title: t("common.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      saving.set(false);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (isReadOnly()) return;
    const list = [...profiles()];
    const target = index + delta;
    if (target < 0 || target >= list.length) return;
    const [moved] = list.splice(index, 1);
    list.splice(target, 0, moved);
    animateLayout(160);
    await persistProfiles(list);
  };

  const handleToggleEnabled = async (id: string, enabled: boolean) => {
    if (!isReadOnly()) {
      await persistProfiles(profiles().map((p) => (p.id === id ? { ...p, enabled } : p)));
    }
  };

  const handleRemove = async (id: string) => {
    if (isReadOnly()) return;
    animateLayout(160);
    await persistProfiles(profiles().filter((p) => p.id !== id));
  };

  const handleClearHealth = async (profile: FallbackProfile) => {
    clearingId.set(profile.id);
    try {
      await nativeBridge.fallbackClearHealth(profile.id);
      pushToast({
        title: t("settings.fallback.healthCleared", {
          name: profile.name || profile.label || profile.provider || profile.id,
        }),
        severity: "success",
      });
      await loadProfiles();
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      clearingId.set(null);
    }
  };

  const handleAddProfile = async () => {
    if (isReadOnly()) return;
    const provider = newProvider().trim();
    const name = newName().trim() || provider;
    const model = newModel().trim();
    if (!name && !provider) return;
    animateLayout(160);
    await persistProfiles([
      ...profiles(),
      {
        id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        label: name,
        provider: provider || name,
        model: model || null,
        priority: profiles().length + 1,
        enabled: true,
        healthy: true,
        healthState: "healthy",
      },
    ]);
    newName.set("");
    newProvider.set("");
    newModel.set("");
    addOpen.set(false);
  };

  const healthBadge = (p: FallbackProfile) => {
    if (p.healthState === "auth_blocked") {
      return { label: t("settings.fallback.statusBlocked"), tone: "danger" as const };
    }
    if (p.healthState === "quota_cooldown" || p.healthy === false) {
      const rem = p.cooldownRemainingSecs;
      const suffix =
        typeof rem === "number" && rem > 0
          ? ` · ${t("settings.fallback.cooldownRemaining", { secs: String(rem) })}`
          : "";
      return {
        label: `${t("settings.fallback.statusCooldown")}${suffix}`,
        tone: "warning" as const,
      };
    }
    return { label: t("settings.fallback.statusHealthy"), tone: "success" as const };
  };

  const headerActions = (
    <>
      <ToneButton
        variant="ghost"
        size="icon"
        accessibilityLabel={t("common.refresh")}
        tooltip={t("common.refresh")}
        busy={loading()}
        testID="fallback-refresh-btn"
        onPress={() => void loadProfiles()}
      >
        <ToneIcon name="refresh-cw" size={14} />
      </ToneButton>
      <If when={!isReadOnly()}>
        <ToneButton
          variant="primary"
          size="sm"
          label={t("settings.fallback.addProfile")}
          testID="fallback-add-toggle-btn"
          onPress={() => {
            animateLayout(160);
            addOpen.update((v) => !v);
          }}
        />
      </If>
    </>
  );

  return (
    <View testID="fallback-chain-subpane" class="gap-4">
      <If
        when={Boolean(props?.onBack)}
        else={
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-xl font-semibold text-foreground">
              {t("settings.models.entry.fallback")}
            </Text>
            <View class="flex-row items-center gap-1.5">{headerActions}</View>
          </View>
        }
      >
        <SettingsSubpageHeader
          backLabel={t("settings.models.backToModels")}
          title={t("settings.models.entry.fallback")}
          backTestID="fallback-back-btn"
          onBack={() => props?.onBack?.()}
          actions={headerActions}
        />
      </If>

      <If when={addOpen() && !isReadOnly()}>
        <SettingsGroupCard class="p-4 gap-3">
          <View class="flex-row gap-2.5">
            <ToneInput
              label={t("settings.providers.nameLabel")}
              value={newName()}
              placeholder="Primary Backup"
              class="flex-1"
              testID="fallback-new-name"
              onChange={(v) => newName.set(v)}
            />
            <ToneInput
              label={t("settings.providers.kindLabel")}
              value={newProvider()}
              placeholder="anthropic / openai / ollama"
              class="flex-1"
              testID="fallback-new-provider"
              onChange={(v) => newProvider.set(v)}
            />
            <ToneInput
              label={t("settings.providers.defaultModelLabel")}
              value={newModel()}
              placeholder="gpt-4.1-mini"
              class="flex-1"
              testID="fallback-new-model"
              onChange={(v) => newModel.set(v)}
            />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("common.cancel")}
              onPress={() => addOpen.set(false)}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={t("common.save")}
              busy={saving()}
              testID="fallback-new-save-btn"
              onPress={() => void handleAddProfile()}
            />
          </View>
        </SettingsGroupCard>
      </If>

      <If
        when={profiles().length > 0}
        else={
          <SettingsGroupCard class="px-4 py-8 items-center">
            <Text class="text-sm text-ink-tertiary">{t("settings.fallback.empty")}</Text>
          </SettingsGroupCard>
        }
      >
        <SettingsGroupCard highlighted={settingsHighlightAnchor() === "fallback-chain"}>
          <Each of={profiles()} key={(p) => p.id}>
            {(prof, idx) => {
              const badge = () => healthBadge(prof());
              const displayTitle = () =>
                prof().name || prof().label || prof().provider || prof().engine || prof().id;
              const isDegraded = () =>
                prof().healthState === "quota_cooldown" ||
                prof().healthState === "auth_blocked" ||
                prof().healthy === false;
              return (
                <View
                  testID={`fallback-row-${prof().id}`}
                  class={`min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 ${
                    idx() < profiles().length - 1 ? "border-b border-border" : ""
                  }`}
                >
                  <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                    <ProviderBrandIcon
                      name={prof().provider || prof().engine || displayTitle()}
                      modelId={prof().model}
                      preferModel={true}
                      size={28}
                    />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <ToneBadge
                          label={t("settings.fallback.priority", { n: String(idx() + 1) })}
                          tone="neutral"
                        />
                        <Text class="text-base font-medium text-foreground truncate">
                          {displayTitle()}
                        </Text>
                        <ToneBadge label={badge().label} tone={badge().tone} />
                      </View>
                      <If when={Boolean(prof().model || prof().provider || prof().healthReason)}>
                        <Text class="text-sm font-mono text-ink-tertiary truncate">
                          {[prof().provider, prof().model, prof().healthReason]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </If>
                    </View>
                  </View>

                  <View class="flex-row items-center gap-1 shrink-0">
                    <If when={isDegraded()}>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        label={t("settings.fallback.clearHealth")}
                        busy={clearingId() === prof().id}
                        testID={`fallback-clear-${prof().id}`}
                        onPress={() => void handleClearHealth(prof())}
                      />
                    </If>
                    <If when={!isReadOnly()}>
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={idx() === 0 || saving()}
                        accessibilityLabel={t("settings.fallback.moveUp")}
                        testID={`fallback-up-${prof().id}`}
                        onPress={() => void handleMove(idx(), -1)}
                      >
                        <ToneIcon name="arrow-up" size={14} class="tint-ink-secondary" />
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={idx() >= profiles().length - 1 || saving()}
                        accessibilityLabel={t("settings.fallback.moveDown")}
                        testID={`fallback-down-${prof().id}`}
                        onPress={() => void handleMove(idx(), 1)}
                      >
                        <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary" />
                      </ToneButton>
                      <ToneSwitch
                        size="sm"
                        checked={prof().enabled !== false}
                        disabled={saving()}
                        accessibilityLabel={displayTitle()}
                        testID={`fallback-switch-${prof().id}`}
                        onChange={(checked) => void handleToggleEnabled(prof().id, checked)}
                      />
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={saving()}
                        accessibilityLabel={t("common.remove")}
                        testID={`fallback-remove-${prof().id}`}
                        onPress={() => void handleRemove(prof().id)}
                      >
                        <ToneIcon name="trash-2" size={14} class="tint-ink-tertiary" />
                      </ToneButton>
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </SettingsGroupCard>
      </If>
    </View>
  );
}
