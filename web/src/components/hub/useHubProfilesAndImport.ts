import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

import { api } from "@/api";
import type { ToneUploadFile } from "@/components/ui/file-dropzone";
import { toneToast } from "@/components/ui/toaster";
import { deriveSafeSlug, formatHumanError, isConflictError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { AgentApprovalMode, AgentProfile, AgentProfileKind, ChatImportFormat } from "@/types";

import type { ChatListItem, HubRetryIntent } from "./hub-types";
import { formatByteSize } from "./hub-utils";

export interface UseHubProfilesAndImportOptions {
  selectedSpaceId: string | undefined;
  selectedSpaceSlug: string;
  activeModelValue: string;
  setAgentProfiles: Dispatch<SetStateAction<AgentProfile[]>>;
  setSelectedAgentSlugs: Dispatch<SetStateAction<string[]>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setRetryIntent: Dispatch<SetStateAction<HubRetryIntent | null>>;
  loadChatList: () => Promise<void>;
  selectExistingChat: (item: ChatListItem) => Promise<void>;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export function useHubProfilesAndImport({
  selectedSpaceId,
  selectedSpaceSlug,
  activeModelValue,
  setAgentProfiles,
  setSelectedAgentSlugs,
  setError,
  setRetryIntent,
  loadChatList,
  selectExistingChat,
  t,
}: UseHubProfilesAndImportOptions) {
  // History import state
  const [importUploadFiles, setImportUploadFiles] = useState<ToneUploadFile[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importingChat, setImportingChat] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importFormat, setImportFormat] = useState<ChatImportFormat>("whatsapp_txt");
  const [importTitle, setImportTitle] = useState("");
  const [importRawText, setImportRawText] = useState("");

  // Agent Profile CRUD dialog state
  const [profileOpen, setProfileOpen] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [deletingProfile, setDeletingProfile] = useState<AgentProfile | null>(null);
  const [deletingProf, setDeletingProf] = useState(false);
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profSlug, setProfSlug] = useState("");
  const [profName, setProfName] = useState("");
  const [profKind, setProfKind] = useState<AgentProfileKind>("internal");
  const [profEngine, setProfEngine] = useState("");
  const [profModelAlias, setProfModelAlias] = useState("default");
  const [profPersona, setProfPersona] = useState("");
  const [profSkillSlugs, setProfSkillSlugs] = useState<string[]>([]);
  const [profAllowedTools, setProfAllowedTools] = useState<string[]>([]);
  const [profApprovalMode, setProfApprovalMode] = useState<AgentApprovalMode>("confirm_write");
  const [profMaxTurns, setProfMaxTurns] = useState("6");

  const handleSaveProfile = useCallback(async () => {
    if (creatingProfile) return;
    const manualSlug = profSlug.trim();
    const name = profName.trim();
    if (!name) {
      setProfileError(t("hub.profileDialog.requiredError"));
      return;
    }
    setCreatingProfile(true);
    setProfileError(null);
    try {
      const parsedTurns = Number.parseInt(profMaxTurns, 10);
      const maxToolTurns =
        Number.isFinite(parsedTurns) && parsedTurns >= 1 && parsedTurns <= 12 ? parsedTurns : 6;
      const toolScope = {
        ...(profSkillSlugs.length > 0 ? { skill_slugs: profSkillSlugs } : {}),
        ...(profAllowedTools.length > 0 ? { allowed_tools: profAllowedTools } : {}),
      };
      const defaultPolicy = { approval_mode: profApprovalMode, max_tool_turns: maxToolTurns };
      const resolvedEngine = profEngine && profEngine !== "__default__" ? profEngine : undefined;

      if (editingProfileId) {
        const updated = await api.updateAgentProfile(editingProfileId, {
          name,
          kind: profKind,
          engine: resolvedEngine,
          model_alias: profModelAlias.trim() || "default",
          persona_md: profPersona.trim(),
          tool_scope: toolScope,
          default_policy: defaultPolicy,
        });
        setAgentProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        setProfileOpen(false);
        setEditingProfileId(null);
        setProfSlug("");
        setProfName("");
        setProfEngine("");
        setProfPersona("");
        setProfSkillSlugs([]);
        setProfAllowedTools([]);
        toneToast.success(t("hub.room.profileUpdatedToast", { name: updated.name }));
      } else {
        let created: AgentProfile | null = null;
        const maxAttempts = manualSlug ? 1 : 3;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const candidateSlug = manualSlug || deriveSafeSlug(name, "agent", attempt);
          try {
            created = await api.createAgentProfile({
              slug: candidateSlug,
              name,
              kind: profKind,
              engine: resolvedEngine,
              model_alias: profModelAlias.trim() || "default",
              persona_md: profPersona.trim() || undefined,
              tool_scope: toolScope,
              default_policy: defaultPolicy,
              space_id: selectedSpaceId,
            });
            break;
          } catch (createErr) {
            if (!manualSlug && isConflictError(createErr) && attempt < maxAttempts - 1) continue;
            throw createErr;
          }
        }
        if (!created) return;
        setAgentProfiles((prev) => [created, ...prev]);
        setSelectedAgentSlugs((prev) =>
          prev.includes(created.slug) ? prev : [...prev, created.slug],
        );
        setProfileOpen(false);
        setProfSlug("");
        setProfName("");
        setProfEngine("");
        setProfPersona("");
        setProfSkillSlugs([]);
        setProfAllowedTools([]);
        toneToast.success(t("hub.profileDialog.createdToast", { name: created.name }));
      }
    } catch (err) {
      setProfileError(formatHumanError(err, t, "hub.sendFailed").message);
    } finally {
      setCreatingProfile(false);
    }
  }, [
    creatingProfile,
    editingProfileId,
    profAllowedTools,
    profApprovalMode,
    profEngine,
    profKind,
    profMaxTurns,
    profModelAlias,
    profName,
    profPersona,
    profSkillSlugs,
    profSlug,
    selectedSpaceId,
    setAgentProfiles,
    setSelectedAgentSlugs,
    t,
  ]);

  const openEditProfileDialog = useCallback((prof: AgentProfile) => {
    setEditingProfileId(prof.id);
    setProfSlug(prof.slug);
    setProfName(prof.name);
    setProfKind(prof.kind || "internal");
    setProfEngine(prof.engine || "__default__");
    setProfModelAlias(prof.model_alias || "default");
    setProfPersona(prof.persona_md || "");
    setProfSkillSlugs(
      Array.isArray(prof.tool_scope?.skill_slugs) ? prof.tool_scope.skill_slugs : [],
    );
    setProfAllowedTools(
      Array.isArray(prof.tool_scope?.allowed_tools) ? prof.tool_scope.allowed_tools : [],
    );
    const rawPolicyMode = String(prof.default_policy?.approval_mode ?? "confirm_write");
    setProfApprovalMode(
      rawPolicyMode === "auto" || rawPolicyMode === "confirm_all" ? rawPolicyMode : "confirm_write",
    );
    setProfMaxTurns(String(prof.default_policy?.max_tool_turns ?? 6));
    setProfileError(null);
    setProfileOpen(true);
  }, []);

  const openCreateProfileDialog = useCallback(() => {
    setEditingProfileId(null);
    setProfSlug("");
    setProfName("");
    setProfKind("internal");
    setProfEngine("__default__");
    setProfModelAlias(activeModelValue || "default");
    setProfPersona("");
    setProfSkillSlugs([]);
    setProfAllowedTools([]);
    setProfApprovalMode("confirm_write");
    setProfMaxTurns("6");
    setProfileError(null);
    setProfileOpen(true);
  }, [activeModelValue]);

  const handleConfirmDeleteProfile = useCallback(async () => {
    if (!deletingProfile || deletingProf) return;
    const target = deletingProfile;
    setDeletingProf(true);
    setError(null);
    setRetryIntent(null);
    try {
      await api.deleteAgentProfile(target.id);
      setAgentProfiles((prev) => prev.filter((p) => p.id !== target.id));
      setSelectedAgentSlugs((prev) => prev.filter((s) => s !== target.slug));
      setDeletingProfile(null);
      toneToast.success(t("hub.room.profileDeletedToast", { name: target.name }));
    } catch (err) {
      setDeletingProfile(null);
      setError(formatHumanError(err, t, "hub.sendFailed").message);
      setRetryIntent({ kind: "deleteProfile", profile: target });
    } finally {
      setDeletingProf(false);
    }
  }, [
    deletingProf,
    deletingProfile,
    setAgentProfiles,
    setError,
    setRetryIntent,
    setSelectedAgentSlugs,
    t,
  ]);

  const handleSelectImportFiles = useCallback(
    async (files: File[]) => {
      const file = files[0];
      if (!file) return;
      try {
        const text = await file.text();
        setImportRawText(text);
        if (!importTitle.trim()) setImportTitle(file.name.replace(/\.[^.]+$/, ""));
        const lower = file.name.toLowerCase();
        if (lower.endsWith(".txt")) setImportFormat("whatsapp_txt");
        else if (lower.includes("telegram") || lower === "result.json")
          setImportFormat("telegram_json");
        else if (lower.includes("slack")) setImportFormat("slack_json");
        else if (lower.endsWith(".json")) setImportFormat("wechat_json");
        setImportUploadFiles([
          {
            id: `${file.name}-${file.size}-${file.lastModified}`,
            name: file.name,
            size: formatByteSize(file.size),
            progress: 100,
            status: "done",
          },
        ]);
        setImportError(null);
      } catch (err) {
        setImportError(formatHumanError(err, t, "hub.loadConvFailed").message);
      }
    },
    [importTitle, t],
  );

  const handleImportHistory = useCallback(async () => {
    if (importingChat) return;
    const title = importTitle.trim();
    const rawText = importRawText.trim();
    if (!title || !rawText) {
      setImportError(t("hub.importDialog.requiredError"));
      return;
    }
    setImportingChat(true);
    setImportError(null);
    try {
      const res = await api.importConversationHistory(selectedSpaceSlug, {
        format: importFormat,
        title,
        raw_text: rawText,
      });
      setImportOpen(false);
      setImportTitle("");
      setImportRawText("");
      setImportUploadFiles([]);
      toneToast.success(
        t("hub.importDialog.successToast", {
          imported: res.imported_count ?? 0,
          skipped: res.deduplicated_count ?? res.skipped_count ?? 0,
        }),
      );
      await loadChatList();
      const targetId = res.conversation?.id ?? res.conversation_id;
      if (targetId) {
        await selectExistingChat({
          id: targetId,
          backend: "conversations",
          spaceSlug: selectedSpaceSlug,
          title: res.conversation?.title || res.title || title,
          mode: "execute",
          status: "active",
          lastSeq: res.conversation?.last_seq ?? 0,
          sourceKind: "import",
          isRoom: false,
        });
      }
    } catch (err) {
      setImportError(formatHumanError(err, t, "hub.loadConvFailed").message);
    } finally {
      setImportingChat(false);
    }
  }, [
    importFormat,
    importRawText,
    importTitle,
    importingChat,
    loadChatList,
    selectExistingChat,
    selectedSpaceSlug,
    t,
  ]);

  return {
    importUploadFiles,
    setImportUploadFiles,
    importOpen,
    setImportOpen,
    importingChat,
    importError,
    setImportError,
    importFormat,
    setImportFormat,
    importTitle,
    setImportTitle,
    importRawText,
    setImportRawText,
    handleSelectImportFiles,
    handleImportHistory,
    profileOpen,
    setProfileOpen,
    editingProfileId,
    setEditingProfileId,
    deletingProfile,
    setDeletingProfile,
    deletingProf,
    creatingProfile,
    profileError,
    setProfileError,
    profSlug,
    setProfSlug,
    profName,
    setProfName,
    profKind,
    setProfKind,
    profEngine,
    setProfEngine,
    profModelAlias,
    setProfModelAlias,
    profPersona,
    setProfPersona,
    profSkillSlugs,
    setProfSkillSlugs,
    profAllowedTools,
    setProfAllowedTools,
    profApprovalMode,
    setProfApprovalMode,
    profMaxTurns,
    setProfMaxTurns,
    handleSaveProfile,
    openEditProfileDialog,
    openCreateProfileDialog,
    handleConfirmDeleteProfile,
  };
}
