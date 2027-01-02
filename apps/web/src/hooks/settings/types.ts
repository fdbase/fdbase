import type {
  ApiTokenSummary,
  DocumentSummary,
  OidcProviderSummary,
  ProviderKind,
  ProviderSummary,
  Role,
  SessionSummary,
  ShareLinkSummary,
  ShareResourceKind,
  SpaceId,
  SpaceMemberSummary,
  SpaceRole,
  SpaceSummary,
  TableSummary,
} from '../../api/types';

export type LiveSettingsSection =
  | 'general' | 'appearance' | 'typography' | 'providers' | 'spaces' | 'plugins'
  | 'members' | 'security' | 'connect' | 'backup' | 'approvals' | 'audit';

const VALID_SETTINGS_SECTIONS = new Set<LiveSettingsSection>([
  'general', 'appearance', 'typography', 'providers', 'spaces', 'plugins',
  'members', 'security', 'connect', 'backup', 'approvals', 'audit',
]);

export const LEGACY_SETTINGS_SECTION_ALIASES: Readonly<Record<string, LiveSettingsSection>> = {
  models: 'providers', ai: 'providers', fallback: 'providers', gateway: 'providers', usage: 'providers',
  theme: 'appearance', display: 'appearance', font: 'typography', fonts: 'typography',
  updates: 'general', system: 'general', network: 'connect', remote: 'connect', relay: 'connect', pairing: 'connect',
  backups: 'backup', sync: 'backup', restore: 'backup', tokens: 'security', sso: 'security',
  oidc: 'security', sessions: 'security', shares: 'security', 'core-plugins': 'plugins',
  extensions: 'plugins', users: 'members', team: 'members', 'audit-logs': 'audit', logs: 'audit',
};

export function normalizeSettingsSection(raw?: string | null): LiveSettingsSection {
  if (!raw) return 'general';
  const key = raw.trim().toLowerCase();
  if (VALID_SETTINGS_SECTIONS.has(key as LiveSettingsSection)) return key as LiveSettingsSection;
  return LEGACY_SETTINGS_SECTION_ALIASES[key] ?? 'general';
}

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
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  modelsText: string;
  apiKey: string;
  isDefault: boolean;
  enabled: boolean;
}

export type ProvidersAsyncPhase =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'saving' }
  | { status: 'deleting' }
  | { status: 'testing'; providerId: string }
  | { status: 'fetching_models'; providerId: string }
  | { status: 'toggling'; providerId: string }
  | { status: 'saving_roles' };

export interface FetchedModelsState {
  models: string[];
  selected: string[];
  resolvedUrl: string | null;
  latencyMs: number | null;
}

export interface ModelRoleFormState {
  default: string;
  title: string;
  compact: string;
  subagent: string;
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

export const ROLE_LABELS: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
};

export async function copyTextToClipboard(text: string): Promise<boolean> {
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
