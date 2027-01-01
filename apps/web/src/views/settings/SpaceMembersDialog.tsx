import { UserPlus, X } from 'lucide-react';
import type { SpaceRole } from '../../api/types';
import type { useSettingsSpaces } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog, Select } from '../../primitives';

const SPACE_ROLE_LABELS: Record<SpaceRole, string> = {
  admin: '空间管理员',
  editor: '可编辑',
  viewer: '只读',
};

type SpacesHook = ReturnType<typeof useSettingsSpaces>;

export type SpaceMembersDialogProps = Pick<
  SpacesHook,
  | 'orgMembers'
  | 'membersDialog'
  | 'closeMembersDialog'
  | 'setSelectedUserId'
  | 'setSelectedSpaceRole'
  | 'setRemoveMemberTarget'
  | 'handleUpsertSpaceMember'
  | 'handleChangeMemberRole'
> & { isAdmin: boolean };

export function SpaceMembersDialog({
  isAdmin,
  orgMembers,
  membersDialog,
  closeMembersDialog,
  setSelectedUserId,
  setSelectedSpaceRole,
  setRemoveMemberTarget,
  handleUpsertSpaceMember,
  handleChangeMemberRole,
}: SpaceMembersDialogProps) {
  const isMembersLoading = membersDialog.phase === 'loading';
  const isMembersSaving = membersDialog.phase === 'saving';

  return (
    <>
      <Dialog.Root
        open={Boolean(membersDialog.space)}
        onOpenChange={(open) => {
          if (!open) closeMembersDialog();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                空间成员 · {membersDialog.space?.name}
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <div className="settings-dialog-body">
              {isAdmin ? (
                <form
                  className="settings-form-grid"
                  onSubmit={(e) => void handleUpsertSpaceMember(e)}
                  onKeyDown={guardFormImeEnter}
                >
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="space-member-user"
                    >
                      选择成员
                    </label>
                    <Select
                      id="space-member-user"
                      ariaLabel="选择成员"
                      value={membersDialog.selectedUserId}
                      onChange={(val) => setSelectedUserId(val)}
                      options={[
                        { value: '', label: '选择组织成员…' },
                        ...orgMembers.map((member) => ({
                          value: member.id,
                          label: `${member.display_name} (${member.email})`,
                        })),
                      ]}
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="space-member-role"
                    >
                      空间角色
                    </label>
                    <Select
                      id="space-member-role"
                      ariaLabel="空间角色"
                      value={membersDialog.selectedRole}
                      onChange={(val) =>
                        setSelectedSpaceRole(val as SpaceRole)
                      }
                      options={[
                        { value: 'admin', label: '空间管理员' },
                        { value: 'editor', label: '可编辑' },
                        { value: 'viewer', label: '只读' },
                      ]}
                    />
                  </div>
                  <div className="settings-field is-full">
                    <button
                      type="submit"
                      className="settings-action-btn is-primary"
                      disabled={isMembersSaving || !membersDialog.selectedUserId}
                    >
                      <UserPlus size={13} strokeWidth={1.75} />
                      {isMembersSaving ? '提交中…' : '添加或更新成员角色'}
                    </button>
                  </div>
                </form>
              ) : null}

              <div className="settings-card">
                {isMembersLoading ? (
                  <div className="settings-empty-state">正在读取成员列表…</div>
                ) : membersDialog.members.length === 0 ? (
                  <div className="settings-empty-state">该空间暂无成员授权。</div>
                ) : (
                  membersDialog.members.map((member) => (
                    <div key={member.user_id} className="settings-row">
                      <div className="settings-row-info">
                        <span className="settings-row-title">
                          {member.display_name}
                        </span>
                        <span className="settings-row-sub">{member.email}</span>
                      </div>
                      <div className="settings-row-actions">
                        {isAdmin ? (
                          <>
                            <Select
                              className="settings-select-compact"
                              ariaLabel={`${member.display_name} 的空间角色`}
                              value={member.role}
                              onChange={(val) =>
                                void handleChangeMemberRole(
                                  member,
                                  val as SpaceRole,
                                )
                              }
                              options={[
                                { value: 'admin', label: '空间管理员' },
                                { value: 'editor', label: '可编辑' },
                                { value: 'viewer', label: '只读' },
                              ]}
                            />
                            <button
                              type="button"
                              className="settings-action-btn is-danger"
                              onClick={() => setRemoveMemberTarget(member)}
                            >
                              移除
                            </button>
                          </>
                        ) : (
                          <span className="settings-pill">
                            {SPACE_ROLE_LABELS[member.role]}
                          </span>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div className="settings-dialog-footer">
              <Dialog.Close className="settings-action-btn">完成</Dialog.Close>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
