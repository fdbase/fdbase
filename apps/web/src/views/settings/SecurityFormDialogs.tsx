import { X } from 'lucide-react';
import type { useSettingsSecurity } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { BaseSwitch, Dialog, Select } from '../../primitives';

type SecurityHook = ReturnType<typeof useSettingsSecurity>;

export type CreateApiTokenDialogProps = Pick<
  SecurityHook,
  'dialogMode' | 'setDialogMode' | 'tokenForm' | 'updateTokenField' | 'handleCreateToken'
> & { isBusy: boolean };

export function CreateApiTokenDialog({
  dialogMode,
  setDialogMode,
  tokenForm,
  updateTokenField,
  handleCreateToken,
  isBusy,
}: CreateApiTokenDialogProps) {
  return (
    <>
      <Dialog.Root
        open={dialogMode === 'create_token'}
        onOpenChange={(open) => {
          if (!open) setDialogMode('none');
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                新建 Scoped API 令牌
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleCreateToken(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="settings-dialog-body">
                <div className="settings-field">
                  <label className="settings-label" htmlFor="api-token-name">
                    令牌名称
                  </label>
                  <input
                    id="api-token-name"
                    className="settings-input"
                    value={tokenForm.name}
                    onChange={(e) => updateTokenField('name', e.target.value)}
                    placeholder="例如：CI 自动同步脚本"
                    required
                  />
                </div>
                <div className="settings-form-grid">
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="api-token-scope">
                      权限作用域
                    </label>
                    <Select
                      id="api-token-scope"
                      ariaLabel="权限作用域"
                      value={tokenForm.scopePreset}
                      onChange={(val) =>
                        updateTokenField(
                          'scopePreset',
                          val as 'read' | 'read_write',
                        )
                      }
                      options={[
                        { value: 'read', label: 'read（仅只读）' },
                        {
                          value: 'read_write',
                          label: 'read + write（读写权限）',
                        },
                      ]}
                    />
                  </div>
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="api-token-days">
                      有效期（天，1–90）
                    </label>
                    <input
                      id="api-token-days"
                      type="number"
                      min={1}
                      max={90}
                      className="settings-input tabular-nums"
                      value={tokenForm.expiresDays}
                      onChange={(e) =>
                        updateTokenField('expiresDays', e.target.value)
                      }
                      required
                    />
                  </div>
                </div>
              </div>
              <div className="settings-dialog-footer">
                <Dialog.Close className="settings-action-btn" disabled={isBusy}>
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="settings-action-btn is-primary"
                  disabled={isBusy || !tokenForm.name.trim()}
                >
                  {isBusy ? '创建中…' : '创建令牌'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

export type CreateOidcDialogProps = Pick<
  SecurityHook,
  'dialogMode' | 'setDialogMode' | 'oidcForm' | 'updateOidcField' | 'handleCreateOidc'
> & { isBusy: boolean };

export function CreateOidcDialog({
  dialogMode,
  setDialogMode,
  oidcForm,
  updateOidcField,
  handleCreateOidc,
  isBusy,
}: CreateOidcDialogProps) {
  return (
    <>
      <Dialog.Root
        open={dialogMode === 'create_oidc'}
        onOpenChange={(open) => {
          if (!open) setDialogMode('none');
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                添加企业 OIDC 登录源
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleCreateOidc(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="settings-dialog-body">
                <div className="settings-form-grid">
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="oidc-slug-input">
                      Slug 标识
                    </label>
                    <input
                      id="oidc-slug-input"
                      className="settings-input"
                      value={oidcForm.slug}
                      onChange={(e) => updateOidcField('slug', e.target.value)}
                      placeholder="例如：okta / google"
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="oidc-name-input">
                      显示名称
                    </label>
                    <input
                      id="oidc-name-input"
                      className="settings-input"
                      value={oidcForm.displayName}
                      onChange={(e) =>
                        updateOidcField('displayName', e.target.value)
                      }
                      placeholder="例如：Okta 企业账号"
                      required
                    />
                  </div>
                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="oidc-issuer-input"
                    >
                      Issuer URL
                    </label>
                    <input
                      id="oidc-issuer-input"
                      type="url"
                      className="settings-input"
                      value={oidcForm.issuerUrl}
                      onChange={(e) =>
                        updateOidcField('issuerUrl', e.target.value)
                      }
                      placeholder="https://accounts.example.com"
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="oidc-client-id">
                      Client ID
                    </label>
                    <input
                      id="oidc-client-id"
                      className="settings-input"
                      value={oidcForm.clientId}
                      onChange={(e) =>
                        updateOidcField('clientId', e.target.value)
                      }
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="oidc-client-secret"
                    >
                      Client Secret（可选）
                    </label>
                    <input
                      id="oidc-client-secret"
                      type="password"
                      className="settings-input"
                      value={oidcForm.clientSecret}
                      onChange={(e) =>
                        updateOidcField('clientSecret', e.target.value)
                      }
                      autoComplete="new-password"
                    />
                  </div>
                </div>
                <div className="settings-inline-switch">
                  <span className="settings-row-sub">
                    首次 OIDC 登录时自动为新邮箱开通成员账号
                  </span>
                  <BaseSwitch
                    checked={oidcForm.autoProvision}
                    onCheckedChange={(checked) =>
                      updateOidcField('autoProvision', checked)
                    }
                    ariaLabel="自动开通新成员账号"
                  />
                </div>
              </div>
              <div className="settings-dialog-footer">
                <Dialog.Close className="settings-action-btn" disabled={isBusy}>
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="settings-action-btn is-primary"
                  disabled={
                    isBusy ||
                    !oidcForm.slug.trim() ||
                    !oidcForm.displayName.trim() ||
                    !oidcForm.issuerUrl.trim() ||
                    !oidcForm.clientId.trim()
                  }
                >
                  {isBusy ? '保存中…' : '保存配置'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
