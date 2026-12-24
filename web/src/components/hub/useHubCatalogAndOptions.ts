import { Cpu, Download, Minimize2, Plus, Terminal, Users } from "lucide-react";
import { createElement, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import type { InboxSourceFilter, PrimaryRoomMode } from "@/components/hub/hub-types";
import {
  buildHubModelOptions,
  resolveActiveModelValue,
  resolveProviderBrandKey,
} from "@/components/hub/hub-view-helpers";
import { hasBuiltinLogo } from "@/components/ProviderLogo";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import type { ToneModelOption } from "@/components/ui/model-switcher";
import type { ToneSlashCommand } from "@/components/ui/prompt-composer";
import type { ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneSelectOption } from "@/components/ui/select";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type {
  AgentApprovalMode,
  AgentProfile,
  ModelAlias,
  ModelProvider,
  ProjectItem,
  SkillItem,
  SpaceSummary,
  SystemInfo,
  TaskMode,
} from "@/types";

export interface UseHubCatalogAndOptionsParams {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  selectedSpaceId?: string;
  activeProjectId: string | null;
  selectedModel: string;
  selectedAgentProfileId: string;
  taskMode: TaskMode;
  approvalMode: AgentApprovalMode;
  sysInfo?: SystemInfo | null;
  demoMode: boolean;
  agentRoomsEnabled: boolean;
  devStudioEnabled: boolean;
  projectsEnabled: boolean;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export function useHubCatalogAndOptions({
  spaces,
  selectedSpaceSlug,
  selectedSpaceId,
  activeProjectId,
  selectedModel,
  selectedAgentProfileId,
  taskMode,
  approvalMode,
  sysInfo,
  demoMode,
  agentRoomsEnabled,
  devStudioEnabled,
  projectsEnabled,
  t,
}: UseHubCatalogAndOptionsParams) {
  const [spaceProjectsState, setSpaceProjectsState] = useState<{
    spaceSlug: string;
    items: ProjectItem[];
  }>({ spaceSlug: "", items: [] });
  const [resolvedProject, setResolvedProject] = useState<{ id: string; name: string } | null>(null);
  const [gatewayAliases, setGatewayAliases] = useState<ModelAlias[]>([]);
  const [gatewayProviders, setGatewayProviders] = useState<ModelProvider[]>([]);
  const [enabledSkills, setEnabledSkills] = useState<SkillItem[]>([]);
  const [agentProfiles, setAgentProfiles] = useState<AgentProfile[]>([]);

  const spaceProjects = useMemo(
    () =>
      selectedSpaceSlug && spaceProjectsState.spaceSlug === selectedSpaceSlug
        ? spaceProjectsState.items
        : [],
    [selectedSpaceSlug, spaceProjectsState],
  );

  const activeProjectName = useMemo(() => {
    if (!activeProjectId) return null;
    const fromSpace = spaceProjects.find((p) => p.id === activeProjectId);
    if (fromSpace?.name) return fromSpace.name;
    return resolvedProject?.id === activeProjectId ? resolvedProject.name : null;
  }, [activeProjectId, resolvedProject, spaceProjects]);

  useEffect(() => {
    if (!agentRoomsEnabled) return;
    let active = true;
    api
      .listAgentProfiles(selectedSpaceId)
      .then((list) => {
        if (active) setAgentProfiles(list);
      })
      .catch(() => {
        if (active) setAgentProfiles([]);
      });
    return () => {
      active = false;
    };
  }, [agentRoomsEnabled, selectedSpaceId]);

  useEffect(() => {
    if (!devStudioEnabled) return;
    let active = true;
    const controller = new AbortController();
    api
      .listSkills({ spaceId: selectedSpaceId, enabledOnly: true, signal: controller.signal })
      .then((list) => {
        if (active) setEnabledSkills(list.filter((s) => s.enabled !== false));
      })
      .catch(() => {
        if (active) setEnabledSkills([]);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [devStudioEnabled, selectedSpaceId]);

  useEffect(() => {
    let active = true;
    Promise.allSettled([api.listGatewayAliases(), api.listGatewayProviders()]).then(
      ([aliasRes, providerRes]) => {
        if (!active) return;
        if (aliasRes.status === "fulfilled") setGatewayAliases(aliasRes.value);
        if (providerRes.status === "fulfilled") setGatewayProviders(providerRes.value);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedSpaceSlug || !projectsEnabled) return;
    let active = true;
    const controller = new AbortController();
    api
      .listProjects(selectedSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        setSpaceProjectsState({
          spaceSlug: selectedSpaceSlug,
          items: list.filter((p) => p.status !== "archived"),
        });
      })
      .catch(() => {
        if (active) setSpaceProjectsState({ spaceSlug: selectedSpaceSlug, items: [] });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectsEnabled, selectedSpaceSlug]);

  useEffect(() => {
    if (!projectsEnabled || !activeProjectId || spaceProjects.some((p) => p.id === activeProjectId))
      return;
    let active = true;
    const projectId = activeProjectId;
    api
      .getProject(projectId)
      .then((proj) => {
        if (active && proj?.name) setResolvedProject({ id: projectId, name: proj.name });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeProjectId, projectsEnabled, spaceProjects]);

  const modelOptions = useMemo<ReadonlyArray<ToneModelOption>>(
    () =>
      buildHubModelOptions({
        gatewayAliases,
        gatewayProviders,
        engine: sysInfo?.harness?.engine,
        demoMode,
        labels: {
          defaultRoute: t("hub.model.defaultRoute"),
          routeSlots: t("hub.model.routeSlots"),
          defaultBadge: t("hub.model.defaultBadge"),
          localBadge: t("hub.model.localBadge"),
          smartRouting: t("hub.model.smartRouting"),
          demoMode: t("common.demoMode"),
        },
      }),
    [demoMode, gatewayAliases, gatewayProviders, sysInfo?.harness?.engine, t],
  );

  const activeModelValue = useMemo(
    () => resolveActiveModelValue(modelOptions, selectedModel),
    [modelOptions, selectedModel],
  );

  const activeModelOption = useMemo(
    () => modelOptions.find((m) => m.value === activeModelValue) ?? modelOptions[0],
    [activeModelValue, modelOptions],
  );

  const activeProviderBrandKey = useMemo(
    () =>
      resolveProviderBrandKey({
        activeModelValue,
        activeModelOption,
        engine: sysInfo?.harness?.engine,
        hasLogo: hasBuiltinLogo,
      }),
    [activeModelOption, activeModelValue, sysInfo?.harness?.engine],
  );

  const employeeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__default__", label: t("hub.employee.default") },
      ...agentProfiles.map((prof) => ({
        value: prof.id,
        label: prof.name,
        description: prof.model_alias || prof.slug,
      })),
    ],
    [agentProfiles, t],
  );

  const activeEmployeeLabel =
    employeeOptions.find((opt) => opt.value === (selectedAgentProfileId || "__default__"))?.label ??
    t("hub.employee.default");

  const inboxFilterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<InboxSourceFilter>>>(
    () => [
      { value: "all", label: t("hub.inbox.filter.all") },
      { value: "internal", label: t("hub.inbox.filter.internal") },
      { value: "channel", label: t("hub.inbox.filter.channel") },
      { value: "import", label: t("hub.inbox.filter.import") },
    ],
    [t],
  );

  const importFormatOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "whatsapp_txt", label: t("hub.importDialog.format.whatsapp_txt") },
      { value: "telegram_json", label: t("hub.importDialog.format.telegram_json") },
      { value: "wechat_json", label: t("hub.importDialog.format.wechat_json") },
      { value: "slack_json", label: t("hub.importDialog.format.slack_json") },
    ],
    [t],
  );

  const roomModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PrimaryRoomMode>>>(
    () => [
      { value: "mention", label: t("hub.room.mode.mention") },
      { value: "parallel_synthesis", label: t("hub.room.mode.parallel_synthesis") },
      { value: "debate", label: t("hub.room.mode.debate") },
      { value: "relay", label: t("hub.room.mode.relay") },
    ],
    [t],
  );

  const profileKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "internal", label: t("hub.profileDialog.kind.internal") },
      { value: "external_acp", label: t("hub.profileDialog.kind.external_acp") },
      { value: "external_mcp", label: t("hub.profileDialog.kind.external_mcp") },
    ],
    [t],
  );

  const modeOptions = useMemo<ReadonlyArray<{ value: TaskMode; label: string }>>(
    () => [
      { value: "execute", label: t("hub.mode.execute") },
      { value: "plan", label: t("hub.mode.plan") },
      { value: "deep_plan", label: t("hub.mode.deep_plan") },
    ],
    [t],
  );

  const activeTaskModeLabel =
    modeOptions.find((opt) => opt.value === taskMode)?.label ?? t("hub.mode.execute");

  const approvalModeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "confirm_write", label: t("hub.policy.confirm_write") },
      { value: "auto", label: t("hub.policy.auto") },
      { value: "confirm_all", label: t("hub.policy.confirm_all") },
    ],
    [t],
  );

  const activeApprovalModeLabel =
    approvalModeOptions.find((opt) => opt.value === approvalMode)?.label ??
    t("hub.policy.confirm_write");

  const profEngineOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__default__", label: t("hub.profileDialog.engine.default") },
      { value: "gateway", label: t("hub.profileDialog.engine.gateway") },
      { value: "pi_rpc", label: t("hub.profileDialog.engine.pi_rpc") },
      { value: "acp", label: t("hub.profileDialog.engine.acp") },
    ],
    [t],
  );

  const starterPrompts = useMemo(
    () => [t("hub.starter.1"), t("hub.starter.2"), t("hub.starter.3"), t("hub.starter.4")],
    [t],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name, description: sp.slug })),
    [spaces],
  );

  const slashCommands = useMemo<ReadonlyArray<ToneSlashCommand>>(() => {
    const iconProps = {
      className: "h-3.5 w-3.5",
      strokeWidth: TONE_ICON_STROKE,
      absoluteStrokeWidth: true,
      "aria-hidden": true as const,
    };
    return [
      ...enabledSkills.map((sk) => ({
        id: `skill:${sk.slug}`,
        command: sk.slug,
        label: sk.name || sk.slug,
        description: sk.description || sk.frontmatter?.description || sk.name || sk.slug,
        group: t("hub.slash.group.skills"),
        icon: createElement(Cpu, iconProps),
      })),
      ...(
        [
          ["execute", "hub.mode.execute"],
          ["plan", "hub.mode.plan"],
          ["deep_plan", "hub.mode.deep_plan"],
        ] as const
      ).map(([id, key]) => ({
        id,
        command: id,
        label: t(key),
        group: t("hub.slash.group.modes"),
        icon: createElement(Terminal, iconProps),
      })),
      {
        id: "action:new",
        command: "new",
        label: t("hub.newConversation"),
        description: t("hub.slash.action.new"),
        group: t("hub.slash.group.actions"),
        icon: createElement(Plus, iconProps),
      },
      {
        id: "action:compact",
        command: "compact",
        label: t("hub.compact.btn"),
        description: t("hub.slash.action.compact"),
        group: t("hub.slash.group.actions"),
        icon: createElement(Minimize2, iconProps),
      },
      {
        id: "action:export",
        command: "export",
        label: t("hub.export.btn"),
        description: t("hub.slash.action.export"),
        group: t("hub.slash.group.actions"),
        icon: createElement(Download, iconProps),
      },
      {
        id: "action:room",
        command: "room",
        label: t("hub.room.toggle"),
        description: t("hub.slash.action.room"),
        group: t("hub.slash.group.actions"),
        icon: createElement(Users, iconProps),
      },
    ];
  }, [enabledSkills, t]);

  return {
    spaceProjects,
    activeProjectName,
    enabledSkills,
    agentProfiles,
    setAgentProfiles,
    modelOptions,
    activeModelValue,
    activeModelOption,
    activeProviderBrandKey,
    employeeOptions,
    activeEmployeeLabel,
    inboxFilterOptions,
    importFormatOptions,
    roomModeOptions,
    profileKindOptions,
    modeOptions,
    activeTaskModeLabel,
    approvalModeOptions,
    activeApprovalModeLabel,
    profEngineOptions,
    starterPrompts,
    spaceOptions,
    slashCommands,
  };
}
