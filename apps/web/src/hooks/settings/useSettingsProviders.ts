import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { humanizeApiError } from '../../api/client';
import {
  createProvider,
  deleteProvider,
  fetchSettings,
  fetchUsage,
  listProviders,
  updateProvider,
  updateSettings,
} from '../../api/endpoints';
import type {
  ProviderKind,
  ProviderSummary,
  UsageSummary,
} from '../../api/types';
import type {
  ModelRoleFormState,
  ProviderEditorState,
  ProvidersAsyncPhase,
  SettingsFeedback,
} from './types';
import {
  EMPTY_MODEL_ROLES,
  EMPTY_PROVIDER_EDITOR,
  decodeRoleSelection,
  extractRoleFormState,
  useSettingsProviderModels,
} from './useSettingsProviderModels';

export function useSettingsProviders() {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [phase, setPhase] = useState<ProvidersAsyncPhase>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [roleForm, setRoleForm] =
    useState<ModelRoleFormState>(EMPTY_MODEL_ROLES);
  const [editor, setEditor] =
    useState<ProviderEditorState>(EMPTY_PROVIDER_EDITOR);
  const [deleteTarget, setDeleteTarget] = useState<ProviderSummary | null>(
    null,
  );

  const {
    testResults,
    fetchedModelsMap,
    handleTestProvider,
    handleFetchProviderModels,
    toggleFetchedModelSelection,
    dismissFetchedModels,
    handleApplyFetchedModels,
  } = useSettingsProviderModels({ setProviders, setPhase, setFeedback });

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setPhase({ status: 'loading' });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const [providerList, usageSummary, settingsRes] = await Promise.all([
        listProviders(signal),
        fetchUsage(30, signal).catch(() => null),
        fetchSettings(signal).catch(() => null),
      ]);
      if (signal?.aborted) return;
      setProviders(providerList);
      setUsage(usageSummary);
      setRoleForm(extractRoleFormState(settingsRes?.model_roles, providerList));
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
      editingProvider: null,
      name: '',
      kind: 'openai_compatible',
      baseUrl: '',
      defaultModel: '',
      modelsText: '',
      apiKey: '',
      isDefault: providers.length === 0,
      enabled: true,
    });
  }, [providers.length]);

  const openEditDialog = useCallback((provider: ProviderSummary) => {
    setEditor({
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

  const applyPresetToEditor = useCallback(
    (preset: {
      name: string;
      kind: ProviderKind;
      baseUrl: string;
      defaultModel: string;
    }) => {
      setEditor((prev) => ({
        ...prev,
        name: preset.name,
        kind: preset.kind,
        baseUrl: preset.baseUrl,
        defaultModel: preset.defaultModel,
        modelsText: preset.defaultModel,
      }));
    },
    [],
  );

  const showDevMockHint = import.meta.env.DEV;

  const fillMockLocal = useCallback(() => {
    if (!import.meta.env.DEV) return;
    setEditor((prev) => ({
      ...prev,
      name: prev.name.trim() || '本地模拟网关',
      kind: 'openai_compatible',
      baseUrl: 'mock://local',
      defaultModel: 'mock-echo-v1',
      modelsText: 'mock-echo-v1',
      apiKey: '',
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

      const parsedModels = editor.modelsText
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);
      const models =
        parsedModels.length > 0 ? parsedModels : [editor.defaultModel.trim()];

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
            api_key: editor.apiKey.trim() ? editor.apiKey.trim() : null,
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
            api_key: editor.apiKey.trim() ? editor.apiKey.trim() : null,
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

  const handleToggleProviderEnabled = useCallback(
    async (provider: ProviderSummary) => {
      const nextEnabled = !provider.enabled;
      setPhase({ status: 'toggling', providerId: provider.id });
      setFeedback({ kind: 'none' });
      try {
        const updated = await updateProvider(provider.id, {
          enabled: nextEnabled,
        });
        setProviders((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        setFeedback({
          kind: 'notice',
          message: nextEnabled
            ? `已启用供应商「${provider.name}」。`
            : `已停用供应商「${provider.name}」，已保存的密钥与模型配置将保持不变。`,
        });
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [],
  );

  const updateRoleFormField = useCallback(
    (field: keyof ModelRoleFormState, value: string) => {
      setRoleForm((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleSaveRoleRouting = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setPhase({ status: 'saving_roles' });
      setFeedback({ kind: 'none' });
      try {
        const updated = await updateSettings({
          model_roles: {
            default: decodeRoleSelection(roleForm.default),
            title: decodeRoleSelection(roleForm.title),
            compact: decodeRoleSelection(roleForm.compact),
            subagent: decodeRoleSelection(roleForm.subagent),
          },
        });
        if (updated.model_roles) {
          setRoleForm(extractRoleFormState(updated.model_roles, providers));
        }
        setFeedback({ kind: 'notice', message: '已保存按角色模型分派配置。' });
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [providers, roleForm],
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
    fetchedModelsMap,
    roleForm,
    editor,
    deleteTarget,
    loadData,
    openCreateDialog,
    openEditDialog,
    showDevMockHint,
    setEditorOpen,
    updateEditorField,
    applyPresetToEditor,
    fillMockLocal,
    handleSaveProvider,
    handleToggleProviderEnabled,
    handleTestProvider,
    handleFetchProviderModels,
    toggleFetchedModelSelection,
    dismissFetchedModels,
    handleApplyFetchedModels,
    updateRoleFormField,
    handleSaveRoleRouting,
    setDeleteTarget,
    handleConfirmDelete,
  };
}
