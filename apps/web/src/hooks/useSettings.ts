import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { apiClient, humanizeApiError } from '../api/client';
import {
  checkUpdates,
  createMember,
  createProvider,
  createSpace,
  deleteProvider,
  deleteSpace,
  fetchDraftProviderModels,
  fetchProviderModels,
  fetchSettings,
  fetchUsage,
  listAuditLogs,
  listKbDocuments,
  listMembers,
  listProviders,
  listSpaceMembers,
  listSpaces,
  listTables,
  listUpdateJobs,
  removeSpaceMember,
  testProvider,
  updateMember,
  updateProvider,
  updateSettings,
  updateSpace,
  upsertSpaceMember,
} from '../api/endpoints';
import {
  analyzeSmartPasteBaseUrl,
  buildDesensitizedProviderDiagnostic,
  detectApiKeyProtocolMismatch,
  findProviderPreset,
  mergeModelsSelection,
  parseModelsText,
  resolveProviderEndpointPreview,
  sanitizeApiKeyInput,
  type SmartPasteAssist,
} from './providerPresets';
import type {
  ApiTokenScope,
  ApiTokenSummary,
  AuditLogEntry,
  DocumentSummary,
  OidcProviderSummary,
  PluginSummary,
  ProviderKind,
  ProviderSummary,
  ProviderTestResponse,
  Role,
  SessionSummary,
  ShareLinkSummary,
  ShareResourceKind,
  SpaceId,
  SpaceMemberSummary,
  SpaceRole,
  SpaceSummary,
  SystemSettingsView,
  TableSummary,
  UpdateCheckResponse,
  UpdateJobSummary,
  UsageSummary,
  UserSummary,
} from '../api/types';
import {
  useAppState,
  type PluginScope,
  type ThemePreference,
} from '../state/app-store';

/* ==========================================================================
   Shared Types & Helpers
   ========================================================================== */

export type LiveSettingsSection =
  | 'spaces'
  | 'plugins'
  | 'members'
  | 'security'
  | 'providers'
  | 'audit'
  | 'general';

export const AUDIT_PAGE_SIZE = 20;

export type SettingsFeedback =
  | { kind: 'none' }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; message: string };

export type SettingsAsyncState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'saving' }
  | { status: 'deleting' }
  | { status: 'busy'; targetId?: string };

export type PluginActionState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'updating'; pluginId: string }
  | { status: 'error'; message: string }
  | { status: 'notice'; message: string };

export type SecurityActionState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'busy' }
  | { status: 'error'; message: string }
  | { status: 'notice'; message: string };

export type SecurityDialogMode =
  | 'none'
  | 'create_token'
  | 'create_share'
  | 'create_oidc';

export type SecurityConfirmTarget =
  | { kind: 'session'; item: SessionSummary }
  | { kind: 'token_rotate'; item: ApiTokenSummary }
  | { kind: 'token_revoke'; item: ApiTokenSummary }
  | { kind: 'share_revoke'; item: ShareLinkSummary }
  | { kind: 'oidc_delete'; item: OidcProviderSummary };

export interface RevealedTokenBanner {
  name: string;
  token: string;
  mode: 'created' | 'rotated';
  copied: boolean;
}

export interface RevealedShareBanner {
  title: string;
  url: string;
  copied: boolean;
}

export interface SpaceEditorState {
  mode: 'closed' | 'create' | 'edit';
  editingSpace: SpaceSummary | null;
  name: string;
  slug: string;
  description: string;
}

export interface SpaceMembersDialogState {
  space: SpaceSummary | null;
  phase: 'idle' | 'loading' | 'saving';
  members: SpaceMemberSummary[];
  selectedUserId: string;
  selectedRole: SpaceRole;
  removeTarget: SpaceMemberSummary | null;
}

export interface InviteMemberDialogState {
  mode: 'closed' | 'open';
  email: string;
  displayName: string;
  password: string;
  role: Role;
}

export interface ProviderEditorState {
  mode: 'closed' | 'create' | 'edit';
  editingProvider: ProviderSummary | null;
  selectedPresetId: string | null;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  modelsText: string;
  apiKey: string;
  isDefault: boolean;
  enabled: boolean;
  smartPasteAssist: SmartPasteAssist | null;
  keySanitizeNotice: string | null;
  fetchedModels: string[];
  selectedFetchedModels: string[];
  modelsFetchState: 'idle' | 'loading' | 'error';
  modelsFetchError: string | null;
}

export interface ShareResourcesState {
  phase: 'idle' | 'loading';
  docs: DocumentSummary[];
  tables: TableSummary[];
  error: string | null;
}

export interface ShareFormState {
  spaceId: SpaceId;
  resourceKind: ShareResourceKind;
  resourceId: string;
  title: string;
  passcode: string;
  expiresPreset: '24' | '168' | '720' | 'never';
}

export interface TokenFormState {
  name: string;
  scopePreset: 'read' | 'read_write';
  expiresDays: string;
}

export interface OidcFormState {
  slug: string;
  displayName: string;
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  autoProvision: boolean;
}

const ROLE_LABELS: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
};

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    document.execCommand('copy');
    document.body.removeChild(helper);
    return true;
  } catch {
    return false;
  }
}

/* ==========================================================================
   Main Shell Hook: useSettings
   ========================================================================== */

export interface UseSettingsOptions {
  section?: LiveSettingsSection;
  initialSection?: LiveSettingsSection;
  onSectionChange?: (section: LiveSettingsSection) => void;
  onOpenWhatsNew?: () => void;
}

export function useSettings({
  section,
  initialSection = 'spaces',
  onSectionChange,
  onOpenWhatsNew,
}: UseSettingsOptions = {}) {
  const { user, updateCheck, refreshUpdates } = useAppState();
  const [internalSection, setInternalSection] =
    useState<LiveSettingsSection>(initialSection);
  const [whatsNewState, setWhatsNewState] = useState<'closed' | 'open'>(
    'closed',
  );

  const activeSection = section ?? internalSection;
  const isAdmin = useMemo(
    () => user?.role === 'owner' || user?.role === 'admin',
    [user?.role],
  );
  const currentUserId = user?.id ?? null;

  const handleSelectSection = useCallback(
    (next: LiveSettingsSection) => {
      setInternalSection(next);
      onSectionChange?.(next);
    },
    [onSectionChange],
  );

  const handleOpenWhatsNew = useCallback(() => {
    if (onOpenWhatsNew) {
      onOpenWhatsNew();
    } else {
      setWhatsNewState('open');
    }
  }, [onOpenWhatsNew]);

  const handleWhatsNewOpenChange = useCallback((open: boolean) => {
    setWhatsNewState(open ? 'open' : 'closed');
  }, []);

  return {
    activeSection,
    isAdmin,
    currentUserId,
    updateCheck,
    refreshUpdates,
    localSheetOpen: whatsNewState === 'open',
    handleSelectSection,
    handleOpenWhatsNew,
    handleWhatsNewOpenChange,
  };
}

