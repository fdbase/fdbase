import { useCallback, useMemo, useState } from 'react';
import { useAppActions, useAppSession } from '../state/app-store';
import type { LiveSettingsSection } from './settings/types';

export {
  AUDIT_PAGE_SIZE,
  type FetchedModelsState,
  type InviteMemberDialogState,
  type LiveSettingsSection,
  type ModelRoleFormState,
  type OidcFormState,
  type PluginActionState,
  type ProviderEditorState,
  type ProvidersAsyncPhase,
  type RevealedShareBanner,
  type RevealedTokenBanner,
  type SecurityActionState,
  type SecurityConfirmTarget,
  type SecurityDialogMode,
  type SettingsAsyncState,
  type SettingsFeedback,
  type ShareFormState,
  type ShareResourcesState,
  type SpaceEditorState,
  type SpaceMembersDialogState,
  type TokenFormState,
} from './settings/types';
export { useSettingsSpaces } from './settings/useSettingsSpaces';
export { useSettingsMembers } from './settings/useSettingsMembers';
export { useSettingsProviders } from './settings/useSettingsProviders';
export { useSettingsPlugins } from './settings/useSettingsPlugins';
export { useSettingsAudit } from './settings/useSettingsAudit';
export {
  useSettingsGeneral,
  type GeneralAsyncPhase,
  type GeneralFormState,
} from './settings/useSettingsGeneral';
export { useSettingsSecurity } from './settings/useSettingsSecurity';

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
  const { user, updateCheck } = useAppSession();
  const { refreshUpdates } = useAppActions();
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
