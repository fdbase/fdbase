import type { ToneModelOption } from "../ui/model-switcher.tsx";
import type { ToneSelectOption } from "../ui/select.tsx";
import type {
  AgentApprovalMode,
  AgentProfile,
  ModelAlias,
  ModelProvider,
  TaskMode,
} from "../../types.ts";

import type { HubInspectorTarget } from "./HubInspectorPane.tsx";
import type { ChatListItem, HubMessageView, InboxSourceFilter } from "./hub-types.ts";

export interface HubModelOptionLabels {
  defaultRoute: string;
  routeSlots: string;
  defaultBadge: string;
  localBadge: string;
  smartRouting: string;
  demoMode: string;
}

export function buildHubModelOptions(params: {
  gatewayAliases: ReadonlyArray<ModelAlias>;
  gatewayProviders: ReadonlyArray<ModelProvider>;
  engine?: string;
  demoMode?: boolean;
  labels: HubModelOptionLabels;
}): ReadonlyArray<ToneModelOption> {
  const { gatewayAliases, gatewayProviders, engine, demoMode = false, labels } = params;
  const opts: ToneModelOption[] = [];
  const seen = new Set<string>();

  for (const alias of gatewayAliases) {
    const value = alias.alias.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const upstream = alias.upstream_model?.trim();
    const isDefault = value === "default";
    opts.push({
      value,
      label: isDefault ? upstream || labels.defaultRoute : value,
      group: labels.routeSlots,
      provider: alias.provider_name || alias.provider_slug || undefined,
      description: isDefault
        ? alias.provider_name || alias.provider_slug || undefined
        : upstream || undefined,
      badge: isDefault && upstream ? labels.defaultBadge : undefined,
    });
  }

  for (const provider of gatewayProviders) {
    if (!provider.enabled) continue;
    for (const m of provider.discovered_models ?? []) {
      const modelId = m.id?.trim();
      if (!modelId) continue;
      const value = `${provider.slug}/${modelId}`;
      if (seen.has(value)) continue;
      seen.add(value);
      opts.push({
        value,
        label: m.name || modelId,
        group: provider.name,
        provider: provider.name,
        contextWindow:
          typeof m.context_window === "number" && m.context_window > 0
            ? `${Math.round(m.context_window / 1000)}K`
            : undefined,
        badge: provider.is_local ? labels.localBadge : undefined,
      });
    }
  }

  if (opts.length === 0) {
    opts.push({
      value: "default",
      label: labels.defaultRoute,
      group: labels.smartRouting,
      provider: engine || "gateway",
      badge: demoMode ? labels.demoMode : undefined,
    });
  }

  return opts;
}

export function resolveActiveModelValue(
  modelOptions: ReadonlyArray<ToneModelOption>,
  selectedModel: string,
): string {
  if (modelOptions.some((m) => m.value === selectedModel)) return selectedModel;
  return modelOptions[0]?.value ?? "default";
}

export function resolveProviderBrandKey(params: {
  activeModelValue: string;
  activeModelOption?: ToneModelOption;
  engine?: string;
  hasLogo: (candidate: string) => boolean;
}): string {
  const { activeModelValue, activeModelOption, engine, hasLogo } = params;
  const slashPrefix = activeModelValue.includes("/") ? activeModelValue.split("/")[0] : "";
  for (const candidate of [
    slashPrefix,
    activeModelOption?.provider ?? "",
    activeModelOption?.label ?? "",
    engine ?? "",
  ]) {
    if (candidate && hasLogo(candidate)) return candidate;
  }
  return slashPrefix || activeModelOption?.provider || engine || "";
}

export function buildProfileModelAliasOptions(
  modelOptions: ReadonlyArray<ToneModelOption>,
  currentAlias: string,
): ReadonlyArray<ToneSelectOption> {
  const base: ToneSelectOption[] = modelOptions.map((m) => ({
    value: m.value,
    label: m.label,
    description: m.description ?? m.provider,
  }));
  const cur = currentAlias.trim();
  if (cur && !base.some((o) => o.value === cur)) {
    base.unshift({ value: cur, label: cur });
  }
  return base;
}

