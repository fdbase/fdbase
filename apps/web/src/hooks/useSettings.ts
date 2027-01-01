import { useCallback, useMemo, useState } from 'react';
import { useAppActions, useAppSession } from '../state/app-store';
import {
  normalizeSettingsSection,
  type LiveSettingsSection,
} from './settings/types';

export {
  AUDIT_PAGE_SIZE,
  LEGACY_SETTINGS_SECTION_ALIASES,
  normalizeSettingsSection,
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
  section?: LiveSettingsSection | (string & {});
  initialSection?: LiveSettingsSection | (string & {});
  onSectionChange?: (section: LiveSettingsSection) => void;
  onOpenWhatsNew?: () => void;
}

export function useSettings({
  section,
  initialSection = 'general',
  onSectionChange,
  onOpenWhatsNew,
}: UseSettingsOptions = {}) {
  const { user, org, updateCheck } = useAppSession();
  const { refreshUpdates } = useAppActions();
  const [internalSection, setInternalSection] = useState<LiveSettingsSection>(
    () => normalizeSettingsSection(initialSection),
  );
  const [whatsNewState, setWhatsNewState] = useState<'closed' | 'open'>(
    'closed',
  );

  const activeSection =
    section !== undefined ? normalizeSettingsSection(section) : internalSection;
  const isAdmin = useMemo(
    () => user?.role === 'owner' || user?.role === 'admin',
    [user?.role],
  );
  const currentUserId = user?.id ?? null;

  const handleSelectSection = useCallback(
    (next: LiveSettingsSection) => {
      const normalized = normalizeSettingsSection(next);
      setInternalSection(normalized);
      onSectionChange?.(normalized);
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
    user,
    org,
    updateCheck,
    refreshUpdates,
    localSheetOpen: whatsNewState === 'open',
    handleSelectSection,
    handleOpenWhatsNew,
    handleWhatsNewOpenChange,
  };
}
