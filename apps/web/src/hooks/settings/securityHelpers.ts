import type { Dispatch, SetStateAction } from 'react';
import { apiClient } from '../../api/client';
import type {
  ApiTokenSummary,
  OidcProviderSummary,
  SessionSummary,
  ShareLinkSummary,
} from '../../api/types';
import type {
  OidcFormState,
  RevealedTokenBanner,
  SecurityConfirmTarget,
  ShareFormState,
  ShareResourcesState,
  TokenFormState,
} from './types';

export const EMPTY_TOKEN_FORM: TokenFormState = {
  name: '',
  scopePreset: 'read',
  expiresDays: '30',
};

export const EMPTY_SHARE_FORM: ShareFormState = {
  spaceId: '',
  resourceKind: 'kb_document',
  resourceId: '',
  title: '',
  passcode: '',
  expiresPreset: '168',
};

export const EMPTY_SHARE_RESOURCES: ShareResourcesState = {
  phase: 'idle',
  docs: [],
  tables: [],
  error: null,
};

export const EMPTY_OIDC_FORM: OidcFormState = {
  slug: '',
  displayName: '',
  issuerUrl: '',
  clientId: '',
  clientSecret: '',
  autoProvision: false,
};

export function buildSecurityConfirmMeta(
  confirmTarget: SecurityConfirmTarget | null,
): { title: string; description: string; confirmLabel: string } {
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
}

export async function executeSecurityConfirmAction(
  target: SecurityConfirmTarget,
  setters: {
    setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
    setTokens: Dispatch<SetStateAction<ApiTokenSummary[]>>;
    setShares: Dispatch<SetStateAction<ShareLinkSummary[]>>;
    setOidcProviders: Dispatch<SetStateAction<OidcProviderSummary[]>>;
    setRevealedToken: Dispatch<SetStateAction<RevealedTokenBanner | null>>;
    setConfirmTarget: Dispatch<SetStateAction<SecurityConfirmTarget | null>>;
  },
): Promise<string> {
  switch (target.kind) {
    case 'session':
      await apiClient.revokeSession(target.item.id);
      setters.setConfirmTarget(null);
      setters.setSessions(await apiClient.listSessions());
      return '已吊销指定会话。';
    case 'token_rotate': {
      const res = await apiClient.rotateApiToken(target.item.id);
      setters.setConfirmTarget(null);
      setters.setRevealedToken({
        name: res.summary.name,
        token: res.token,
        mode: 'rotated',
        copied: false,
      });
      setters.setTokens(await apiClient.listApiTokens());
      return `已轮换令牌「${res.summary.name}」，旧令牌立即失效。`;
    }
    case 'token_revoke':
      await apiClient.revokeApiToken(target.item.id);
      setters.setConfirmTarget(null);
      setters.setTokens(await apiClient.listApiTokens());
      return `已吊销令牌「${target.item.name}」。`;
    case 'share_revoke':
      await apiClient.revokeShareLink(target.item.id);
      setters.setConfirmTarget(null);
      setters.setShares(await apiClient.listShareLinks());
      return `已吊销外部只读分享链「${target.item.title}」。`;
    case 'oidc_delete':
      await apiClient.deleteOidcProvider(target.item.id);
      setters.setConfirmTarget(null);
      setters.setOidcProviders(await apiClient.listOidcProviders());
      return `已删除 OIDC 登录源「${target.item.display_name}」。`;
  }
}