export function filterAndSortHubChatList(
  chatList: ReadonlyArray<ChatListItem>,
  inboxFilter: InboxSourceFilter,
  inboxQuery: string,
): {
  all: ChatListItem[];
  pinned: ChatListItem[];
  recent: ChatListItem[];
} {
  const q = inboxQuery.trim().toLowerCase();
  const all = chatList
    .filter((item) => {
      if (inboxFilter !== "all" && item.sourceKind !== inboxFilter) return false;
      if (q && !item.title.toLowerCase().includes(q)) return false;
      return true;
    })
    .sort((a, b) => (Boolean(a.pinned) !== Boolean(b.pinned) ? (a.pinned ? -1 : 1) : 0));

  const pinned: ChatListItem[] = [];
  const recent: ChatListItem[] = [];
  for (const item of all) {
    if (item.pinned) pinned.push(item);
    else recent.push(item);
  }
  return { all, pinned, recent };
}

export function filterHubThreadMessages(
  messages: ReadonlyArray<HubMessageView>,
  searchQuery: string,
): Array<{ msg: HubMessageView; idx: number }> {
  const q = searchQuery.trim().toLowerCase();
  return messages
    .map((msg, idx) => ({ msg, idx }))
    .filter(({ msg }) => {
      if (!q) return true;
      return `${msg.content}\n${msg.thinking ?? ""}\n${msg.sender_name ?? ""}`
        .toLowerCase()
        .includes(q);
    });
}

export function resolveHubInspectorTargetKey(target: HubInspectorTarget): string {
  if (target.kind === "artifact") return `art:${target.payload.title}`;
  if (target.kind === "diff") return `diff:${target.payload.filename}`;
  if (target.kind === "export") return `exp:${target.filename}`;
  return `src:${target.source.id}`;
}

export type HubSlashCommandAction =
  | { kind: "mode"; mode: TaskMode }
  | { kind: "new" }
  | { kind: "compact" }
  | { kind: "export" }
  | { kind: "room" }
  | { kind: "skill"; slug: string }
  | { kind: "noop" };

export function classifyHubSlashCommand(cmd: {
  id: string;
  command: string;
}): HubSlashCommandAction {
  if (cmd.id === "execute" || cmd.id === "plan" || cmd.id === "deep_plan") {
    return { kind: "mode", mode: cmd.id };
  }
  if (cmd.id === "action:new") return { kind: "new" };
  if (cmd.id === "action:compact") return { kind: "compact" };
  if (cmd.id === "action:export") return { kind: "export" };
  if (cmd.id === "action:room") return { kind: "room" };
  if (cmd.id.startsWith("skill:") && cmd.command.trim()) {
    return { kind: "skill", slug: cmd.command.trim() };
  }
  return { kind: "noop" };
}

export function resolveHubEmployeeProfileSelection(params: {
  nextId: string;
  agentProfiles: ReadonlyArray<AgentProfile>;
  modelExplicitlySelected: boolean;
}): {
  resolvedProfileId: string;
  nextModelAlias?: string;
  nextApprovalMode?: AgentApprovalMode;
} {
  const { nextId, agentProfiles, modelExplicitlySelected } = params;
  const resolvedProfileId = nextId === "__default__" ? "" : nextId;
  const prof = agentProfiles.find((p) => p.id === resolvedProfileId);
  if (!prof) return { resolvedProfileId };

  const out: {
    resolvedProfileId: string;
    nextModelAlias?: string;
    nextApprovalMode?: AgentApprovalMode;
  } = { resolvedProfileId };

  if (prof.model_alias && !modelExplicitlySelected) {
    out.nextModelAlias = prof.model_alias;
  }
  const rawPol = prof.default_policy?.approval_mode;
  if (rawPol === "auto" || rawPol === "confirm_write" || rawPol === "confirm_all") {
    out.nextApprovalMode = rawPol;
  }
  return out;
}

export function findLastEditableUserMessage(
  messages: ReadonlyArray<HubMessageView>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role === "user" && m.content.trim()) {
      return m.content;
    }
  }
  return null;
}