/* ==========================================================================
   Domain Hook 1: useSettingsSpaces
   ========================================================================== */

const EMPTY_SPACE_EDITOR: SpaceEditorState = {
  mode: 'closed',
  editingSpace: null,
  name: '',
  slug: '',
  description: '',
};

const EMPTY_SPACE_MEMBERS: SpaceMembersDialogState = {
  space: null,
  phase: 'idle',
  members: [],
  selectedUserId: '',
  selectedRole: 'editor',
  removeTarget: null,
};

export function useSettingsSpaces() {
  const { refreshSpaces } = useAppState();
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [orgMembers, setOrgMembers] = useState<UserSummary[]>([]);
  const [phase, setPhase] = useState<SettingsAsyncState>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [editor, setEditor] = useState<SpaceEditorState>(EMPTY_SPACE_EDITOR);
  const [deleteTarget, setDeleteTarget] = useState<SpaceSummary | null>(null);
  const [membersDialog, setMembersDialog] =
    useState<SpaceMembersDialogState>(EMPTY_SPACE_MEMBERS);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setPhase({ status: 'loading' });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const [spaceList, memberList] = await Promise.all([
        listSpaces(signal),
        listMembers(signal).catch(() => []),
      ]);
      if (signal?.aborted) return;
      setSpaces(spaceList);
      setOrgMembers(memberList);
      setPhase({ status: 'idle' });
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setPhase({ status: 'idle' });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const openCreateDialog = useCallback(() => {
    setEditor({
      mode: 'create',
      editingSpace: null,
      name: '',
      slug: '',
      description: '',
    });
  }, []);

  const openEditDialog = useCallback((space: SpaceSummary) => {
    setEditor({
      mode: 'edit',
      editingSpace: space,
      name: space.name,
      slug: space.slug,
      description: space.description,
    });
  }, []);

  const setEditorOpen = useCallback((open: boolean) => {
    if (!open) setEditor(EMPTY_SPACE_EDITOR);
  }, []);

  const updateEditorField = useCallback(
    (field: 'name' | 'slug' | 'description', value: string) => {
      setEditor((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleSaveSpace = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const trimmedName = editor.name.trim();
      if (!trimmedName) return;

      setPhase({ status: 'saving' });
      setFeedback({ kind: 'none' });
      try {
        if (editor.editingSpace) {
          await updateSpace(editor.editingSpace.id, {
            name: trimmedName,
            description: editor.description.trim(),
          });
          setFeedback({
            kind: 'notice',
            message: `已更新空间「${trimmedName}」。`,
          });
        } else {
          await createSpace({
            name: trimmedName,
            slug: editor.slug.trim() || null,
            description: editor.description.trim() || null,
          });
          setFeedback({
            kind: 'notice',
            message: `已创建空间「${trimmedName}」。`,
          });
        }
        setEditor(EMPTY_SPACE_EDITOR);
        await Promise.all([loadData(), refreshSpaces()]);
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [editor, loadData, refreshSpaces],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setPhase({ status: 'deleting' });
    setFeedback({ kind: 'none' });
    try {
      await deleteSpace(deleteTarget.id);
      setFeedback({
        kind: 'notice',
        message: `已删除空间「${deleteTarget.name}」。`,
      });
      setDeleteTarget(null);
      await Promise.all([loadData(), refreshSpaces()]);
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setPhase({ status: 'idle' });
    }
  }, [deleteTarget, loadData, refreshSpaces]);

  const openMembersDialog = useCallback(async (space: SpaceSummary) => {
    setMembersDialog({
      space,
      phase: 'loading',
      members: [],
      selectedUserId: '',
      selectedRole: 'editor',
      removeTarget: null,
    });
    try {
      const list = await listSpaceMembers(space.id);
      setMembersDialog((prev) =>
        prev.space?.id === space.id
          ? { ...prev, members: list, phase: 'idle' }
          : prev,
      );
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setMembersDialog((prev) =>
        prev.space?.id === space.id ? { ...prev, phase: 'idle' } : prev,
      );
    }
  }, []);

  const closeMembersDialog = useCallback(() => {
    setMembersDialog(EMPTY_SPACE_MEMBERS);
  }, []);

  const setSelectedUserId = useCallback((userId: string) => {
    setMembersDialog((prev) => ({ ...prev, selectedUserId: userId }));
  }, []);

  const setSelectedSpaceRole = useCallback((role: SpaceRole) => {
    setMembersDialog((prev) => ({ ...prev, selectedRole: role }));
  }, []);

  const setRemoveMemberTarget = useCallback(
    (target: SpaceMemberSummary | null) => {
      setMembersDialog((prev) => ({ ...prev, removeTarget: target }));
    },
    [],
  );

  const handleUpsertSpaceMember = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const targetSpace = membersDialog.space;
      if (!targetSpace || !membersDialog.selectedUserId) return;
      setMembersDialog((prev) => ({ ...prev, phase: 'saving' }));
      setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
      try {
        await upsertSpaceMember(targetSpace.id, {
          user_id: membersDialog.selectedUserId,
          role: membersDialog.selectedRole,
        });
        const updated = await listSpaceMembers(targetSpace.id);
        setMembersDialog((prev) => ({
          ...prev,
          members: updated,
          selectedUserId: '',
          phase: 'idle',
        }));
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setMembersDialog((prev) => ({ ...prev, phase: 'idle' }));
      }
    },
    [membersDialog.selectedRole, membersDialog.selectedUserId, membersDialog.space],
  );

  const handleChangeMemberRole = useCallback(
    async (member: SpaceMemberSummary, nextRole: SpaceRole) => {
      const targetSpace = membersDialog.space;
      if (!targetSpace) return;
      setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
      try {
        await upsertSpaceMember(targetSpace.id, {
          user_id: member.user_id,
          role: nextRole,
        });
        const updated = await listSpaceMembers(targetSpace.id);
        setMembersDialog((prev) => ({ ...prev, members: updated }));
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [membersDialog.space],
  );

  const handleConfirmRemoveSpaceMember = useCallback(async () => {
    const targetSpace = membersDialog.space;
    const removeTarget = membersDialog.removeTarget;
    if (!targetSpace || !removeTarget) return;
    setMembersDialog((prev) => ({ ...prev, phase: 'saving' }));
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      await removeSpaceMember(targetSpace.id, removeTarget.user_id);
      const updated = await listSpaceMembers(targetSpace.id);
      setMembersDialog((prev) => ({
        ...prev,
        members: updated,
        removeTarget: null,
        phase: 'idle',
      }));
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setMembersDialog((prev) => ({ ...prev, phase: 'idle' }));
    }
  }, [membersDialog.removeTarget, membersDialog.space]);

  return {
    spaces,
    orgMembers,
    phase,
    feedback,
    editor,
    deleteTarget,
    membersDialog,
    loadData,
    openCreateDialog,
    openEditDialog,
    setEditorOpen,
    updateEditorField,
    handleSaveSpace,
    setDeleteTarget,
    handleConfirmDelete,
    openMembersDialog,
    closeMembersDialog,
    setSelectedUserId,
    setSelectedSpaceRole,
    setRemoveMemberTarget,
    handleUpsertSpaceMember,
    handleChangeMemberRole,
    handleConfirmRemoveSpaceMember,
  };
}

/* ==========================================================================
   Domain Hook 2: useSettingsMembers
   ========================================================================== */

const EMPTY_INVITE_DIALOG: InviteMemberDialogState = {
  mode: 'closed',
  email: '',
  displayName: '',
  password: '',
  role: 'member',
};

export function useSettingsMembers() {
  const [members, setMembers] = useState<UserSummary[]>([]);
  const [phase, setPhase] = useState<SettingsAsyncState>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [inviteDialog, setInviteDialog] =
    useState<InviteMemberDialogState>(EMPTY_INVITE_DIALOG);

  const loadMembers = useCallback(async (signal?: AbortSignal) => {
    setPhase({ status: 'loading' });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const list = await listMembers(signal);
      if (signal?.aborted) return;
      setMembers(list);
      setPhase({ status: 'idle' });
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setPhase({ status: 'idle' });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadMembers(controller.signal);
    return () => controller.abort();
  }, [loadMembers]);

  const setInviteOpen = useCallback((open: boolean) => {
    if (open) {
      setInviteDialog((prev) => ({ ...prev, mode: 'open' }));
    } else {
      setInviteDialog((prev) => ({ ...prev, mode: 'closed' }));
    }
  }, []);

  const updateInviteField = useCallback(
    (field: 'email' | 'displayName' | 'password', value: string) => {
      setInviteDialog((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const setInviteRole = useCallback((role: Role) => {
    setInviteDialog((prev) => ({ ...prev, role }));
  }, []);

  const handleCreateMember = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (
        !inviteDialog.email.trim() ||
        !inviteDialog.displayName.trim() ||
        !inviteDialog.password
      ) {
        return;
      }
      setPhase({ status: 'saving' });
      setFeedback({ kind: 'none' });
      try {
        const created = await createMember({
          email: inviteDialog.email.trim(),
          display_name: inviteDialog.displayName.trim(),
          password: inviteDialog.password,
          role: inviteDialog.role,
        });
        setInviteDialog(EMPTY_INVITE_DIALOG);
        setFeedback({
          kind: 'notice',
          message: `已添加成员「${created.display_name}」。`,
        });
        await loadMembers();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [inviteDialog, loadMembers],
  );

  const handleRoleChange = useCallback(
    async (member: UserSummary, nextRole: Role) => {
      setPhase({ status: 'busy', targetId: member.id });
      setFeedback({ kind: 'none' });
      try {
        await updateMember(member.id, { role: nextRole });
        setFeedback({
          kind: 'notice',
          message: `已将「${member.display_name}」角色调整为${ROLE_LABELS[nextRole]}。`,
        });
        await loadMembers();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [loadMembers],
  );

  const handleToggleStatus = useCallback(
    async (member: UserSummary) => {
      const nextStatus = member.status === 'active' ? 'disabled' : 'active';
      setPhase({ status: 'busy', targetId: member.id });
      setFeedback({ kind: 'none' });
      try {
        await updateMember(member.id, { status: nextStatus });
        setFeedback({
          kind: 'notice',
          message: `已${nextStatus === 'active' ? '启用' : '停用'}账号「${member.display_name}」。`,
        });
        await loadMembers();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [loadMembers],
  );

  return {
    members,
    phase,
    feedback,
    inviteDialog,
    loadMembers,
    setInviteOpen,
    updateInviteField,
    setInviteRole,
    handleCreateMember,
    handleRoleChange,
    handleToggleStatus,
  };
}

/* ==========================================================================
   Domain Hook 3: useSettingsProviders
   ========================================================================== */

const EMPTY_PROVIDER_EDITOR: ProviderEditorState = {
  mode: 'closed',
  editingProvider: null,
  selectedPresetId: null,
  name: '',
  kind: 'openai_compatible',
  baseUrl: '',
  defaultModel: '',
  modelsText: '',
  apiKey: '',
  isDefault: false,
  enabled: true,
  smartPasteAssist: null,
  keySanitizeNotice: null,
  fetchedModels: [],
  selectedFetchedModels: [],
  modelsFetchState: 'idle',
  modelsFetchError: null,
};

export function useSettingsProviders() {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [phase, setPhase] = useState<SettingsAsyncState>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [testResults, setTestResults] = useState<
    Record<string, ProviderTestResponse>
  >({});
  const [copiedDiagnosticId, setCopiedDiagnosticId] = useState<string | null>(
    null,
  );
  const [editor, setEditor] =
    useState<ProviderEditorState>(EMPTY_PROVIDER_EDITOR);
  const [deleteTarget, setDeleteTarget] = useState<ProviderSummary | null>(
    null,
  );

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setPhase({ status: 'loading' });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const [providerList, usageSummary] = await Promise.all([
        listProviders(signal),
        fetchUsage(30, signal).catch(() => null),
      ]);
      if (signal?.aborted) return;
      setProviders(providerList);
      setUsage(usageSummary);
      setPhase({ status: 'idle' });
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setPhase({ status: 'idle' });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const openCreateDialog = useCallback(() => {
    setEditor({
      ...EMPTY_PROVIDER_EDITOR,
      mode: 'create',
      isDefault: providers.length === 0,
    });
  }, [providers.length]);

  const openEditDialog = useCallback((provider: ProviderSummary) => {
    setEditor({
      ...EMPTY_PROVIDER_EDITOR,
      mode: 'edit',
      editingProvider: provider,
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.base_url,
      defaultModel: provider.default_model,
      modelsText: provider.models.join(', '),
      apiKey: '',
      isDefault: provider.is_default,
      enabled: provider.enabled,
    });
  }, []);

  const setEditorOpen = useCallback((open: boolean) => {
    if (!open) setEditor(EMPTY_PROVIDER_EDITOR);
  }, []);

  const updateEditorField = useCallback(
    <K extends keyof ProviderEditorState>(
      field: K,
      value: ProviderEditorState[K],
    ) => {
      setEditor((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const applyPreset = useCallback((presetId: string) => {
    const preset = findProviderPreset(presetId);
    if (!preset) return;
    setEditor((prev) => ({
      ...prev,
      selectedPresetId: preset.id,
      name: preset.label,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      defaultModel: preset.defaultModel,
      modelsText: preset.suggestedModels.join(', '),
      smartPasteAssist: null,
      fetchedModels: [],
      selectedFetchedModels: [],
      modelsFetchState: 'idle',
      modelsFetchError: null,
    }));
  }, []);

  const handleBaseUrlChange = useCallback((rawValue: string) => {
    setEditor((prev) => {
      const assist = analyzeSmartPasteBaseUrl(rawValue, prev.kind);
      if (assist.didStrip) {
        return {
          ...prev,
          baseUrl: assist.cleanedBaseUrl,
          smartPasteAssist: assist,
        };
      }
      return {
        ...prev,
        baseUrl: rawValue,
        smartPasteAssist:
          prev.smartPasteAssist && rawValue === prev.smartPasteAssist.originalUrl
            ? { ...prev.smartPasteAssist, restored: true }
            : null,
      };
    });
  }, []);

  const restoreOriginalBaseUrl = useCallback(() => {
    setEditor((prev) => {
      if (!prev.smartPasteAssist) return prev;
      const rawOriginal = prev.smartPasteAssist.originalUrl;
      const restoredValue = rawOriginal.endsWith('#')
        ? rawOriginal
        : `${rawOriginal}#`;
      return {
        ...prev,
        baseUrl: restoredValue,
        smartPasteAssist: { ...prev.smartPasteAssist, restored: true },
      };
    });
  }, []);

  const applySuggestedKind = useCallback((nextKind: ProviderKind) => {
    setEditor((prev) => ({
      ...prev,
      kind: nextKind,
      smartPasteAssist: prev.smartPasteAssist
        ? { ...prev.smartPasteAssist, suggestedKind: null }
        : null,
    }));
  }, []);

  const handleApiKeyChange = useCallback((rawValue: string) => {
    const sanitized = sanitizeApiKeyInput(rawValue);
    setEditor((prev) => ({
      ...prev,
      apiKey: sanitized.cleaned,
      keySanitizeNotice: sanitized.wasSanitized
        ? `已本地清洗 ${sanitized.reasons.join('、')}（零外发）。`
        : null,
    }));
  }, []);

  const handleFetchModels = useCallback(async () => {
    const trimmedUrl = editor.baseUrl.trim();
    if (!trimmedUrl) {
      setEditor((prev) => ({
        ...prev,
        modelsFetchState: 'error',
        modelsFetchError: '请先填写 Base URL 再拉取模型列表。',
      }));
      return;
    }

    setEditor((prev) => ({
      ...prev,
      modelsFetchState: 'loading',
      modelsFetchError: null,
    }));

    try {
      const canUseSavedProvider =
        Boolean(editor.editingProvider) &&
        !editor.apiKey.trim() &&
        editor.editingProvider?.base_url === trimmedUrl &&
        editor.editingProvider?.kind === editor.kind;

      const res =
        canUseSavedProvider && editor.editingProvider
          ? await fetchProviderModels(editor.editingProvider.id)
          : await fetchDraftProviderModels({
              kind: editor.kind,
              base_url: trimmedUrl,
              api_key: editor.apiKey.trim() || null,
              provider_id: editor.editingProvider?.id ?? null,
            });

      const uniqueModels = Array.from(
        new Set(res.models.map((m) => m.trim()).filter(Boolean)),
      );

      setEditor((prev) => {
        const existing = parseModelsText(prev.modelsText);
        const existingSet = new Set(existing);
        const preselected = uniqueModels.filter(
          (m) => existingSet.has(m) || m === prev.defaultModel.trim(),
        );
        const nextSelected =
          preselected.length > 0
            ? preselected
            : uniqueModels.slice(0, Math.min(3, uniqueModels.length));
        const nextDefault =
          prev.defaultModel.trim() || nextSelected[0] || uniqueModels[0] || '';
        return {
          ...prev,
          fetchedModels: uniqueModels,
          selectedFetchedModels: nextSelected,
          defaultModel: nextDefault,
          modelsText:
            nextSelected.length > 0
              ? mergeModelsSelection(nextSelected, nextDefault)
              : prev.modelsText,
          modelsFetchState: 'idle',
          modelsFetchError:
            uniqueModels.length === 0 ? '远端未返回可用模型列表。' : null,
        };
      });
    } catch (err) {
      setEditor((prev) => ({
        ...prev,
        modelsFetchState: 'error',
        modelsFetchError: humanizeApiError(err),
      }));
    }
  }, [
    editor.apiKey,
    editor.baseUrl,
    editor.editingProvider,
    editor.kind,
  ]);

  const toggleFetchedModel = useCallback((modelId: string) => {
    setEditor((prev) => {
      const exists = prev.selectedFetchedModels.includes(modelId);
      const nextSelected = exists
        ? prev.selectedFetchedModels.filter((m) => m !== modelId)
        : [...prev.selectedFetchedModels, modelId];
      const nextDefault =
        !prev.defaultModel.trim() && nextSelected.length > 0
          ? nextSelected[0]
          : prev.defaultModel;
      return {
        ...prev,
        selectedFetchedModels: nextSelected,
        defaultModel: nextDefault,
        modelsText: mergeModelsSelection(nextSelected, nextDefault),
      };
    });
  }, []);

  const endpointPreview = useMemo(
    () =>
      resolveProviderEndpointPreview(
        editor.baseUrl,
        editor.kind,
        editor.defaultModel,
      ),
    [editor.baseUrl, editor.defaultModel, editor.kind],
  );

  const keyMismatchWarning = useMemo(
    () => detectApiKeyProtocolMismatch(editor.apiKey, editor.kind),
    [editor.apiKey, editor.kind],
  );

  const showDevMockHint = import.meta.env.DEV;

  const fillMockLocal = useCallback(() => {
    if (!import.meta.env.DEV) return;
    setEditor((prev) => ({
      ...prev,
      selectedPresetId: null,
      name: prev.name.trim() || '本地模拟网关',
      kind: 'openai_compatible',
      baseUrl: 'mock://local',
      defaultModel: 'mock-echo-v1',
      modelsText: 'mock-echo-v1',
      apiKey: '',
      smartPasteAssist: null,
      keySanitizeNotice: null,
    }));
  }, []);

  const handleSaveProvider = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (
        !editor.name.trim() ||
        !editor.baseUrl.trim() ||
        !editor.defaultModel.trim()
      ) {
        return;
      }

      const parsedModels = parseModelsText(editor.modelsText);
      const models =
        parsedModels.length > 0 ? parsedModels : [editor.defaultModel.trim()];
      const cleanedKey = sanitizeApiKeyInput(editor.apiKey).cleaned;

      setPhase({ status: 'saving' });
      setFeedback({ kind: 'none' });
      try {
        if (editor.editingProvider) {
          await updateProvider(editor.editingProvider.id, {
            name: editor.name.trim(),
            kind: editor.kind,
            base_url: editor.baseUrl.trim(),
            default_model: editor.defaultModel.trim(),
            models,
            api_key: cleanedKey ? cleanedKey : null,
            is_default: editor.isDefault,
            enabled: editor.enabled,
          });
          setFeedback({
            kind: 'notice',
            message: `已更新模型供应商「${editor.name.trim()}」。`,
          });
        } else {
          await createProvider({
            name: editor.name.trim(),
            kind: editor.kind,
            base_url: editor.baseUrl.trim(),
            default_model: editor.defaultModel.trim(),
            models,
            api_key: cleanedKey ? cleanedKey : null,
            is_default: editor.isDefault,
            enabled: editor.enabled,
          });
          setFeedback({
            kind: 'notice',
            message: `已添加模型供应商「${editor.name.trim()}」。`,
          });
        }
        setEditor(EMPTY_PROVIDER_EDITOR);
        await loadData();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [editor, loadData],
  );

  const handleTestProvider = useCallback(async (provider: ProviderSummary) => {
    setPhase({ status: 'busy', targetId: provider.id });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const res = await testProvider(provider.id);
      setTestResults((prev) => ({ ...prev, [provider.id]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: false,
          latency_ms: 0,
          message: humanizeApiError(err),
        },
      }));
    } finally {
      setPhase({ status: 'idle' });
    }
  }, []);

  const handleCopyDiagnostic = useCallback(
    async (provider: ProviderSummary) => {
      const result = testResults[provider.id];
      if (!result) return;
      const text = buildDesensitizedProviderDiagnostic(provider, result);
      const ok = await copyTextToClipboard(text);
      if (ok) {
        setCopiedDiagnosticId(provider.id);
        window.setTimeout(() => {
          setCopiedDiagnosticId((prev) => (prev === provider.id ? null : prev));
        }, 1800);
      }
    },
    [testResults],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setPhase({ status: 'deleting' });
    setFeedback({ kind: 'none' });
    try {
      await deleteProvider(deleteTarget.id);
      setFeedback({
        kind: 'notice',
        message: `已删除模型供应商「${deleteTarget.name}」。`,
      });
      setDeleteTarget(null);
      await loadData();
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setPhase({ status: 'idle' });
    }
  }, [deleteTarget, loadData]);

  const totalTokens = usage
    ? usage.prompt_tokens + usage.completion_tokens
    : 0;

  return {
    providers,
    usage,
    totalTokens,
    phase,
    feedback,
    testResults,
    copiedDiagnosticId,
    editor,
    endpointPreview,
    keyMismatchWarning,
    deleteTarget,
    loadData,
    openCreateDialog,
    openEditDialog,
    showDevMockHint,
    setEditorOpen,
    updateEditorField,
    applyPreset,
    handleBaseUrlChange,
    restoreOriginalBaseUrl,
    applySuggestedKind,
    handleApiKeyChange,
    handleFetchModels,
    toggleFetchedModel,
    fillMockLocal,
    handleSaveProvider,
    handleTestProvider,
    handleCopyDiagnostic,
    setDeleteTarget,
    handleConfirmDelete,
  };
}

/* ==========================================================================
   Domain Hook 4: useSettingsAudit
   ========================================================================== */

export function useSettingsAudit() {
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [memberMap, setMemberMap] = useState<Record<string, UserSummary>>({});
  const [offset, setOffset] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'loading'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const loadLogs = useCallback(
    async (nextOffset: number, signal?: AbortSignal) => {
      setPhase('loading');
      setError(null);
      try {
        const list = await listAuditLogs(
          { limit: AUDIT_PAGE_SIZE, offset: nextOffset },
          signal,
        );
        if (signal?.aborted) return;
        setLogs(list);
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadLogs(offset, controller.signal);
    return () => controller.abort();
  }, [loadLogs, offset]);

  useEffect(() => {
    const controller = new AbortController();
    listMembers(controller.signal)
      .then((list) => {
        const map: Record<string, UserSummary> = {};
        for (const item of list) {
          map[item.id] = item;
        }
        setMemberMap(map);
      })
      .catch(() => {
        // Ignore if member lookup fails.
      });
    return () => controller.abort();
  }, []);

  const hasPrev = offset > 0;
  const hasNext = logs.length === AUDIT_PAGE_SIZE;

  const resolveActor = useCallback(
    (actorId: string | null | undefined): string => {
      if (!actorId) return '系统';
      const member = memberMap[actorId];
      if (member) return member.display_name;
      return actorId.length > 10 ? `${actorId.slice(0, 8)}…` : actorId;
    },
    [memberMap],
  );

  const goPrev = useCallback(() => {
    setOffset((prev) => Math.max(0, prev - AUDIT_PAGE_SIZE));
  }, []);

  const goNext = useCallback(() => {
    setOffset((prev) => prev + AUDIT_PAGE_SIZE);
  }, []);

  const toggleExpanded = useCallback((id: number) => {
    setExpandedId((prev) => (prev === id ? null : id));
  }, []);

  return {
    logs,
    offset,
    phase,
    error,
    expandedId,
    hasPrev,
    hasNext,
    loadLogs,
    resolveActor,
    goPrev,
    goNext,
    toggleExpanded,
  };
}

/* ==========================================================================
   Domain Hook 5: useSettingsGeneral
   ========================================================================== */

export type GeneralAsyncPhase = 'idle' | 'loading' | 'saving' | 'checking';

export interface GeneralFormState {
  siteName: string;
  defaultTheme: string;
  updateChannel: string;
  manifestUrl: string;
}

export function useSettingsGeneral(isAdmin: boolean) {
  const { theme, setTheme, versionInfo, updateCheck, refreshUpdates } =
    useAppState();
  const [settings, setSettings] = useState<SystemSettingsView | null>(null);
  const [form, setForm] = useState<GeneralFormState>({
    siteName: '',
    defaultTheme: 'system',
    updateChannel: 'stable',
    manifestUrl: '',
  });
  const [jobs, setJobs] = useState<UpdateJobSummary[]>([]);
  const [liveCheck, setLiveCheck] = useState<UpdateCheckResponse | null>(null);
  const [phase, setPhase] = useState<GeneralAsyncPhase>('loading');
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setPhase('loading');
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const [settingsRes, jobsRes] = await Promise.all([
        fetchSettings(signal),
        listUpdateJobs(20, signal).catch(() => []),
      ]);
      if (signal?.aborted) return;
      setSettings(settingsRes);
      setForm({
        siteName: settingsRes.site_name,
        defaultTheme: settingsRes.default_theme || 'system',
        updateChannel: settingsRes.update_channel || 'stable',
        manifestUrl: settingsRes.update_manifest_url ?? '',
      });
      setJobs(jobsRes);
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      if (!signal?.aborted) {
        setPhase('idle');
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const updateFormField = useCallback(
    (field: keyof GeneralFormState, value: string) => {
      setForm((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleSaveSettings = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!isAdmin) return;
      setPhase('saving');
      setFeedback({ kind: 'none' });
      try {
        const updated = await updateSettings({
          site_name: form.siteName.trim() || null,
          default_theme: form.defaultTheme,
          update_channel: form.updateChannel,
          update_manifest_url: form.manifestUrl.trim() || null,
        });
        setSettings(updated);
        setForm({
          siteName: updated.site_name,
          defaultTheme: updated.default_theme,
          updateChannel: updated.update_channel,
          manifestUrl: updated.update_manifest_url ?? '',
        });
        setFeedback({ kind: 'notice', message: '系统设置已保存。' });
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase('idle');
      }
    },
    [form, isAdmin],
  );

  const handleCheckUpdates = useCallback(async () => {
    setPhase('checking');
    setFeedback({ kind: 'none' });
    try {
      const res = await checkUpdates();
      setLiveCheck(res);
      await refreshUpdates();
      const updatedJobs = await listUpdateJobs(20).catch(() => jobs);
      setJobs(updatedJobs);
      setFeedback({
        kind: 'notice',
        message: res.update_available
          ? `检测到新版本 ${res.latest_version ?? ''}，可点击「查看版本详情」获取升级命令。`
          : `当前版本 ${res.current_version} 已是最新。`,
      });
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setPhase('idle');
    }
  }, [jobs, refreshUpdates]);

  const effectiveCheck = liveCheck ?? updateCheck;
  const currentVersion =
    effectiveCheck?.current_version ?? versionInfo?.version ?? '0.1.0';

  return {
    theme,
    setTheme: setTheme as (next: ThemePreference) => void,
    settings,
    form,
    jobs,
    phase,
    feedback,
    effectiveCheck,
    currentVersion,
    updateFormField,
    handleSaveSettings,
    handleCheckUpdates,
  };
}

/* ==========================================================================
   Domain Hook 6: useSettingsPlugins
   ========================================================================== */

export function useSettingsPlugins(
  isAdmin: boolean,
  currentUserId: string | null,
) {
  const { spaces, activeSpaceId, setPluginEnabled } = useAppState();
  const [scope, setScope] = useState<PluginScope>('space');
  const [selectedSpaceId, setSelectedSpaceId] = useState<SpaceId | null>(
    activeSpaceId,
  );
  const [items, setItems] = useState<PluginSummary[]>([]);
  const [spaceRole, setSpaceRole] = useState<SpaceRole | null>(null);
  const [pluginAction, setPluginAction] = useState<PluginActionState>({
    status: 'loading',
  });

  const effectiveSpaceId = useMemo<SpaceId | null>(() => {
    if (selectedSpaceId && spaces.some((s) => s.id === selectedSpaceId)) {
      return selectedSpaceId;
    }
    return activeSpaceId ?? spaces[0]?.id ?? null;
  }, [activeSpaceId, selectedSpaceId, spaces]);

  const effectiveScope: PluginScope = isAdmin ? scope : 'space';

  const loadPlugins = useCallback(
    async (signal?: AbortSignal) => {
      setPluginAction({ status: 'loading' });
      try {
        const spaceParam =
          effectiveScope === 'space'
            ? (effectiveSpaceId ?? undefined)
            : undefined;
        const res = await apiClient.listPlugins(spaceParam, signal);
        if (signal?.aborted) return;
        setItems(res.plugins);
        setPluginAction({ status: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setPluginAction({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [effectiveScope, effectiveSpaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadPlugins(controller.signal);
    return () => controller.abort();
  }, [loadPlugins]);

  useEffect(() => {
    if (isAdmin || !effectiveSpaceId || !currentUserId) {
      setSpaceRole(null);
      return;
    }
    const controller = new AbortController();
    listSpaceMembers(effectiveSpaceId, controller.signal)
      .then((members) => {
        const self = members.find((m) => m.user_id === currentUserId);
        setSpaceRole(self?.role ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSpaceRole(null);
        }
      });
    return () => controller.abort();
  }, [currentUserId, effectiveSpaceId, isAdmin]);

  const corePlugins = useMemo(
    () =>
      items.filter(
        (item) => item.category === 'core' || item.id.startsWith('core.'),
      ),
    [items],
  );

  const canEdit =
    effectiveScope === 'org' ? isAdmin : isAdmin || spaceRole === 'admin';

  const handleToggle = useCallback(
    async (plugin: PluginSummary) => {
      if (!canEdit) return;
      if (effectiveScope === 'space' && !plugin.org_enabled) return;
      const nextEnabled =
        effectiveScope === 'org' ? !plugin.org_enabled : !plugin.enabled;
      setPluginAction({ status: 'updating', pluginId: plugin.id });
      try {
        await setPluginEnabled(
          plugin.id,
          nextEnabled,
          effectiveScope,
          effectiveScope === 'space' ? effectiveSpaceId : null,
        );
        const res = await apiClient.listPlugins(
          effectiveScope === 'space'
            ? (effectiveSpaceId ?? undefined)
            : undefined,
        );
        setItems(res.plugins);
        setPluginAction({
          status: 'notice',
          message: `已${nextEnabled ? '开启' : '关闭'}「${plugin.name}」。`,
        });
      } catch (err) {
        setPluginAction({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [canEdit, effectiveScope, effectiveSpaceId, setPluginEnabled],
  );

  const handleResetOverride = useCallback(
    async (plugin: PluginSummary) => {
      if (!canEdit || effectiveScope !== 'space') return;
      setPluginAction({ status: 'updating', pluginId: plugin.id });
      try {
        await setPluginEnabled(plugin.id, null, 'space', effectiveSpaceId);
        const res = await apiClient.listPlugins(effectiveSpaceId ?? undefined);
        setItems(res.plugins);
        setPluginAction({
          status: 'notice',
          message: `「${plugin.name}」已恢复继承组织默认状态。`,
        });
      } catch (err) {
        setPluginAction({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [canEdit, effectiveScope, effectiveSpaceId, setPluginEnabled],
  );

  return {
    spaces,
    effectiveScope,
    effectiveSpaceId,
    corePlugins,
    canEdit,
    pluginAction,
    setScope,
    setSelectedSpaceId,
    loadPlugins,
    handleToggle,
    handleResetOverride,
  };
}

/* ==========================================================================
   Domain Hook 7: useSettingsSecurity
   ========================================================================== */

const EMPTY_TOKEN_FORM: TokenFormState = {
  name: '',
  scopePreset: 'read',
  expiresDays: '30',
};

const EMPTY_SHARE_FORM: ShareFormState = {
  spaceId: '',
  resourceKind: 'kb_document',
  resourceId: '',
  title: '',
  passcode: '',
  expiresPreset: '168',
};

const EMPTY_SHARE_RESOURCES: ShareResourcesState = {
  phase: 'idle',
  docs: [],
  tables: [],
  error: null,
};

const EMPTY_OIDC_FORM: OidcFormState = {
  slug: '',
  displayName: '',
  issuerUrl: '',
  clientId: '',
  clientSecret: '',
  autoProvision: false,
};

export function useSettingsSecurity(isAdmin: boolean) {
  const { spaces, activeSpaceId } = useAppState();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [tokens, setTokens] = useState<ApiTokenSummary[]>([]);
  const [shares, setShares] = useState<ShareLinkSummary[]>([]);
  const [oidcProviders, setOidcProviders] = useState<OidcProviderSummary[]>([]);
  const [actionState, setActionState] = useState<SecurityActionState>({
    status: 'loading',
  });

  const [revealedToken, setRevealedToken] =
    useState<RevealedTokenBanner | null>(null);
  const [revealedShare, setRevealedShare] =
    useState<RevealedShareBanner | null>(null);
  const [dialogMode, setDialogMode] = useState<SecurityDialogMode>('none');
  const [confirmTarget, setConfirmTarget] =
    useState<SecurityConfirmTarget | null>(null);

  const [tokenForm, setTokenForm] = useState<TokenFormState>(EMPTY_TOKEN_FORM);
  const [shareForm, setShareForm] = useState<ShareFormState>(EMPTY_SHARE_FORM);
  const [shareResources, setShareResources] = useState<ShareResourcesState>(
    EMPTY_SHARE_RESOURCES,
  );
  const [oidcForm, setOidcForm] = useState<OidcFormState>(EMPTY_OIDC_FORM);

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      setActionState({ status: 'loading' });
      try {
        const [sessionList, tokenList, shareList, oidcList] = await Promise.all(
          [
            apiClient.listSessions(signal),
            apiClient.listApiTokens(signal),
            apiClient.listShareLinks(undefined, signal),
            isAdmin ? apiClient.listOidcProviders(signal) : Promise.resolve([]),
          ],
        );
        if (signal?.aborted) return;
        setSessions(sessionList);
        setTokens(tokenList);
        setShares(shareList);
        setOidcProviders(oidcList);
        setActionState({ status: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setActionState({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [isAdmin],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  useEffect(() => {
    if (dialogMode !== 'create_share' || !shareForm.spaceId) return;
    const controller = new AbortController();
    setShareResources((prev) => ({ ...prev, phase: 'loading', error: null }));

    const fetchResources = async () => {
      try {
        if (shareForm.resourceKind === 'kb_document') {
          const docs = await listKbDocuments(
            shareForm.spaceId,
            undefined,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          setShareResources((prev) => ({ ...prev, docs, phase: 'idle' }));
          setShareForm((prev) => ({
            ...prev,
            resourceId: docs.some((d) => d.id === prev.resourceId)
              ? prev.resourceId
              : (docs[0]?.id ?? ''),
          }));
        } else {
          const tables = await listTables(shareForm.spaceId, controller.signal);
          if (controller.signal.aborted) return;
          setShareResources((prev) => ({ ...prev, tables, phase: 'idle' }));
          setShareForm((prev) => ({
            ...prev,
            resourceId: tables.some((t) => t.id === prev.resourceId)
              ? prev.resourceId
              : (tables[0]?.id ?? ''),
          }));
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setShareResources((prev) => ({
          ...prev,
          phase: 'idle',
          error: humanizeApiError(err),
        }));
        setShareForm((prev) => ({ ...prev, resourceId: '' }));
      }
    };

    void fetchResources();
    return () => controller.abort();
  }, [dialogMode, shareForm.spaceId, shareForm.resourceKind]);

  const handleCopyRevealedToken = useCallback(async () => {
    if (!revealedToken) return;
    const ok = await copyTextToClipboard(revealedToken.token);
    if (ok) {
      setRevealedToken((prev) => (prev ? { ...prev, copied: true } : null));
      window.setTimeout(() => {
        setRevealedToken((prev) => (prev ? { ...prev, copied: false } : null));
      }, 1800);
    }
  }, [revealedToken]);

  const handleCopyRevealedShareUrl = useCallback(async () => {
    if (!revealedShare) return;
    const ok = await copyTextToClipboard(revealedShare.url);
    if (ok) {
      setRevealedShare((prev) => (prev ? { ...prev, copied: true } : null));
      window.setTimeout(() => {
        setRevealedShare((prev) => (prev ? { ...prev, copied: false } : null));
      }, 1800);
    }
  }, [revealedShare]);

  const openCreateTokenDialog = useCallback(() => {
    setTokenForm(EMPTY_TOKEN_FORM);
    setDialogMode('create_token');
  }, []);

  const openCreateShareDialog = useCallback(() => {
    const defaultSpaceId = activeSpaceId ?? spaces[0]?.id ?? '';
    setShareForm({
      ...EMPTY_SHARE_FORM,
      spaceId: defaultSpaceId,
    });
    setShareResources(EMPTY_SHARE_RESOURCES);
    setDialogMode('create_share');
  }, [activeSpaceId, spaces]);

  const openCreateOidcDialog = useCallback(() => {
    setOidcForm(EMPTY_OIDC_FORM);
    setDialogMode('create_oidc');
  }, []);

  const updateTokenField = useCallback(
    <K extends keyof TokenFormState>(field: K, value: TokenFormState[K]) => {
      setTokenForm((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const updateShareField = useCallback(
    <K extends keyof ShareFormState>(field: K, value: ShareFormState[K]) => {
      setShareForm((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const updateOidcField = useCallback(
    <K extends keyof OidcFormState>(field: K, value: OidcFormState[K]) => {
      setOidcForm((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleCreateToken = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const trimmedName = tokenForm.name.trim();
      if (!trimmedName) return;

      const parsedDays = Number.parseInt(tokenForm.expiresDays, 10);
      const clampedDays = Number.isFinite(parsedDays)
        ? Math.min(90, Math.max(1, parsedDays))
        : 30;
      const scopes: ApiTokenScope[] =
        tokenForm.scopePreset === 'read_write' ? ['read', 'write'] : ['read'];

      setActionState({ status: 'busy' });
      try {
        const res = await apiClient.createApiToken({
          name: trimmedName,
          scopes,
          expires_in_days: clampedDays,
        });
        setDialogMode('none');
        setRevealedToken({
          name: res.summary.name,
          token: res.token,
          mode: 'created',
          copied: false,
        });
        const updatedTokens = await apiClient.listApiTokens();
        setTokens(updatedTokens);
        setActionState({
          status: 'notice',
          message: `已创建 API 令牌「${res.summary.name}」，请立即复制保存明文。`,
        });
      } catch (err) {
        setActionState({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [tokenForm],
  );

  const handleCreateShare = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!shareForm.spaceId || !shareForm.resourceId) return;

      const trimmedPasscode = shareForm.passcode.trim();
      if (trimmedPasscode.length > 0 && trimmedPasscode.length < 4) {
        setShareResources((prev) => ({
          ...prev,
          error: '提取码留空表示无口令；若设置，长度至少为 4 位。',
        }));
        return;
      }

      const expiresInHours =
        shareForm.expiresPreset === 'never'
          ? null
          : Number.parseInt(shareForm.expiresPreset, 10);

      setShareResources((prev) => ({ ...prev, error: null }));
      setActionState({ status: 'busy' });
      try {
        const created = await apiClient.createShareLink({
          space_id: shareForm.spaceId,
          resource_kind: shareForm.resourceKind,
          resource_id: shareForm.resourceId,
          title: shareForm.title.trim() || null,
          passcode: trimmedPasscode || null,
          expires_in_hours: expiresInHours,
        });
        setDialogMode('none');
        setRevealedShare({
          title: created.summary.title,
          url: `${window.location.origin}${created.share_path}`,
          copied: false,
        });
        const updatedShares = await apiClient.listShareLinks();
        setShares(updatedShares);
        setActionState({
          status: 'notice',
          message: `已创建分享链接「${created.summary.title}」，请立即复制保存完整地址。`,
        });
      } catch (err) {
        const msg = humanizeApiError(err);
        setShareResources((prev) => ({ ...prev, error: msg }));
        setActionState({ status: 'error', message: msg });
      }
    },
    [shareForm],
  );

  const handleCreateOidc = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (
        !oidcForm.slug.trim() ||
        !oidcForm.displayName.trim() ||
        !oidcForm.issuerUrl.trim() ||
        !oidcForm.clientId.trim()
      ) {
        return;
      }

      setActionState({ status: 'busy' });
      try {
        const created = await apiClient.createOidcProvider({
          slug: oidcForm.slug.trim(),
          display_name: oidcForm.displayName.trim(),
          issuer_url: oidcForm.issuerUrl.trim(),
          client_id: oidcForm.clientId.trim(),
          client_secret: oidcForm.clientSecret.trim() || null,
          auto_provision: oidcForm.autoProvision,
          enabled: true,
        });
        setDialogMode('none');
        const updatedProviders = await apiClient.listOidcProviders();
        setOidcProviders(updatedProviders);
        setActionState({
          status: 'notice',
          message: `已添加企业 OIDC 登录源「${created.display_name}」。`,
        });
      } catch (err) {
        setActionState({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [oidcForm],
  );

  const handleConfirmAction = useCallback(async () => {
    if (!confirmTarget) return;
    setActionState({ status: 'busy' });
    try {
      switch (confirmTarget.kind) {
        case 'session': {
          await apiClient.revokeSession(confirmTarget.item.id);
          setConfirmTarget(null);
          const updated = await apiClient.listSessions();
          setSessions(updated);
          setActionState({ status: 'notice', message: '已吊销指定会话。' });
          break;
        }
        case 'token_rotate': {
          const res = await apiClient.rotateApiToken(confirmTarget.item.id);
          setConfirmTarget(null);
          setRevealedToken({
            name: res.summary.name,
            token: res.token,
            mode: 'rotated',
            copied: false,
          });
          const updated = await apiClient.listApiTokens();
          setTokens(updated);
          setActionState({
            status: 'notice',
            message: `已轮换令牌「${res.summary.name}」，旧令牌立即失效。`,
          });
          break;
        }
        case 'token_revoke': {
          await apiClient.revokeApiToken(confirmTarget.item.id);
          setConfirmTarget(null);
          const updated = await apiClient.listApiTokens();
          setTokens(updated);
          setActionState({
            status: 'notice',
            message: `已吊销令牌「${confirmTarget.item.name}」。`,
          });
          break;
        }
        case 'share_revoke': {
          await apiClient.revokeShareLink(confirmTarget.item.id);
          setConfirmTarget(null);
          const updated = await apiClient.listShareLinks();
          setShares(updated);
          setActionState({
            status: 'notice',
            message: `已吊销外部只读分享链「${confirmTarget.item.title}」。`,
          });
          break;
        }
        case 'oidc_delete': {
          await apiClient.deleteOidcProvider(confirmTarget.item.id);
          setConfirmTarget(null);
          const updated = await apiClient.listOidcProviders();
          setOidcProviders(updated);
          setActionState({
            status: 'notice',
            message: `已删除 OIDC 登录源「${confirmTarget.item.display_name}」。`,
          });
          break;
        }
      }
    } catch (err) {
      setConfirmTarget(null);
      setActionState({ status: 'error', message: humanizeApiError(err) });
    }
  }, [confirmTarget]);

  const confirmMeta = useMemo(() => {
    if (!confirmTarget) {
      return { title: '', description: '', confirmLabel: '确认' };
    }
    switch (confirmTarget.kind) {
      case 'session':
        return {
          title: '吊销活跃会话',
          description: confirmTarget.item.is_current
            ? '该会话为当前登录设备，吊销后当前浏览器将退出登录。'
            : '吊销后该设备需重新登录方可继续访问工作空间。',
          confirmLabel: '确认吊销',
        };
      case 'token_rotate':
        return {
          title: '轮换 API 令牌',
          description: `轮换令牌「${confirmTarget.item.name}」会立即生成新密钥并作废旧密钥。`,
          confirmLabel: '确认轮换',
        };
      case 'token_revoke':
        return {
          title: '吊销 API 令牌',
          description: `吊销令牌「${confirmTarget.item.name}」后，使用该令牌的所有脚本与集成将立即被拒绝。`,
          confirmLabel: '确认吊销',
        };
      case 'share_revoke':
        return {
          title: '吊销外部只读分享链',
          description: `吊销「${confirmTarget.item.title}」后，外部访客再次打开该链接将收到失效提示。`,
          confirmLabel: '确认吊销',
        };
      case 'oidc_delete':
        return {
          title: '删除 OIDC 登录源',
          description: `删除「${confirmTarget.item.display_name}」后，登录页将不再展示该企业单点登录入口。`,
          confirmLabel: '确认删除',
        };
    }
  }, [confirmTarget]);

  return {
    spaces,
    sessions,
    tokens,
    shares,
    oidcProviders,
    actionState,
    revealedToken,
    revealedShare,
    dialogMode,
    confirmTarget,
    confirmMeta,
    tokenForm,
    shareForm,
    shareResources,
    oidcForm,
    loadAll,
    setRevealedToken,
    setRevealedShare,
    setDialogMode,
    setConfirmTarget,
    handleCopyRevealedToken,
    handleCopyRevealedShareUrl,
    openCreateTokenDialog,
    openCreateShareDialog,
    openCreateOidcDialog,
    updateTokenField,
    updateShareField,
    updateOidcField,
    handleCreateToken,
    handleCreateShare,
    handleCreateOidc,
    handleConfirmAction,
  };
}
