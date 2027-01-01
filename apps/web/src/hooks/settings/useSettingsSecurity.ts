import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { apiClient, humanizeApiError } from '../../api/client';
import { listKbDocuments, listTables } from '../../api/endpoints';
import type { ApiTokenScope, ApiTokenSummary, OidcProviderSummary, SessionSummary, ShareLinkSummary } from '../../api/types';
import { useAppWorkspace } from '../../state/app-store';
import {
  EMPTY_OIDC_FORM, EMPTY_SHARE_FORM, EMPTY_SHARE_RESOURCES, EMPTY_TOKEN_FORM,
  buildSecurityConfirmMeta, executeSecurityConfirmAction,
} from './securityHelpers';
import {
  copyTextToClipboard, type OidcFormState, type RevealedShareBanner, type RevealedTokenBanner,
  type SecurityActionState, type SecurityConfirmTarget, type SecurityDialogMode,
  type ShareFormState, type ShareResourcesState, type TokenFormState,
} from './types';

export function useSettingsSecurity(isAdmin: boolean) {
  const { spaces, activeSpaceId } = useAppWorkspace();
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
        const [sessionList, tokenList, shareList, oidcList] = await Promise.all([
          apiClient.listSessions(signal),
          apiClient.listApiTokens(signal),
          apiClient.listShareLinks(undefined, signal),
          isAdmin ? apiClient.listOidcProviders(signal) : Promise.resolve([]),
        ]);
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
    if (await copyTextToClipboard(revealedToken.token)) {
      setRevealedToken((prev) => (prev ? { ...prev, copied: true } : null));
      window.setTimeout(() => {
        setRevealedToken((prev) => (prev ? { ...prev, copied: false } : null));
      }, 1800);
    }
  }, [revealedToken]);

  const handleCopyRevealedShareUrl = useCallback(async () => {
    if (!revealedShare) return;
    if (await copyTextToClipboard(revealedShare.url)) {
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
    setShareForm({
      ...EMPTY_SHARE_FORM,
      spaceId: activeSpaceId ?? spaces[0]?.id ?? '',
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
        setTokens(await apiClient.listApiTokens());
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
        setShares(await apiClient.listShareLinks());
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
        setOidcProviders(await apiClient.listOidcProviders());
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
      const message = await executeSecurityConfirmAction(confirmTarget, {
        setSessions,
        setTokens,
        setShares,
        setOidcProviders,
        setRevealedToken,
        setConfirmTarget,
      });
      setActionState({ status: 'notice', message });
    } catch (err) {
      setConfirmTarget(null);
      setActionState({ status: 'error', message: humanizeApiError(err) });
    }
  }, [confirmTarget]);

  const confirmMeta = useMemo(
    () => buildSecurityConfirmMeta(confirmTarget),
    [confirmTarget],
  );

  return {
    spaces, sessions, tokens, shares, oidcProviders, actionState,
    revealedToken, revealedShare, dialogMode, confirmTarget, confirmMeta,
    tokenForm, shareForm, shareResources, oidcForm, loadAll,
    setRevealedToken, setRevealedShare, setDialogMode, setConfirmTarget,
    handleCopyRevealedToken, handleCopyRevealedShareUrl,
    openCreateTokenDialog, openCreateShareDialog, openCreateOidcDialog,
    updateTokenField, updateShareField, updateOidcField,
    handleCreateToken, handleCreateShare, handleCreateOidc, handleConfirmAction,
  };
}
