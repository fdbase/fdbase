import { KeyRound, Plus, RefreshCw, RotateCw, Trash2 } from 'lucide-react';
import type { ShareLinkSummary } from '../../api/types';
import { useSettingsSecurity } from '../../hooks/useSettings';
import { ConfirmDialog } from './ConfirmDialog';
import { CreateApiTokenDialog, CreateOidcDialog } from './SecurityFormDialogs';
import { CreateShareDialog } from './CreateShareDialog';
import { SecretRevealBanners } from './SecretRevealBanners';
import { SettingsPageHeader } from './SettingsPageHeader';
import { formatDateTime, formatNumber } from './settingsFormat';

const SHARE_KIND_LABELS: Record<ShareLinkSummary['resource_kind'], string> = {
  kb_document: '知识库文档',
  table: '数据表',
};

export function SecurityTokensSection({ isAdmin }: { isAdmin: boolean }) {
  const {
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
  } = useSettingsSecurity(isAdmin);

  const isRefreshing = actionState.status === 'loading';
  const isBusy = actionState.status === 'busy';
  const isLoadingShareResources = shareResources.phase === 'loading';

  return (
    <>
      <SettingsPageHeader
        title="安全与令牌"
        description="管理活跃登录会话、Scoped API 令牌、外部分享链与企业 OIDC SSO。"
        actions={
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadAll()}
            disabled={isRefreshing || isBusy}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        }
      />

      {actionState.status === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {actionState.message}
        </div>
      ) : null}

      {actionState.status === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {actionState.message}
        </div>
      ) : null}

      <SecretRevealBanners
        revealedToken={revealedToken}
        revealedShare={revealedShare}
        setRevealedToken={setRevealedToken}
        setRevealedShare={setRevealedShare}
        handleCopyRevealedToken={handleCopyRevealedToken}
        handleCopyRevealedShareUrl={handleCopyRevealedShareUrl}
      />

      {/* 1. Active Sessions */}
      <div className="settings-sub-header">
        <h3 className="settings-section-title">活跃会话</h3>
      </div>
      <div className="settings-card" data-settings-anchor="security-sessions">
        {isRefreshing && sessions.length === 0 ? (
          <div className="settings-empty-state">正在加载活跃会话…</div>
        ) : sessions.length === 0 ? (
          <div className="settings-empty-state">暂无活跃会话记录。</div>
        ) : (
          sessions.map((session) => (
            <div key={session.id} className="settings-row">
              <div className="settings-row-info">
                <div className="settings-badges">
                  <span className="settings-row-title">
                    {session.user_agent?.trim() || '未知设备或客户端'}
                  </span>
                  {session.is_current ? (
                    <span className="settings-pill is-ok">当前会话</span>
                  ) : null}
                </div>
                <span className="settings-row-sub tabular-nums">
                  IP：{session.ip_addr?.trim() || '未记录'} · 过期时间：
                  {formatDateTime(session.expires_at)}
                </span>
              </div>
              <div className="settings-row-actions">
                <button
                  type="button"
                  className="settings-action-btn is-danger"
                  disabled={isBusy}
                  onClick={() =>
                    setConfirmTarget({ kind: 'session', item: session })
                  }
                >
                  吊销会话
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* 2. Scoped API Tokens */}
      <div className="settings-sub-header">
        <h3 className="settings-section-title">Scoped API 令牌</h3>
        <button
          type="button"
          className="settings-action-btn is-primary"
          disabled={isBusy}
          onClick={openCreateTokenDialog}
        >
          <Plus size={13} strokeWidth={2} />
          新建令牌
        </button>
      </div>
      <div className="settings-card" data-settings-anchor="security-tokens">
        {isRefreshing && tokens.length === 0 ? (
          <div className="settings-empty-state">正在加载 API 令牌…</div>
        ) : tokens.length === 0 ? (
          <div className="settings-empty-state">
            暂无 API 令牌（有效期最长 90 天）。
          </div>
        ) : (
          tokens.map((token) => {
            const isRevoked = Boolean(token.revoked_at);
            return (
              <div key={token.id} className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-badges">
                    <span className="settings-row-title">{token.name}</span>
                    <span className="settings-mono-badge">
                      {token.token_prefix}…
                    </span>
                    {token.scopes.map((scope) => (
                      <span key={scope} className="settings-pill">
                        {scope}
                      </span>
                    ))}
                    {isRevoked ? (
                      <span className="settings-pill is-danger">已吊销</span>
                    ) : null}
                  </div>
                  <span className="settings-row-sub tabular-nums">
                    到期：{formatDateTime(token.expires_at)}
                    {token.last_used_at
                      ? ` · 最近使用：${formatDateTime(token.last_used_at)}`
                      : ' · 尚未使用'}
                  </span>
                </div>
                {!isRevoked ? (
                  <div className="settings-row-actions">
                    <button
                      type="button"
                      className="settings-action-btn"
                      disabled={isBusy}
                      onClick={() =>
                        setConfirmTarget({ kind: 'token_rotate', item: token })
                      }
                    >
                      <RotateCw size={13} strokeWidth={1.75} />
                      轮换
                    </button>
                    <button
                      type="button"
                      className="settings-action-btn is-danger"
                      disabled={isBusy}
                      onClick={() =>
                        setConfirmTarget({ kind: 'token_revoke', item: token })
                      }
                    >
                      吊销
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* 3. External Read-Only Share Links */}
      <div className="settings-sub-header">
        <h3 className="settings-section-title">外部只读分享链</h3>
        <button
          type="button"
          className="settings-action-btn"
          disabled={isBusy || spaces.length === 0}
          onClick={openCreateShareDialog}
        >
          <Plus size={13} strokeWidth={2} />
          新建分享链接
        </button>
      </div>
      <div className="settings-card" data-settings-anchor="security-shares">
        {isRefreshing && shares.length === 0 ? (
          <div className="settings-empty-state">正在加载外部只读分享链…</div>
        ) : shares.length === 0 ? (
          <div className="settings-empty-state">暂无外部只读分享链。</div>
        ) : (
          shares.map((share) => {
            const isRevoked = Boolean(share.revoked_at);
            return (
              <div key={share.id} className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-badges">
                    <span className="settings-row-title">{share.title}</span>
                    <span className="settings-pill">
                      {SHARE_KIND_LABELS[share.resource_kind]}
                    </span>
                    <span className="settings-mono-badge">
                      {share.token_prefix}…
                    </span>
                    {share.has_passcode ? (
                      <span className="settings-pill is-warn">提取码保护</span>
                    ) : null}
                    {isRevoked ? (
                      <span className="settings-pill is-danger">已吊销</span>
                    ) : null}
                  </div>
                  <span className="settings-row-sub tabular-nums">
                    访问 {formatNumber(share.access_count)} 次 · 到期：
                    {share.expires_at
                      ? formatDateTime(share.expires_at)
                      : '永不过期'}
                  </span>
                </div>
                {!isRevoked ? (
                  <div className="settings-row-actions">
                    <button
                      type="button"
                      className="settings-action-btn is-danger"
                      disabled={isBusy}
                      onClick={() =>
                        setConfirmTarget({ kind: 'share_revoke', item: share })
                      }
                    >
                      吊销链接
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* 4. Enterprise OIDC SSO (Org Admin / Owner only) */}
      {isAdmin ? (
        <>
          <div className="settings-sub-header">
            <h3 className="settings-section-title">企业 OIDC SSO</h3>
            <button
              type="button"
              className="settings-action-btn"
              disabled={isBusy}
              onClick={openCreateOidcDialog}
            >
              <KeyRound size={13} strokeWidth={1.75} />
              添加 OIDC
            </button>
          </div>
          <div className="settings-card" data-settings-anchor="security-oidc">
            {isRefreshing && oidcProviders.length === 0 ? (
              <div className="settings-empty-state">正在加载 OIDC 配置…</div>
            ) : oidcProviders.length === 0 ? (
              <div className="settings-empty-state">
                暂无 OIDC 配置。
              </div>
            ) : (
              oidcProviders.map((provider) => (
                <div key={provider.id} className="settings-row">
                  <div className="settings-row-info">
                    <div className="settings-badges">
                      <span className="settings-row-title">
                        {provider.display_name}
                      </span>
                      <span className="settings-mono-badge">
                        {provider.slug}
                      </span>
                      {provider.auto_provision ? (
                        <span className="settings-pill">自动开通</span>
                      ) : null}
                      <span
                        className={`settings-pill${
                          provider.has_client_secret ? ' is-ok' : ''
                        }`}
                      >
                        {provider.has_client_secret
                          ? '已配置密钥'
                          : 'PKCE 公开客户端'}
                      </span>
                    </div>
                    <span className="settings-row-sub">
                      Issuer：<code>{provider.issuer_url}</code> · Client ID：
                      <code>{provider.client_id}</code>
                    </span>
                  </div>
                  <div className="settings-row-actions">
                    <button
                      type="button"
                      className="settings-action-btn is-danger"
                      disabled={isBusy}
                      onClick={() =>
                        setConfirmTarget({
                          kind: 'oidc_delete',
                          item: provider,
                        })
                      }
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                      删除
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      ) : null}

      <CreateApiTokenDialog
        dialogMode={dialogMode}
        setDialogMode={setDialogMode}
        tokenForm={tokenForm}
        updateTokenField={updateTokenField}
        handleCreateToken={handleCreateToken}
        isBusy={isBusy}
      />

      <CreateShareDialog
        dialogMode={dialogMode}
        setDialogMode={setDialogMode}
        spaces={spaces}
        shareForm={shareForm}
        shareResources={shareResources}
        updateShareField={updateShareField}
        handleCreateShare={handleCreateShare}
        isBusy={isBusy}
        isLoadingShareResources={isLoadingShareResources}
      />

      <CreateOidcDialog
        dialogMode={dialogMode}
        setDialogMode={setDialogMode}
        oidcForm={oidcForm}
        updateOidcField={updateOidcField}
        handleCreateOidc={handleCreateOidc}
        isBusy={isBusy}
      />

      {/* Unified Revoke / Rotate / Delete Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(confirmTarget)}
        title={confirmMeta.title}
        description={confirmMeta.description}
        confirmLabel={confirmMeta.confirmLabel}
        busy={isBusy}
        onConfirm={() => void handleConfirmAction()}
        onOpenChange={(open) => {
          if (!open) setConfirmTarget(null);
        }}
      />
    </>
  );
}
