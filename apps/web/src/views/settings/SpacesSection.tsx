import { Pencil, Plus, RefreshCw, Trash2, Users, X } from 'lucide-react';
import { useSettingsSpaces } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog } from '../../primitives';
import { ConfirmDialog } from './ConfirmDialog';
import { SettingsPageHeader } from './SettingsPageHeader';
import { SpaceMembersDialog } from './SpaceMembersDialog';

export function SpacesSection({ isAdmin }: { isAdmin: boolean }) {
  const {
    spaces,
    orgMembers,
    phase,
    feedback,
    editor,
    deleteTarget,
    membersDialog,
    loadData,
    openCreateDialog,
    openEditDialog,
    setEditorOpen,
    updateEditorField,
    handleSaveSpace,
    setDeleteTarget,
    handleConfirmDelete,
    openMembersDialog,
    closeMembersDialog,
    setSelectedUserId,
    setSelectedSpaceRole,
    setRemoveMemberTarget,
    handleUpsertSpaceMember,
    handleChangeMemberRole,
    handleConfirmRemoveSpaceMember,
  } = useSettingsSpaces();

  const isLoading = phase.status === 'loading';
  const isSaving = phase.status === 'saving';
  const isDeleting = phase.status === 'deleting';
  const isMembersSaving = membersDialog.phase === 'saving';

  return (
    <>
      <div className="live-settings-header">
        <SettingsPageHeader
          title="空间"
          description="管理工作区空间、默认空间标识与成员访问权限。"
        />
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadData()}
            disabled={isLoading}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
          {isAdmin ? (
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={openCreateDialog}
            >
              <Plus size={13} strokeWidth={2} />
              新建空间
            </button>
          ) : null}
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号为只读权限，仅组织管理员可创建、编辑或删除空间。
        </div>
      ) : null}

      {feedback.kind === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {feedback.message}
        </div>
      ) : null}

      {feedback.kind === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {feedback.message}
        </div>
      ) : null}

      <div className="settings-card" data-settings-anchor="spaces-list">
        {isLoading && spaces.length === 0 ? (
          <div className="settings-empty-state">正在加载空间列表…</div>
        ) : spaces.length === 0 ? (
          <div className="settings-empty-state">暂无空间记录。</div>
        ) : (
          spaces.map((space) => (
            <div key={space.id} className="settings-row">
              <div className="settings-row-info">
                <div className="settings-badges">
                  <span className="settings-row-title">{space.name}</span>
                  <span className="settings-mono-badge">{space.slug}</span>
                  {space.is_default ? (
                    <span className="settings-pill">默认空间</span>
                  ) : null}
                </div>
                <span className="settings-row-sub">
                  {space.description || '未填写描述'}
                </span>
              </div>

              <div className="settings-row-actions">
                <button
                  type="button"
                  className="settings-action-btn"
                  onClick={() => void openMembersDialog(space)}
                >
                  <Users size={13} strokeWidth={1.75} />
                  成员
                </button>
                {isAdmin ? (
                  <>
                    <button
                      type="button"
                      className="settings-action-btn"
                      onClick={() => openEditDialog(space)}
                    >
                      <Pencil size={13} strokeWidth={1.75} />
                      编辑
                    </button>
                    {!space.is_default ? (
                      <button
                        type="button"
                        className="settings-action-btn is-danger"
                        onClick={() => setDeleteTarget(space)}
                      >
                        <Trash2 size={13} strokeWidth={1.75} />
                        删除
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Create / Edit Space Dialog */}
      <Dialog.Root
        open={editor.mode !== 'closed'}
        onOpenChange={setEditorOpen}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                {editor.editingSpace ? '编辑空间' : '新建空间'}
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleSaveSpace(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="settings-dialog-body">
                <div className="settings-field">
                  <label className="settings-label" htmlFor="space-name-input">
                    空间名称
                  </label>
                  <input
                    id="space-name-input"
                    className="settings-input"
                    value={editor.name}
                    onChange={(e) => updateEditorField('name', e.target.value)}
                    placeholder="例如：产品研发、客户支持"
                    required
                  />
                </div>
                {!editor.editingSpace ? (
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="space-slug-input">
                      空间标识（可选）
                    </label>
                    <input
                      id="space-slug-input"
                      className="settings-input"
                      value={editor.slug}
                      onChange={(e) => updateEditorField('slug', e.target.value)}
                      placeholder="留空自动生成，如 product-rd"
                    />
                  </div>
                ) : null}
                <div className="settings-field">
                  <label className="settings-label" htmlFor="space-desc-input">
                    描述
                  </label>
                  <textarea
                    id="space-desc-input"
                    className="settings-textarea"
                    value={editor.description}
                    onChange={(e) =>
                      updateEditorField('description', e.target.value)
                    }
                    placeholder="简要说明该空间的业务边界与用途"
                  />
                </div>
              </div>
              <div className="settings-dialog-footer">
                <Dialog.Close
                  className="settings-action-btn"
                  disabled={isSaving}
                >
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="settings-action-btn is-primary"
                  disabled={isSaving || !editor.name.trim()}
                >
                  {isSaving
                    ? '保存中…'
                    : editor.editingSpace
                      ? '保存更改'
                      : '创建空间'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <SpaceMembersDialog
        isAdmin={isAdmin}
        orgMembers={orgMembers}
        membersDialog={membersDialog}
        closeMembersDialog={closeMembersDialog}
        setSelectedUserId={setSelectedUserId}
        setSelectedSpaceRole={setSelectedSpaceRole}
        setRemoveMemberTarget={setRemoveMemberTarget}
        handleUpsertSpaceMember={handleUpsertSpaceMember}
        handleChangeMemberRole={handleChangeMemberRole}
      />

      {/* Delete Space Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="确认删除空间"
        description={
          deleteTarget
            ? `删除空间「${deleteTarget.name}」后，其关联的成员授权与配置将被清理且无法恢复。`
            : ''
        }
        confirmLabel="确认删除"
        busy={isDeleting}
        onConfirm={() => void handleConfirmDelete()}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      />

      {/* Remove Space Member Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(membersDialog.removeTarget)}
        title="移除空间成员"
        description={
          membersDialog.removeTarget
            ? `确定将「${membersDialog.removeTarget.display_name}」从当前空间移出吗？`
            : ''
        }
        confirmLabel="确认移除"
        busy={isMembersSaving}
        onConfirm={() => void handleConfirmRemoveSpaceMember()}
        onOpenChange={(open) => {
          if (!open) setRemoveMemberTarget(null);
        }}
      />
    </>
  );
}
