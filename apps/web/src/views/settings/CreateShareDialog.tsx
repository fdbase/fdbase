import { X } from 'lucide-react';
import type { ShareResourceKind } from '../../api/types';
import type { useSettingsSecurity } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog, Select } from '../../primitives';

type SecurityHook = ReturnType<typeof useSettingsSecurity>;

export type CreateShareDialogProps = Pick<
  SecurityHook,
  | 'dialogMode'
  | 'setDialogMode'
  | 'spaces'
  | 'shareForm'
  | 'shareResources'
  | 'updateShareField'
  | 'handleCreateShare'
> & { isBusy: boolean; isLoadingShareResources: boolean };

export function CreateShareDialog({
  dialogMode,
  setDialogMode,
  spaces,
  shareForm,
  shareResources,
  updateShareField,
  handleCreateShare,
  isBusy,
  isLoadingShareResources,
}: CreateShareDialogProps) {
  return (
    <>
      <Dialog.Root
        open={dialogMode === 'create_share'}
        onOpenChange={(open) => {
          if (!open) setDialogMode('none');
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                新建外部只读分享链接
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleCreateShare(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="settings-dialog-body">
                {shareResources.error ? (
                  <div className="settings-notice is-error" role="alert">
                    {shareResources.error}
                  </div>
                ) : null}
                <div className="settings-form-grid">
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="share-space-select"
                    >
                      所属空间
                    </label>
                    <Select
                      id="share-space-select"
                      ariaLabel="所属空间"
                      value={shareForm.spaceId}
                      onChange={(val) => updateShareField('spaceId', val)}
                      required
                      options={spaces.map((space) => ({
                        value: space.id,
                        label: space.name,
                      }))}
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="share-kind-select"
                    >
                      资源类型
                    </label>
                    <Select
                      id="share-kind-select"
                      ariaLabel="资源类型"
                      value={shareForm.resourceKind}
                      onChange={(val) =>
                        updateShareField(
                          'resourceKind',
                          val as ShareResourceKind,
                        )
                      }
                      options={[
                        { value: 'kb_document', label: '知识库文档' },
                        { value: 'table', label: '数据表' },
                      ]}
                    />
                  </div>
                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="share-resource-select"
                    >
                      目标资源
                    </label>
                    <Select
                      id="share-resource-select"
                      ariaLabel="目标资源"
                      value={shareForm.resourceId}
                      disabled={isLoadingShareResources}
                      onChange={(val) => updateShareField('resourceId', val)}
                      required
                      options={
                        isLoadingShareResources
                          ? [{ value: '', label: '正在加载资源列表…' }]
                          : shareForm.resourceKind === 'kb_document'
                            ? shareResources.docs.length === 0
                              ? [{ value: '', label: '当前空间暂无知识库文档' }]
                              : shareResources.docs.map((doc) => ({
                                  value: doc.id,
                                  label: doc.title,
                                }))
                            : shareResources.tables.length === 0
                              ? [{ value: '', label: '当前空间暂无数据表' }]
                              : shareResources.tables.map((table) => ({
                                  value: table.id,
                                  label: table.name,
                                }))
                      }
                    />
                  </div>
                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="share-title-input"
                    >
                      分享标题（可选）
                    </label>
                    <input
                      id="share-title-input"
                      className="settings-input"
                      value={shareForm.title}
                      onChange={(e) =>
                        updateShareField('title', e.target.value)
                      }
                      placeholder="留空则默认使用原资源标题"
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="share-passcode-input"
                    >
                      提取码（可选，留空为无口令）
                    </label>
                    <input
                      id="share-passcode-input"
                      type="password"
                      className="settings-input"
                      value={shareForm.passcode}
                      onChange={(e) =>
                        updateShareField('passcode', e.target.value)
                      }
                      placeholder="填写时至少 4 位"
                      autoComplete="new-password"
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="share-expires-select"
                    >
                      有效期
                    </label>
                    <Select
                      id="share-expires-select"
                      ariaLabel="有效期"
                      value={shareForm.expiresPreset}
                      onChange={(val) =>
                        updateShareField(
                          'expiresPreset',
                          val as '24' | '168' | '720' | 'never',
                        )
                      }
                      options={[
                        { value: '24', label: '24 小时' },
                        { value: '168', label: '7 天（168 小时）' },
                        { value: '720', label: '30 天（720 小时）' },
                        { value: 'never', label: '永不过期' },
                      ]}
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
                  disabled={
                    isBusy ||
                    isLoadingShareResources ||
                    !shareForm.spaceId ||
                    !shareForm.resourceId
                  }
                >
                  {isBusy ? '创建中…' : '创建分享链接'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
