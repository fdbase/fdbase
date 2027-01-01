import { useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import type { ProviderKind } from '../../api/types';
import { analyzeApiKeyInput, analyzePastedBaseUrl, resolveProviderEndpointPreview, type PastedBaseUrlAssist } from './providerUrlAssist';
import type { useSettingsProviders } from '../../hooks/useSettings';

export type ProvidersHook = ReturnType<typeof useSettingsProviders>;

export function useProviderEditorAssist(ps: ProvidersHook) {
  const { fetchedModelsMap, editor, openCreateDialog, openEditDialog, setEditorOpen, updateEditorField } = ps;

  const [urlPasteAssist, setUrlPasteAssist] =
    useState<PastedBaseUrlAssist | null>(null);
  const [keyKindHint, setKeyKindHint] = useState<ProviderKind | null>(null);


  const endpointPreview = resolveProviderEndpointPreview(
    editor.kind,
    editor.baseUrl,
    editor.defaultModel,
  );

  const editingProviderFetched = editor.editingProvider
    ? fetchedModelsMap[editor.editingProvider.id]
    : undefined;

  const editorSelectedModelSet = new Set(
    editor.modelsText
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
  );

  const handleOpenCreate = () => {
    setUrlPasteAssist(null);
    setKeyKindHint(null);
    openCreateDialog();
  };

  const handleOpenEdit = (provider: ProvidersHook['providers'][number]) => {
    setUrlPasteAssist(null);
    setKeyKindHint(null);
    openEditDialog(provider);
  };

  const handleDialogOpenChange = (open: boolean) => {
    if (!open) {
      setUrlPasteAssist(null);
      setKeyKindHint(null);
    }
    setEditorOpen(open);
  };

  const handleBaseUrlPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzePastedBaseUrl(pasted, editor.kind);
    if (!assist.strippedSuffix && !assist.suggestedKind) return;
    event.preventDefault();
    updateEditorField('baseUrl', assist.normalizedUrl);
    if (assist.extractedModel && !editor.defaultModel.trim()) {
      updateEditorField('defaultModel', assist.extractedModel);
    }
    setUrlPasteAssist(assist);
  };

  const handleApiKeyPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzeApiKeyInput(pasted, editor.kind);
    if (assist.wasCleaned) {
      event.preventDefault();
      updateEditorField('apiKey', assist.cleanedKey);
    }
    setKeyKindHint(assist.suggestedKind);
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      (event.key === 'Enter' || event.key === 'Escape') &&
      (event.nativeEvent.isComposing || event.keyCode === 229)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const toggleEditorFetchedModel = (modelId: string) => {
    const current = editor.modelsText
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    const exists = current.includes(modelId);
    const next = exists
      ? current.filter((m) => m !== modelId)
      : [...current, modelId];
    updateEditorField('modelsText', next.join(', '));
    if (!exists && !editor.defaultModel.trim()) {
      updateEditorField('defaultModel', modelId);
    }
  };


  return {
    urlPasteAssist,
    keyKindHint,
    setUrlPasteAssist,
    setKeyKindHint,
    endpointPreview,
    editingProviderFetched,
    editorSelectedModelSet,
    handleOpenCreate,
    handleOpenEdit,
    handleDialogOpenChange,
    handleBaseUrlPaste,
    handleApiKeyPaste,
    handleDialogKeyDown,
    toggleEditorFetchedModel,
  };
}

export type ProviderEditorAssist = ReturnType<typeof useProviderEditorAssist>;
