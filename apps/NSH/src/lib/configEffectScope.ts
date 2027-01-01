/**
 * ZC-32: Three-tier hot-effect contract for desktop & server settings.
 * Classifies every configurable key into `immediate`, `next_turn`, or `reconnect_required`
 * and provides bilingual labels, descriptions, and badge tones for Settings UI & runtime banners.
 */
import { t } from "./i18n";

export type ConfigEffectScope = "immediate" | "next_turn" | "reconnect_required";

export type ConfigEffectBadgeTone = "success" | "accent" | "warning";

export interface ConfigEffectMeta {
  scope: ConfigEffectScope;
  label: string;
  description: string;
  badgeTone: ConfigEffectBadgeTone;
}

export type ConfigSettingKey =
  | "appearance"
  | "theme_preset"
  | "typography"
  | "locale"
  | "sidebar_mode"
  | "shortcuts"
  | "notifications"
  | "provider_default_model"
  | "provider_override"
  | "model_roles"
  | "reasoning_effort"
  | "system_prompt"
  | "mcp_disabled_tools"
  | "memory_config"
  | "permission_mode"
  | "trust_folder"
  | "fallback_chain"
  | "network_proxy"
  | "custom_ca"
  | "harness_env"
  | "harness_own_memory"
  | "harness_cli_command"
  | "server_switch"
  | "compute_node_bind";

export const CONFIG_EFFECT_SCOPE_MAP: Readonly<Record<ConfigSettingKey, ConfigEffectScope>> = {
  // Tier 1: Takes effect immediately on UI / current session without restart or new turn
  appearance: "immediate",
  theme_preset: "immediate",
  typography: "immediate",
  locale: "immediate",
  sidebar_mode: "immediate",
  shortcuts: "immediate",
  notifications: "immediate",
  permission_mode: "immediate",
  trust_folder: "immediate",
  fallback_chain: "immediate",

  // Tier 2: Takes effect on the next user turn / LLM request
  provider_default_model: "next_turn",
  provider_override: "next_turn",
  model_roles: "next_turn",
  reasoning_effort: "next_turn",
  system_prompt: "next_turn",
  mcp_disabled_tools: "next_turn",
  memory_config: "next_turn",

  // Tier 3: Requires reconnecting long-lived local harness subprocess / server session
  network_proxy: "reconnect_required",
  custom_ca: "reconnect_required",
  harness_env: "reconnect_required",
  harness_own_memory: "reconnect_required",
  harness_cli_command: "reconnect_required",
  server_switch: "reconnect_required",
  compute_node_bind: "reconnect_required",
};

const SCOPE_SEVERITY: Record<ConfigEffectScope, number> = {
  immediate: 0,
  next_turn: 1,
  reconnect_required: 2,
};

/** Returns the hot-effect scope for a given configuration key (defaults to `next_turn` if unknown). */
export function getConfigEffectScope(key: string): ConfigEffectScope {
  if (Object.prototype.hasOwnProperty.call(CONFIG_EFFECT_SCOPE_MAP, key)) {
    return CONFIG_EFFECT_SCOPE_MAP[key as ConfigSettingKey];
  }
  return "next_turn";
}

/** Returns localized display metadata for a given `ConfigEffectScope`. */
export function getConfigEffectMeta(scope: ConfigEffectScope): ConfigEffectMeta {
  switch (scope) {
    case "immediate":
      return {
        scope,
        label: t("configEffect.immediate.label"),
        description: t("configEffect.immediate.desc"),
        badgeTone: "success",
      };
    case "next_turn":
      return {
        scope,
        label: t("configEffect.nextTurn.label"),
        description: t("configEffect.nextTurn.desc"),
        badgeTone: "accent",
      };
    case "reconnect_required":
      return {
        scope,
        label: t("configEffect.reconnectRequired.label"),
        description: t("configEffect.reconnectRequired.desc"),
        badgeTone: "warning",
      };
  }
}

/** Returns `true` if any changed setting key requires reconnecting active harness/server sessions. */
export function requiresReconnect(keys: readonly string[]): boolean {
  return keys.some((k) => getConfigEffectScope(k) === "reconnect_required");
}

/**
 * Summarizes the highest-impact effect scope across a batch of modified setting keys
 * (`reconnect_required` > `next_turn` > `immediate`).
 */
export function summarizeConfigEffect(keys: readonly string[]): ConfigEffectMeta {
  let highest: ConfigEffectScope = "immediate";
  for (const key of keys) {
    const scope = getConfigEffectScope(key);
    if (SCOPE_SEVERITY[scope] > SCOPE_SEVERITY[highest]) {
      highest = scope;
    }
  }
  return getConfigEffectMeta(highest);
}
