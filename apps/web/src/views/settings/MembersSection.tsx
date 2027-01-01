import { RefreshCw, UserPlus, X } from 'lucide-react';
import type { Role } from '../../api/types';
import { useSettingsMembers } from '../../hooks/useSettings';
import { ROLE_LABELS } from '../../hooks/settings/types';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog, Select } from '../../primitives';
import { SettingsPageHeader } from './SettingsPageHeader';
import { formatDateTime } from './settingsFormat';

export function MembersSection({
  isAdmin,
  currentUserId,
}: {
  isAdmin: boolean;
  currentUserId: string | null;
}) {
  const {
    members,
    phase,
    feedback,
    inviteDialog,
    loadMembers,
    setInviteOpen,
    updateInviteField,
    setInviteRole,
    handleCreateMember,
    handleRoleChange,
    handleToggleStatus,
  } = useSettingsMembers();

  const isLoading = phase.status === 'loading';
  const isCreating = phase.status === 'saving';

  return (
    <>
      <div className="live-settings-header">
        <SettingsPageHeader
          title="成员"
          description="管理组织成员与角色权限，停用账号将即时吊销会话。"
        />
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadMembers()}
            disabled={isLoading}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
          {isAdmin ? (
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={() => setInviteOpen(true)}
            >
              <UserPlus size={13} strokeWidth={1.75} />
              新增成员
            </button>
          ) : null}
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号非管理员（RBAC 只读模式），仅可查看成员名单，无法邀请或变更角色。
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

      <div className="settings-card" data-settings-anchor="members-list">
        {isLoading && members.length === 0 ? (
          <div className="settings-empty-state">正在加载成员列表…</div>
        ) : members.length === 0 ? (
          <div className="settings-empty-state">暂无成员记录。</div>
        ) : (
          members.map((member) => {
            const isSelf = member.id === currentUserId;
            const isBusy =
              phase.status === 'busy' && phase.targetId === member.id;
            return (
              <div key={member.id} className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-badges">
                    <span className="settings-row-title">
                      {member.display_name}
                    </span>
                    {isSelf ? (
                      <span className="settings-pill">当前账号</span>
                    ) : null}
                    <span
                      className={`settings-pill${
                        member.status === 'active' ? ' is-ok' : ' is-danger'
                      }`}
                    >
                      {member.status === 'active' ? '正常' : '已停用'}
                    </span>
                  </div>
                  <span className="settings-row-sub">
                    {member.email} · 创建于{' '}
                    <span className="tabular-nums">
                      {formatDateTime(member.created_at)}
                    </span>
                  </span>
                </div>

                <div className="settings-row-actions">
                  {isAdmin ? (
                    <>
                      <Select
                        className="settings-select-compact"
                        ariaLabel={`${member.display_name} 的组织角色`}
                        value={member.role}
                        disabled={isBusy || isSelf}
                        onChange={(val) =>
                          void handleRoleChange(member, val as Role)
                        }
                        options={[
                          { value: 'owner', label: '所有者' },
                          { value: 'admin', label: '管理员' },
                          { value: 'member', label: '成员' },
                        ]}
                      />
                      <button
                        type="button"
                        className={`settings-action-btn${
                          member.status === 'active' ? ' is-danger' : ''
                        }`}
                        disabled={isBusy || isSelf}
                        onClick={() => void handleToggleStatus(member)}
                      >
                        {member.status === 'active' ? '停用' : '启用'}
                      </button>
                    </>
                  ) : (
                    <span className="settings-pill">
                      {ROLE_LABELS[member.role]}
                    </span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Create Member Dialog */}
      <Dialog.Root
        open={inviteDialog.mode === 'open'}
        onOpenChange={setInviteOpen}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                新增组织成员
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleCreateMember(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="settings-dialog-body">
                <div className="settings-field">
                  <label className="settings-label" htmlFor="member-name-input">
                    显示名称
                  </label>
                  <input
                    id="member-name-input"
                    className="settings-input"
                    value={inviteDialog.displayName}
                    onChange={(e) =>
                      updateInviteField('displayName', e.target.value)
                    }
                    placeholder="例如：张明"
                    required
                  />
                </div>
                <div className="settings-field">
                  <label className="settings-label" htmlFor="member-email-input">
                    邮箱地址
                  </label>
                  <input
                    id="member-email-input"
                    type="email"
                    className="settings-input"
                    value={inviteDialog.email}
                    onChange={(e) => updateInviteField('email', e.target.value)}
                    placeholder="name@company.com"
                    required
                  />
                </div>
                <div className="settings-form-grid">
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="member-password-input"
                    >
                      初始密码（至少 8 位）
                    </label>
                    <input
                      id="member-password-input"
                      type="password"
                      className="settings-input"
                      value={inviteDialog.password}
                      onChange={(e) =>
                        updateInviteField('password', e.target.value)
                      }
                      minLength={8}
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="member-role-select"
                    >
                      组织角色
                    </label>
                    <Select
                      id="member-role-select"
                      ariaLabel="组织角色"
                      value={inviteDialog.role}
                      onChange={(val) => setInviteRole(val as Role)}
                      options={[
                        { value: 'member', label: '成员' },
                        { value: 'admin', label: '管理员' },
                        { value: 'owner', label: '所有者' },
                      ]}
                    />
                  </div>
                </div>
              </div>
              <div className="settings-dialog-footer">
                <Dialog.Close
                  className="settings-action-btn"
                  disabled={isCreating}
                >
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="settings-action-btn is-primary"
                  disabled={isCreating}
                >
                  {isCreating ? '创建中…' : '创建账号'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
