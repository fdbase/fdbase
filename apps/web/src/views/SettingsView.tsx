import {
  Fragment,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  Copy,
  Cpu,
  DatabaseBackup,
  Download,
  FolderKanban,
  KeyRound,
  Pencil,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCw,
  ScrollText,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  ApprovalId,
  BackupRestoreMode,
  ConversationId,
  ProviderKind,
  Role,
  ShareLinkSummary,
  ShareResourceKind,
  SpaceRole,
  UpdateJobStatus,
  UpdateMode,
  UpdatePhase,
} from '../api/types';
import {
  AUDIT_PAGE_SIZE,
  useSettings,
  useSettingsAudit,
  useSettingsGeneral,
  useSettingsMembers,
  useSettingsPlugins,
  useSettingsProviders,
  useSettingsSecurity,
  useSettingsSpaces,
  type LiveSettingsSection,
} from '../hooks/useSettings';
import { useSettingsBackupUpdater } from '../hooks/useSettingsBackupUpdater';
import { guardFormImeEnter } from '../lib/ime';
import { BaseSwitch, Dialog, Select } from '../primitives';
import { WhatsNewSheet } from '../shell/WhatsNewSheet';
import { ApprovalsView } from './ApprovalsView';
import type { ThemePreference } from '../state/app-store';
import { ProviderRoleRoutingSection } from './settings/ProviderRoleRoutingSection';
import {
  PROVIDER_KIND_LABELS,
  PROVIDER_KIND_OPTIONS,
  PROVIDER_MODEL_PLACEHOLDERS,
  PROVIDER_PRESETS,
  PROVIDER_URL_PLACEHOLDERS,
  analyzeApiKeyInput,
  analyzePastedBaseUrl,
  formatProviderTestErrorCode,
  resolveProviderEndpointPreview,
  resolveProviderTestRemediation,
  type PastedBaseUrlAssist,
} from './settings/providerUrlAssist';
import './settings/provider-align.css';
import './settings-view.css';

/* ==========================================================================
   SettingsView — Declarative Settings Sections backed by useSettings Hooks
   ========================================================================== */

export type { LiveSettingsSection };

export interface LiveSettingsViewProps {
  section?: LiveSettingsSection;
  initialSection?: LiveSettingsSection;
  onSectionChange?: (section: LiveSettingsSection) => void;
  onOpenWhatsNew?: () => void;
  selectedApprovalId?: ApprovalId | null;
  onSelectApproval?: (id: ApprovalId | null) => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
}

const ROLE_LABELS: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
};

const SPACE_ROLE_LABELS: Record<SpaceRole, string> = {
  admin: '空间管理员',
  editor: '可编辑',
  viewer: '只读',
};

const UPDATE_JOB_LABELS: Record<UpdateJobStatus, string> = {
  pending: '等待中',
  backing_up: '备份中',
  applying: '升级中',
  verifying: '探活中',
  succeeded: '已成功',
  rolled_back: '已回滚',
  failed: '失败',
};

const UPDATE_PHASE_LABELS: Record<UpdatePhase, string> = {
  idle: '空闲待命',
  checking: '检查清单中',
  downloading: '下载增量包',
  verifying: '校验签名与哈希',
  staged: '已就绪待切换',
  applying: '原子替换升级中',
  health_probing: '健康探活中',
  completed: '升级已完成',
  rolled_back: '已自动回滚',
  failed: '升级失败',
};

const SHARE_KIND_LABELS: Record<ShareLinkSummary['resource_kind'], string> = {
  kb_document: '知识库文档',
  table: '数据表',
};

function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN');
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatJsonDetail(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value);
  }
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}

function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  busy = false,
  onConfirm,
  onOpenChange,
}: ConfirmDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="settings-dialog-backdrop" />
        <Dialog.Popup className="settings-dialog-popup is-compact">
          <div className="settings-dialog-header">
            <Dialog.Title className="settings-dialog-title">{title}</Dialog.Title>
            <Dialog.Close className="sheet-close-btn" aria-label="关闭">
              <X size={16} strokeWidth={1.75} />
            </Dialog.Close>
          </div>
          <div className="settings-dialog-body">
            <Dialog.Description className="settings-dialog-desc">
              {description}
            </Dialog.Description>
          </div>
          <div className="settings-dialog-footer">
            <Dialog.Close className="settings-action-btn" disabled={busy}>
              取消
            </Dialog.Close>
            <button
              type="button"
              className="settings-action-btn is-danger"
              onClick={onConfirm}
              disabled={busy}
            >
              {busy ? '处理中…' : confirmLabel}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* ==========================================================================
   Section 1: Spaces Management
   ========================================================================== */

function SpacesSection({ isAdmin }: { isAdmin: boolean }) {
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
  const isMembersLoading = membersDialog.phase === 'loading';
  const isMembersSaving = membersDialog.phase === 'saving';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">空间管理</h2>
        </div>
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

      <div className="settings-card">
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

      {/* Space Members Dialog */}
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

/* ==========================================================================
   Section 2: Members Management
   ========================================================================== */

function MembersSection({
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
        <div>
          <h2 className="settings-heading">成员管理</h2>
          <p className="settings-desc">停用账号将即时吊销会话。</p>
        </div>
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

      <div className="settings-card">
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

/* ==========================================================================
   Section 3: LLM Providers & Usage
   ========================================================================== */

function ProvidersSection({ isAdmin }: { isAdmin: boolean }) {
  const {
    providers,
    usage,
    totalTokens,
    phase,
    feedback,
    testResults,
    fetchedModelsMap,
    roleForm,
    editor,
    deleteTarget,
    loadData,
    openCreateDialog,
    openEditDialog,
    showDevMockHint,
    setEditorOpen,
    updateEditorField,
    applyPresetToEditor,
    fillMockLocal,
    handleSaveProvider,
    handleToggleProviderEnabled,
    handleTestProvider,
    handleFetchProviderModels,
    toggleFetchedModelSelection,
    dismissFetchedModels,
    handleApplyFetchedModels,
    updateRoleFormField,
    handleSaveRoleRouting,
    setDeleteTarget,
    handleConfirmDelete,
  } = useSettingsProviders();

  const [urlPasteAssist, setUrlPasteAssist] =
    useState<PastedBaseUrlAssist | null>(null);
  const [keyKindHint, setKeyKindHint] = useState<ProviderKind | null>(null);

  const isLoading = phase.status === 'loading';
  const isSaving = phase.status === 'saving';
  const isDeleting = phase.status === 'deleting';
  const isSavingRoles = phase.status === 'saving_roles';

  const endpointPreview = resolveProviderEndpointPreview(
    editor.kind,
    editor.baseUrl,
    editor.defaultModel,
  );

  const editingProviderFetched = editor.editingProvider
    ? fetchedModelsMap[editor.editingProvider.id]
    : undefined;

  const editorSelectedModelSet = new Set(
    editor.modelsText
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
  );

  const handleOpenCreate = () => {
    setUrlPasteAssist(null);
    setKeyKindHint(null);
    openCreateDialog();
  };

  const handleOpenEdit = (provider: (typeof providers)[number]) => {
    setUrlPasteAssist(null);
    setKeyKindHint(null);
    openEditDialog(provider);
  };

  const handleDialogOpenChange = (open: boolean) => {
    if (!open) {
      setUrlPasteAssist(null);
      setKeyKindHint(null);
    }
    setEditorOpen(open);
  };

  const handleBaseUrlPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzePastedBaseUrl(pasted, editor.kind);
    if (!assist.strippedSuffix && !assist.suggestedKind) return;
    event.preventDefault();
    updateEditorField('baseUrl', assist.normalizedUrl);
    if (assist.extractedModel && !editor.defaultModel.trim()) {
      updateEditorField('defaultModel', assist.extractedModel);
    }
    setUrlPasteAssist(assist);
  };

  const handleApiKeyPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzeApiKeyInput(pasted, editor.kind);
    if (assist.wasCleaned) {
      event.preventDefault();
      updateEditorField('apiKey', assist.cleanedKey);
    }
    setKeyKindHint(assist.suggestedKind);
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      (event.key === 'Enter' || event.key === 'Escape') &&
      (event.nativeEvent.isComposing || event.keyCode === 229)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const toggleEditorFetchedModel = (modelId: string) => {
    const current = editor.modelsText
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    const exists = current.includes(modelId);
    const next = exists
      ? current.filter((m) => m !== modelId)
      : [...current, modelId];
    updateEditorField('modelsText', next.join(', '));
    if (!exists && !editor.defaultModel.trim()) {
      updateEditorField('defaultModel', modelId);
    }
  };

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">模型网关与用量</h2>
        </div>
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
              onClick={handleOpenCreate}
            >
              <Plus size={13} strokeWidth={2} />
              添加供应商
            </button>
          ) : null}
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号为只读权限，仅组织管理员可新增、编辑或删除模型供应商。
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

      {/* Token Usage Card (Last 30 Days) */}
      <h3 className="settings-section-title">Token 用量统计（近 30 天）</h3>
      <div className="settings-card">
        <div className="settings-stats-grid">
          <div className="settings-stat-cell">
            <span className="settings-stat-label">请求次数</span>
            <span className="settings-stat-value tabular-nums">
              {usage ? formatNumber(usage.total_requests) : '0'}
            </span>
          </div>
          <div className="settings-stat-cell">
            <span className="settings-stat-label">输入 Tokens</span>
            <span className="settings-stat-value tabular-nums">
              {usage ? formatNumber(usage.prompt_tokens) : '0'}
            </span>
          </div>
          <div className="settings-stat-cell">
            <span className="settings-stat-label">输出 Tokens</span>
            <span className="settings-stat-value tabular-nums">
              {usage ? formatNumber(usage.completion_tokens) : '0'}
            </span>
          </div>
          <div className="settings-stat-cell">
            <span className="settings-stat-label">总计 Tokens</span>
            <span className="settings-stat-value tabular-nums">
              {formatNumber(totalTokens)}
            </span>
          </div>
        </div>

        {usage && usage.by_model.length > 0 ? (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th className="is-num">请求数</th>
                  <th className="is-num">输入</th>
                  <th className="is-num">输出</th>
                </tr>
              </thead>
              <tbody>
                {usage.by_model.map((row) => (
                  <tr key={row.model}>
                    <td>
                      <span className="settings-mono-badge">{row.model}</span>
                    </td>
                    <td className="is-num">{formatNumber(row.requests)}</td>
                    <td className="is-num">{formatNumber(row.prompt_tokens)}</td>
                    <td className="is-num">
                      {formatNumber(row.completion_tokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="settings-row">
            <span className="settings-row-sub">
              近 30 天暂无模型调用账本记录。
            </span>
          </div>
        )}
      </div>

      {/* Providers List */}
      <h3 className="settings-section-title">已配置供应商</h3>
      <div className="settings-card">
        {isLoading && providers.length === 0 ? (
          <div className="settings-empty-state">正在加载模型供应商…</div>
        ) : providers.length === 0 ? (
          <div className="settings-empty-state">
            {showDevMockHint ? (
              <>
                尚未配置模型供应商。请点击「添加供应商」接入 OpenAI、OpenAI
                Responses、Anthropic、Gemini 或 Ollama，或使用{' '}
                <code>mock://local</code> 进行本地测试。
              </>
            ) : (
              '尚未配置模型供应商。请点击「添加供应商」接入 OpenAI、OpenAI Responses、Anthropic、Gemini 或 Ollama。'
            )}
          </div>
        ) : (
          providers.map((provider) => {
            const testResult = testResults[provider.id];
            const fetchedEntry = fetchedModelsMap[provider.id];
            const isTesting =
              phase.status === 'testing' && phase.providerId === provider.id;
            const isFetchingModels =
              phase.status === 'fetching_models' &&
              phase.providerId === provider.id;
            const isToggling =
              phase.status === 'toggling' && phase.providerId === provider.id;
            const testErrorBadge = testResult
              ? formatProviderTestErrorCode(testResult)
              : null;
            const testRemediation = testResult
              ? resolveProviderTestRemediation(testResult, provider.kind)
              : null;

            return (
              <div key={provider.id} className="settings-row-stack">
                <div className="settings-row-top">
                  <div className="settings-row-info">
                    <div className="settings-badges">
                      <span className="settings-row-title">{provider.name}</span>
                      <span className="settings-pill">
                        {PROVIDER_KIND_LABELS[provider.kind] ?? provider.kind}
                      </span>
                      {provider.is_default ? (
                        <span className="settings-pill">默认</span>
                      ) : null}
                      {!provider.enabled ? (
                        <span className="settings-pill is-warn">已停用</span>
                      ) : null}
                      <span
                        className={`settings-pill${
                          provider.has_api_key ? ' is-ok' : ''
                        }`}
                      >
                        {provider.has_api_key ? '已配置密钥' : '未配置密钥'}
                      </span>
                    </div>
                    <span className="settings-row-sub">
                      默认模型：<code>{provider.default_model}</code> · 接口：
                      <code>{provider.base_url}</code>
                    </span>
                  </div>

                  <div className="settings-row-actions">
                    {isAdmin ? (
                      <span
                        className={`provider-row-switch${
                          isToggling ? ' is-busy' : ''
                        }`}
                      >
                        <BaseSwitch
                          checked={provider.enabled}
                          onCheckedChange={() => {
                            if (!isToggling) {
                              void handleToggleProviderEnabled(provider);
                            }
                          }}
                          ariaLabel={`启用或停用 ${provider.name}`}
                        />
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="settings-action-btn"
                      onClick={() => void handleTestProvider(provider)}
                      disabled={isTesting}
                    >
                      <Activity size={13} strokeWidth={1.75} />
                      {isTesting ? '测试中…' : '测试连通性'}
                    </button>
                    {isAdmin ? (
                      <>
                        <button
                          type="button"
                          className="settings-action-btn"
                          onClick={() => void handleFetchProviderModels(provider)}
                          disabled={isFetchingModels}
                        >
                          <Download size={13} strokeWidth={1.75} />
                          {isFetchingModels ? '拉取中…' : '拉取模型列表'}
                        </button>
                        <button
                          type="button"
                          className="settings-action-btn"
                          onClick={() => handleOpenEdit(provider)}
                        >
                          <Pencil size={13} strokeWidth={1.75} />
                          编辑
                        </button>
                        <button
                          type="button"
                          className="settings-action-btn is-danger"
                          onClick={() => setDeleteTarget(provider)}
                        >
                          <Trash2 size={13} strokeWidth={1.75} />
                          删除
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>

                {testResult ? (
                  <div
                    className={`provider-test-card${
                      testResult.ok ? ' is-ok' : ' is-fail'
                    }`}
                    role="status"
                  >
                    <div className="provider-test-head">
                      <span className="provider-test-summary">
                        <span>
                          {testResult.ok ? '连通正常' : '连通失败'}：
                          {testResult.message}
                        </span>
                        {testErrorBadge ? (
                          <span className="settings-mono-badge">
                            {testErrorBadge}
                          </span>
                        ) : null}
                        {testResult.tested_model ? (
                          <span className="settings-mono-badge">
                            {testResult.tested_model}
                          </span>
                        ) : null}
                      </span>
                      <span className="provider-test-metrics">
                        {typeof testResult.ttft_ms === 'number' ? (
                          <span>TTFT {testResult.ttft_ms} ms</span>
                        ) : null}
                        {testResult.latency_ms > 0 || testResult.ok ? (
                          <span>总耗时 {testResult.latency_ms} ms</span>
                        ) : null}
                      </span>
                    </div>

                    {testRemediation ? (
                      <p className="provider-test-remediation">
                        修复建议：{testRemediation}
                      </p>
                    ) : null}

                    {testResult.resolved_url ||
                    testResult.upstream_request_id ? (
                      <div className="provider-test-meta">
                        {testResult.resolved_url ? (
                          <span>
                            探测地址：<code>{testResult.resolved_url}</code>
                          </span>
                        ) : null}
                        {testResult.upstream_request_id ? (
                          <span>
                            请求 ID：
                            <code>{testResult.upstream_request_id}</code>
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {fetchedEntry ? (
                  <div className="provider-fetched-tray">
                    <div className="provider-fetched-head">
                      <span className="provider-fetched-title tabular-nums">
                        上游发现 {fetchedEntry.models.length} 个模型 · 已勾选{' '}
                        {fetchedEntry.selected.length} 个
                      </span>
                      <div className="settings-row-actions">
                        {isAdmin && fetchedEntry.models.length > 0 ? (
                          <button
                            type="button"
                            className="settings-action-btn"
                            disabled={
                              isSaving || fetchedEntry.selected.length === 0
                            }
                            onClick={() => void handleApplyFetchedModels(provider)}
                          >
                            <Check size={13} strokeWidth={1.75} />
                            应用所选模型
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="settings-action-btn"
                          onClick={() => dismissFetchedModels(provider.id)}
                        >
                          关闭
                        </button>
                      </div>
                    </div>

                    {fetchedEntry.models.length === 0 ? (
                      <span className="settings-row-sub">
                        上游接口未返回可用模型条目，请在编辑弹窗中手动填写模型名称。
                      </span>
                    ) : (
                      <div className="provider-fetched-chips">
                        {fetchedEntry.models.map((modelId) => {
                          const selected =
                            fetchedEntry.selected.includes(modelId);
                          return (
                            <button
                              key={modelId}
                              type="button"
                              className={`provider-model-chip${
                                selected ? ' is-selected' : ''
                              }`}
                              aria-pressed={selected}
                              onClick={() =>
                                toggleFetchedModelSelection(
                                  provider.id,
                                  modelId,
                                )
                              }
                            >
                              {selected ? (
                                <Check size={12} strokeWidth={2} />
                              ) : null}
                              <span>{modelId}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Collapsible Advanced Section: Per-Role Model Routing (ZC-22) */}
      <ProviderRoleRoutingSection
        isAdmin={isAdmin}
        providers={providers}
        roleForm={roleForm}
        isSaving={isSavingRoles}
        isLoading={isLoading}
        onFieldChange={updateRoleFormField}
        onSave={(e) => void handleSaveRoleRouting(e)}
      />

      {/* Create / Edit Provider Dialog */}
      <Dialog.Root
        open={editor.mode !== 'closed'}
        onOpenChange={handleDialogOpenChange}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                {editor.editingProvider ? '编辑模型供应商' : '添加模型供应商'}
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleSaveProvider(e)}
              onKeyDown={handleDialogKeyDown}
            >
              <div className="settings-dialog-body">
                {!editor.editingProvider ? (
                  <div className="provider-presets-bar">
                    <span className="settings-label">常用预设</span>
                    <div className="provider-presets-list">
                      {PROVIDER_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={`provider-preset-chip${
                            editor.baseUrl === preset.baseUrl &&
                            editor.kind === preset.kind
                              ? ' is-active'
                              : ''
                          }`}
                          onClick={() => {
                            setUrlPasteAssist(null);
                            setKeyKindHint(null);
                            applyPresetToEditor(preset);
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {!editor.editingProvider && showDevMockHint ? (
                  <div className="settings-tip-box">
                    <span>
                      本地开发提示：将 Base URL 设为 <code>mock://local</code>{' '}
                      即可免密钥验证流式对话。
                    </span>
                    <button
                      type="button"
                      className="settings-action-btn"
                      onClick={() => {
                        setUrlPasteAssist(null);
                        fillMockLocal();
                      }}
                    >
                      一键填充
                    </button>
                  </div>
                ) : null}

                <div className="settings-form-grid">
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="provider-name-input"
                    >
                      显示名称
                    </label>
                    <input
                      id="provider-name-input"
                      className="settings-input"
                      value={editor.name}
                      onChange={(e) => updateEditorField('name', e.target.value)}
                      placeholder="例如：OpenAI 主力"
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="provider-kind-select"
                    >
                      协议类型
                    </label>
                    <Select
                      id="provider-kind-select"
                      ariaLabel="协议类型"
                      value={editor.kind}
                      onChange={(val) => {
                        const nextKind = val as ProviderKind;
                        updateEditorField('kind', nextKind);
                        setKeyKindHint(null);
                      }}
                      options={[...PROVIDER_KIND_OPTIONS]}
                    />
                  </div>
                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="provider-url-input"
                    >
                      Base URL
                    </label>
                    <input
                      id="provider-url-input"
                      className="settings-input"
                      value={editor.baseUrl}
                      onPaste={handleBaseUrlPaste}
                      onChange={(e) => {
                        setUrlPasteAssist(null);
                        updateEditorField('baseUrl', e.target.value);
                      }}
                      placeholder={PROVIDER_URL_PLACEHOLDERS[editor.kind]}
                      required
                    />

                    {urlPasteAssist ? (
                      <div className="provider-assist-banner" role="status">
                        <span>
                          {urlPasteAssist.strippedSuffix
                            ? `已自动剥离尾路径 ${urlPasteAssist.strippedSuffix}`
                            : '已识别粘贴地址格式'}
                        </span>
                        <div className="provider-assist-actions">
                          {urlPasteAssist.suggestedKind ? (
                            <button
                              type="button"
                              className="provider-assist-btn"
                              onClick={() => {
                                if (urlPasteAssist.suggestedKind) {
                                  updateEditorField(
                                    'kind',
                                    urlPasteAssist.suggestedKind,
                                  );
                                }
                                setUrlPasteAssist((prev) =>
                                  prev ? { ...prev, suggestedKind: null } : null,
                                );
                              }}
                            >
                              切换为{' '}
                              {PROVIDER_KIND_LABELS[urlPasteAssist.suggestedKind]}
                            </button>
                          ) : null}
                          {urlPasteAssist.strippedSuffix ? (
                            <button
                              type="button"
                              className="provider-assist-btn"
                              onClick={() => {
                                updateEditorField(
                                  'baseUrl',
                                  urlPasteAssist.originalUrl,
                                );
                                setUrlPasteAssist(null);
                              }}
                            >
                              还原原址
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}

                    {endpointPreview ? (
                      <div className="provider-url-preview">
                        <div className="provider-url-preview-head">
                          <span className="provider-url-preview-label">
                            最终请求路径预览
                          </span>
                          <span className="provider-url-preview-tag">
                            {endpointPreview.mode === 'version_preserved'
                              ? '保留自定义版本前缀'
                              : endpointPreview.mode === 'exact'
                                ? '原址直连（#）'
                                : endpointPreview.mode === 'mock'
                                  ? '本地模拟'
                                  : endpointPreview.mode === 'already_complete'
                                    ? '完整端点（防双拼）'
                                    : '自动补齐默认版本段'}
                          </span>
                        </div>
                        <code className="provider-url-preview-code">
                          {endpointPreview.endpointUrl}
                        </code>
                      </div>
                    ) : null}
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="provider-model-input"
                    >
                      默认模型
                    </label>
                    <input
                      id="provider-model-input"
                      className="settings-input"
                      value={editor.defaultModel}
                      onChange={(e) =>
                        updateEditorField('defaultModel', e.target.value)
                      }
                      placeholder={PROVIDER_MODEL_PLACEHOLDERS[editor.kind]}
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <div className="provider-field-label-row">
                      <label
                        className="settings-label"
                        htmlFor="provider-models-input"
                      >
                        可用模型列表（逗号分隔）
                      </label>
                      {editor.editingProvider ? (
                        <button
                          type="button"
                          className="provider-inline-action"
                          disabled={
                            phase.status === 'fetching_models' &&
                            phase.providerId === editor.editingProvider.id
                          }
                          onClick={() => {
                            if (editor.editingProvider) {
                              void handleFetchProviderModels(
                                editor.editingProvider,
                              );
                            }
                          }}
                        >
                          <Download size={12} strokeWidth={1.75} />
                          {phase.status === 'fetching_models' &&
                          phase.providerId === editor.editingProvider.id
                            ? '拉取中…'
                            : '拉取模型列表'}
                        </button>
                      ) : null}
                    </div>
                    <input
                      id="provider-models-input"
                      className="settings-input"
                      value={editor.modelsText}
                      onChange={(e) =>
                        updateEditorField('modelsText', e.target.value)
                      }
                      placeholder="留空则默认使用默认模型"
                    />
                  </div>

                  {editingProviderFetched &&
                  editingProviderFetched.models.length > 0 ? (
                    <div className="settings-field is-full">
                      <span className="settings-label tabular-nums">
                        已拉取模型（点击勾选加入列表，共{' '}
                        {editingProviderFetched.models.length} 个）
                      </span>
                      <div className="provider-fetched-chips">
                        {editingProviderFetched.models.map((modelId) => {
                          const selected = editorSelectedModelSet.has(modelId);
                          return (
                            <button
                              key={modelId}
                              type="button"
                              className={`provider-model-chip${
                                selected ? ' is-selected' : ''
                              }`}
                              aria-pressed={selected}
                              onClick={() => toggleEditorFetchedModel(modelId)}
                            >
                              {selected ? (
                                <Check size={12} strokeWidth={2} />
                              ) : null}
                              <span>{modelId}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="provider-key-input"
                    >
                      API Key（
                      {editor.editingProvider ? '留空保持原密钥不变' : '可选'}）
                    </label>
                    <input
                      id="provider-key-input"
                      type="password"
                      className="settings-input"
                      value={editor.apiKey}
                      onPaste={handleApiKeyPaste}
                      onChange={(e) => {
                        const value = e.target.value;
                        updateEditorField('apiKey', value);
                        const hint = analyzeApiKeyInput(
                          value,
                          editor.kind,
                        ).suggestedKind;
                        setKeyKindHint(hint);
                      }}
                      placeholder={
                        editor.editingProvider?.has_api_key
                          ? '••••••••（已配置密钥）'
                          : showDevMockHint
                            ? '输入 API Key（本地 Ollama 或 mock://local 可留空）'
                            : '输入 API Key（本地 Ollama 可留空）'
                      }
                      autoComplete="new-password"
                    />
                    {keyKindHint ? (
                      <div className="provider-assist-banner" role="status">
                        <span>
                          检测到密钥前缀更符合{' '}
                          {PROVIDER_KIND_LABELS[keyKindHint]} 协议
                        </span>
                        <button
                          type="button"
                          className="provider-assist-btn"
                          onClick={() => {
                            updateEditorField('kind', keyKindHint);
                            setKeyKindHint(null);
                          }}
                        >
                          切换协议
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="settings-inline-switch">
                  <span className="settings-row-sub">设为组织默认模型供应商</span>
                  <BaseSwitch
                    checked={editor.isDefault}
                    onCheckedChange={(checked) =>
                      updateEditorField('isDefault', checked)
                    }
                    ariaLabel="设为默认模型供应商"
                  />
                </div>
                <div className="settings-inline-switch">
                  <span className="settings-row-sub">启用该供应商</span>
                  <BaseSwitch
                    checked={editor.enabled}
                    onCheckedChange={(checked) =>
                      updateEditorField('enabled', checked)
                    }
                    ariaLabel="启用该供应商"
                  />
                </div>
              </div>
              <div className="settings-dialog-footer">
                <Dialog.Close className="settings-action-btn" disabled={isSaving}>
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="settings-action-btn is-primary"
                  disabled={isSaving}
                >
                  {isSaving
                    ? '保存中…'
                    : editor.editingProvider
                      ? '保存更改'
                      : '添加供应商'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Provider Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="确认删除模型供应商"
        description={
          deleteTarget
            ? `确定删除供应商「${deleteTarget.name}」吗？关联的加密密钥将一并移除。`
            : ''
        }
        confirmLabel="确认删除"
        busy={isDeleting}
        onConfirm={() => void handleConfirmDelete()}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      />
    </>
  );
}

/* ==========================================================================
   Section 4: Audit Logs
   ========================================================================== */

function AuditLogsSection() {
  const {
    logs,
    offset,
    phase,
    error,
    expandedId,
    hasPrev,
    hasNext,
    loadLogs,
    resolveActor,
    goPrev,
    goNext,
    toggleExpanded,
  } = useSettingsAudit();

  const isLoading = phase === 'loading';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">审计日志</h2>
        </div>
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadLogs(offset)}
            disabled={isLoading}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        </div>
      </div>

      {error ? (
        <div className="settings-notice is-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="settings-card">
        {isLoading && logs.length === 0 ? (
          <div className="settings-empty-state">正在加载审计日志…</div>
        ) : logs.length === 0 ? (
          <div className="settings-empty-state">当前页暂无审计日志记录。</div>
        ) : (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>动作</th>
                  <th>目标</th>
                  <th>操作者</th>
                  <th className="is-num">明细</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => {
                  const isExpanded = expandedId === entry.id;
                  return (
                    <Fragment key={entry.id}>
                      <tr>
                        <td className="tabular-nums">
                          {formatDateTime(entry.created_at)}
                        </td>
                        <td>
                          <span className="settings-mono-badge">
                            {entry.action}
                          </span>
                        </td>
                        <td>
                          {entry.target_type}
                          {entry.target_id
                            ? ` · ${
                                entry.target_id.length > 12
                                  ? `${entry.target_id.slice(0, 8)}…`
                                  : entry.target_id
                              }`
                            : ''}
                        </td>
                        <td>{resolveActor(entry.actor_user_id)}</td>
                        <td className="is-num">
                          <button
                            type="button"
                            className="settings-action-btn"
                            onClick={() => toggleExpanded(entry.id)}
                            aria-expanded={isExpanded}
                          >
                            {isExpanded ? (
                              <>
                                <ChevronDown size={13} strokeWidth={1.75} />
                                收起
                              </>
                            ) : (
                              <>
                                <ChevronRight size={13} strokeWidth={1.75} />
                                JSON
                              </>
                            )}
                          </button>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr className="settings-audit-detail-row">
                          <td colSpan={5}>
                            <pre className="settings-json-pre">
                              {formatJsonDetail(entry.detail_json)}
                            </pre>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="settings-pagination">
          <span className="tabular-nums">
            第 {Math.floor(offset / AUDIT_PAGE_SIZE) + 1} 页 · 本页 {logs.length}{' '}
            条
          </span>
          <div className="settings-row-actions">
            <button
              type="button"
              className="settings-action-btn"
              disabled={!hasPrev || isLoading}
              onClick={goPrev}
            >
              上一页
            </button>
            <button
              type="button"
              className="settings-action-btn"
              disabled={!hasNext || isLoading}
              onClick={goNext}
            >
              下一页
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

/* ==========================================================================
   Section 5: General & Updates
   ========================================================================== */

function GeneralUpdatesSection({
  isAdmin,
  onOpenWhatsNew,
}: {
  isAdmin: boolean;
  onOpenWhatsNew: () => void;
}) {
  const {
    theme,
    setTheme,
    settings,
    form,
    jobs,
    phase,
    feedback,
    effectiveCheck,
    currentVersion,
    updateFormField,
    handleSaveSettings,
    handleCheckUpdates,
  } = useSettingsGeneral(isAdmin);

  const ops = useSettingsBackupUpdater(isAdmin, () => {
    void handleCheckUpdates();
  });

  const isLoading = phase === 'loading';
  const isSaving = phase === 'saving';
  const isChecking = phase === 'checking';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">常规与更新</h2>
        </div>
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void handleCheckUpdates()}
            disabled={isChecking}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            {isChecking ? '检查中…' : '检查更新'}
          </button>
          <button
            type="button"
            className="settings-action-btn"
            onClick={onOpenWhatsNew}
          >
            查看版本详情
          </button>
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号仅可调整本地主题偏好；站点名称与更新源由组织管理员维护。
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

      {/* Local Theme Preference */}
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">当前设备主题</span>
          </div>
          <div
            className="settings-segmented"
            role="group"
            aria-label="当前设备主题"
          >
            {(['system', 'light', 'dark'] as ThemePreference[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`settings-seg-btn${theme === mode ? ' is-active' : ''}`}
                onClick={() => setTheme(mode)}
              >
                {mode === 'system' ? '系统' : mode === 'light' ? '浅色' : '深色'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* System Settings Form */}
      <h3 className="settings-section-title">站点与更新通道配置</h3>
      <form
        className="settings-card"
        onSubmit={(e) => void handleSaveSettings(e)}
        onKeyDown={guardFormImeEnter}
      >
        <div className="settings-row-stack">
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="settings-site-name">
                站点名称
              </label>
              <input
                id="settings-site-name"
                className="settings-input"
                value={form.siteName}
                onChange={(e) => updateFormField('siteName', e.target.value)}
                disabled={!isAdmin || isLoading}
                placeholder="FDBase"
              />
            </div>
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="settings-default-theme"
              >
                组织默认主题
              </label>
              <Select
                id="settings-default-theme"
                ariaLabel="组织默认主题"
                value={form.defaultTheme}
                onChange={(val) => updateFormField('defaultTheme', val)}
                disabled={!isAdmin || isLoading}
                options={[
                  { value: 'system', label: '跟随系统' },
                  { value: 'light', label: '浅色' },
                  { value: 'dark', label: '深色' },
                ]}
              />
            </div>
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="settings-update-channel"
              >
                更新通道
              </label>
              <Select
                id="settings-update-channel"
                ariaLabel="更新通道"
                value={form.updateChannel}
                onChange={(val) => updateFormField('updateChannel', val)}
                disabled={!isAdmin || isLoading}
                options={[
                  { value: 'stable', label: 'stable（稳定版）' },
                  { value: 'beta', label: 'beta（预览版）' },
                  { value: 'nightly', label: 'nightly（每日构建）' },
                ]}
              />
            </div>
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="settings-manifest-url"
              >
                更新清单 URL（可选）
              </label>
              <input
                id="settings-manifest-url"
                className="settings-input"
                value={form.manifestUrl}
                onChange={(e) => updateFormField('manifestUrl', e.target.value)}
                disabled={!isAdmin || isLoading}
                placeholder="留空使用默认发布清单地址（release.json）"
              />
            </div>
          </div>

          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn is-primary"
                disabled={isSaving || isLoading || !settings}
              >
                {isSaving ? '保存中…' : '保存系统配置'}
              </button>
            </div>
          ) : null}
        </div>
      </form>

      {/* Version Status */}
      <h3 className="settings-section-title">运行版本与升级历史</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">当前运行版本</span>
            <span className="settings-row-sub">
              {effectiveCheck?.update_available && effectiveCheck.latest_version
                ? `检测到新版本 ${effectiveCheck.latest_version}（通道：${effectiveCheck.channel}）`
                : `通道：${effectiveCheck?.channel ?? form.updateChannel} · 已是最新`}
            </span>
          </div>
          <div className="settings-badges">
            <span className="settings-mono-badge tabular-nums">
              {currentVersion}
            </span>
            {effectiveCheck?.update_available &&
            effectiveCheck.latest_version ? (
              <span className="settings-pill is-ok tabular-nums">
                可升至 {effectiveCheck.latest_version}
              </span>
            ) : null}
          </div>
        </div>

        {jobs.length === 0 ? (
          <div className="settings-row">
            <span className="settings-row-sub">暂无升级任务记录。</span>
          </div>
        ) : (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th>版本变更</th>
                  <th>通道模式</th>
                  <th>状态</th>
                  <th>开始时间</th>
                  <th>结束时间</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td className="tabular-nums">
                      <span className="settings-mono-badge">
                        {job.from_version} → {job.to_version}
                      </span>
                    </td>
                    <td>{job.mode}</td>
                    <td>
                      <span
                        className={`settings-pill${
                          job.status === 'succeeded'
                            ? ' is-ok'
                            : job.status === 'failed' ||
                                job.status === 'rolled_back'
                              ? ' is-danger'
                              : ' is-warn'
                        }`}
                      >
                        {UPDATE_JOB_LABELS[job.status] ?? job.status}
                      </span>
                    </td>
                    <td className="tabular-nums">
                      {formatDateTime(job.started_at)}
                    </td>
                    <td className="tabular-nums">
                      {formatDateTime(job.finished_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* P2-2: Auto-Incremental Updater (Ed25519 Signature Verification + Live Progress + One-Click Apply) */}
      <div className="settings-sub-header">
        <h3 className="settings-section-title">
          增量更新与验签
        </h3>
        <button
          type="button"
          className="settings-action-btn"
          disabled={ops.progressLoading}
          onClick={() => void ops.loadUpdaterSnapshot()}
        >
          <RefreshCw size={13} strokeWidth={1.75} />
          {ops.progressLoading ? '刷新进度中…' : '刷新更新进度'}
        </button>
      </div>

      {ops.feedback.kind === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {ops.feedback.message}
        </div>
      ) : null}
      {ops.feedback.kind === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {ops.feedback.message}
        </div>
      ) : null}

      <div className="settings-card">
        <div className="settings-row-stack">
          <div className="settings-row-top">
            <div className="settings-row-info">
              <div className="settings-badges">
                <span className="settings-row-title">更新状态机实时进度</span>
                <span
                  className={`settings-pill${
                    ops.progress?.phase === 'completed'
                      ? ' is-ok'
                      : ops.progress?.phase === 'failed' ||
                          ops.progress?.phase === 'rolled_back'
                        ? ' is-danger'
                        : ops.progress && ops.progress.phase !== 'idle'
                          ? ' is-warn'
                          : ''
                  }`}
                >
                  {ops.progress
                    ? (UPDATE_PHASE_LABELS[ops.progress.phase] ??
                      ops.progress.phase)
                    : '空闲待命'}
                </span>
                {ops.progress?.target_version ? (
                  <span className="settings-mono-badge tabular-nums">
                    → v{ops.progress.target_version}
                  </span>
                ) : null}
              </div>
              {ops.progress ? (
                <span className="settings-row-sub tabular-nums">
                  进度 {ops.progress.progress_percent}% · 更新于{' '}
                  {formatDateTime(ops.progress.updated_at)}
                </span>
              ) : null}
            </div>
            <span className="settings-mono-badge tabular-nums">
              {ops.progress?.progress_percent ?? 0}%
            </span>
          </div>
          <div
            className="settings-progress-track"
            role="progressbar"
            aria-valuenow={ops.progress?.progress_percent ?? 0}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="增量更新进度"
          >
            <div
              className="settings-progress-fill"
              style={{
                width: `${Math.min(100, Math.max(0, ops.progress?.progress_percent ?? 0))}%`,
              }}
            />
          </div>
          {ops.releases.length > 0 ? (
            <div className="settings-badges">
              <span className="settings-row-sub">已发现签名版本：</span>
              {ops.releases.slice(0, 4).map((rel) => (
                <button
                  key={`${rel.version}-${rel.channel}`}
                  type="button"
                  className="settings-action-btn"
                  disabled={!isAdmin}
                  onClick={() => ops.selectReleaseForApply(rel)}
                >
                  <Download size={12} strokeWidth={1.75} />
                  v{rel.version} ({rel.channel})
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* Ed25519 Manifest Signature Verification */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleVerifyManifest(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <ShieldCheck size={14} strokeWidth={1.75} />
            <span className="settings-row-title">Ed25519 发布清单验签</span>
            {ops.verifyResult ? (
              <span
                className={`settings-pill${
                  ops.verifyResult.verified ? ' is-ok' : ' is-danger'
                }`}
              >
                {ops.verifyResult.verified
                  ? `验签通过 · v${ops.verifyResult.manifest.version}`
                  : '验签失败'}
              </span>
            ) : null}
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="updater-manifest-b64"
              >
                清单原文 (Base64)
              </label>
              <input
                id="updater-manifest-b64"
                className="settings-input"
                value={ops.verifyForm.manifestRawB64}
                disabled={!isAdmin || ops.verifyBusy}
                onChange={(e) =>
                  ops.setVerifyForm((prev) => ({
                    ...prev,
                    manifestRawB64: e.target.value,
                  }))
                }
                placeholder="粘贴 release.json 的 Base64 编码"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="updater-sig-b64">
                Ed25519 分离签名 (Base64)
              </label>
              <input
                id="updater-sig-b64"
                className="settings-input"
                value={ops.verifyForm.detachedSignatureB64}
                disabled={!isAdmin || ops.verifyBusy}
                onChange={(e) =>
                  ops.setVerifyForm((prev) => ({
                    ...prev,
                    detachedSignatureB64: e.target.value,
                  }))
                }
                placeholder="粘贴 release.json.sig 的 Base64 签名"
              />
            </div>
          </div>
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.verifyBusy}
              >
                <ShieldCheck size={13} strokeWidth={1.75} />
                {ops.verifyBusy ? '验签中…' : '校验 Ed25519 签名'}
              </button>
            </div>
          ) : null}
        </form>

        {/* One-Click Apply Update */}
        <form
          className="settings-row-stack"
          onSubmit={ops.requestApplyUpdate}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <Download size={14} strokeWidth={1.75} />
            <span className="settings-row-title">一键原子升级与自动回滚</span>
            {ops.applyResult ? (
              <span
                className={`settings-pill${
                  ops.applyResult.outcome.rollback_performed
                    ? ' is-danger'
                    : ' is-ok'
                }`}
              >
                {ops.applyResult.outcome.rollback_performed
                  ? '已触发回滚'
                  : `已应用 v${ops.applyResult.outcome.target_version}`}
              </span>
            ) : null}
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-target-version">
                目标版本
              </label>
              <input
                id="apply-target-version"
                className="settings-input"
                value={ops.applyForm.targetVersion}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    targetVersion: e.target.value,
                  }))
                }
                placeholder="例如：0.9.0"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-mode-select">
                更新模式
              </label>
              <Select
                id="apply-mode-select"
                ariaLabel="更新模式"
                value={ops.applyForm.mode}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(val) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    mode: val as UpdateMode,
                  }))
                }
                options={[
                  { value: 'binary', label: '原生二进制' },
                  { value: 'docker', label: '容器镜像' },
                ]}
              />
            </div>
            <div className="settings-field is-full">
              <label className="settings-label" htmlFor="apply-artifact-url">
                增量安装包地址
              </label>
              <input
                id="apply-artifact-url"
                className="settings-input"
                value={ops.applyForm.artifactUrl}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    artifactUrl: e.target.value,
                  }))
                }
                placeholder="点击上方签名版本自动填充，或手动输入安装包地址"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-sha256">
                预期 SHA-256
              </label>
              <input
                id="apply-sha256"
                className="settings-input"
                value={ops.applyForm.expectedSha256}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    expectedSha256: e.target.value,
                  }))
                }
                placeholder="64 位十六进制摘要"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-signature">
                Ed25519 签名 (Base64)
              </label>
              <input
                id="apply-signature"
                className="settings-input"
                value={ops.applyForm.signatureB64}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    signatureB64: e.target.value,
                  }))
                }
                placeholder="对应安装包的 Ed25519 签名"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-binary-path">
                目标二进制路径
              </label>
              <input
                id="apply-binary-path"
                className="settings-input"
                value={ops.applyForm.targetBinaryPath}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    targetBinaryPath: e.target.value,
                  }))
                }
                placeholder="例如：/usr/local/bin/fdbase-server"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-healthz-url">
                探活地址（可选）
              </label>
              <input
                id="apply-healthz-url"
                className="settings-input"
                value={ops.applyForm.healthzUrl}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    healthzUrl: e.target.value,
                  }))
                }
                placeholder="留空则跳过 HTTP 健康探活"
              />
            </div>
          </div>
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn is-primary"
                disabled={ops.applyBusy}
              >
                <Download size={13} strokeWidth={1.75} />
                {ops.applyBusy ? '升级执行中…' : '一键执行安全升级'}
              </button>
            </div>
          ) : null}
        </form>
      </div>

      {/* P2-2: Encrypted PG17 + Blobs Backup, Verify/Restore & Remote Sync */}
      <h3 className="settings-section-title">
        加密备份与恢复
      </h3>
      <div className="settings-card">
        {/* 1. Create Encrypted Backup */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleCreateBackup(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <DatabaseBackup size={14} strokeWidth={1.75} />
            <span className="settings-row-title">生成加密备份</span>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="backup-passphrase">
                加密口令（至少 12 位）
              </label>
              <input
                id="backup-passphrase"
                type="password"
                className="settings-input"
                value={ops.createForm.passphrase}
                disabled={!isAdmin || ops.backupBusy}
                onChange={(e) =>
                  ops.setCreateForm((prev) => ({
                    ...prev,
                    passphrase: e.target.value,
                  }))
                }
                placeholder="输入高强度加密口令"
                autoComplete="new-password"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="backup-instance">
                来源实例标识
              </label>
              <input
                id="backup-instance"
                className="settings-input"
                value={ops.createForm.sourceInstance}
                disabled={!isAdmin || ops.backupBusy}
                onChange={(e) =>
                  ops.setCreateForm((prev) => ({
                    ...prev,
                    sourceInstance: e.target.value,
                  }))
                }
                placeholder="例如：fdbase-local"
              />
            </div>
          </div>
          <div className="settings-inline-switch">
            <span className="settings-row-sub">包含数据库快照</span>
            <BaseSwitch
              checked={ops.createForm.includePgDump}
              onCheckedChange={(checked) =>
                ops.setCreateForm((prev) => ({
                  ...prev,
                  includePgDump: checked,
                }))
              }
              ariaLabel="包含数据库快照"
            />
          </div>
          <div className="settings-inline-switch">
            <span className="settings-row-sub">包含对象存储附件</span>
            <BaseSwitch
              checked={ops.createForm.includeBlobs}
              onCheckedChange={(checked) =>
                ops.setCreateForm((prev) => ({
                  ...prev,
                  includeBlobs: checked,
                }))
              }
              ariaLabel="包含对象存储附件"
            />
          </div>
          {ops.backupReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span>
                已生成：<code>{ops.backupReceipt.backup_filename}</code>（
                {ops.backupReceipt.manifest.blob_count} 个对象附件，摘要：{' '}
                <code>{ops.backupReceipt.archive_sha256.slice(0, 16)}…</code>）
              </span>
              <span className="tabular-nums">
                {(ops.backupReceipt.archive_size_bytes / 1024).toFixed(1)} KB
              </span>
            </div>
          ) : null}
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn is-primary"
                disabled={ops.backupBusy}
              >
                <DatabaseBackup size={13} strokeWidth={1.75} />
                {ops.backupBusy ? '正在打包加密…' : '立即生成加密备份'}
              </button>
            </div>
          ) : null}
        </form>

        {/* 2. Verify or Restore Backup */}
        <form
          className="settings-row-stack"
          onSubmit={ops.handleSubmitVerifyOrRestore}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <ShieldCheck size={14} strokeWidth={1.75} />
            <span className="settings-row-title">备份完整性校验 / 解包恢复</span>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-filename">
                备份文件名
              </label>
              <input
                id="restore-filename"
                className="settings-input"
                value={ops.restoreForm.backupFilename}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    backupFilename: e.target.value,
                  }))
                }
                placeholder="例如：fdbase-backup-2026.fdbak"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-mode">
                执行模式
              </label>
              <Select
                id="restore-mode"
                ariaLabel="备份校验或恢复模式"
                value={ops.restoreForm.mode}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(val) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    mode: val as BackupRestoreMode,
                  }))
                }
                options={[
                  { value: 'verify_only', label: '仅校验摘要' },
                  { value: 'restore', label: '解包恢复至目录' },
                ]}
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-passphrase">
                解密口令
              </label>
              <input
                id="restore-passphrase"
                type="password"
                className="settings-input"
                value={ops.restoreForm.passphrase}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    passphrase: e.target.value,
                  }))
                }
                placeholder="输入创建备份时的加密口令"
                autoComplete="off"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-subdir">
                恢复子目录（可选）
              </label>
              <input
                id="restore-subdir"
                className="settings-input"
                value={ops.restoreForm.restoreSubdir}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    restoreSubdir: e.target.value,
                  }))
                }
                placeholder="留空使用默认隔离演练目录"
              />
            </div>
          </div>
          {ops.restoreReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span>
                {ops.restoreReceipt.mode === 'verify_only'
                  ? `校验通过：数据库快照${ops.restoreReceipt.manifest.pg_dump_included ? '已包含' : '未包含'}，对象附件 ${ops.restoreReceipt.manifest.blob_count} 个`
                  : `已恢复 ${ops.restoreReceipt.restore_receipt?.restored_blobs ?? 0} 个对象附件`}
              </span>
              <span className="tabular-nums">
                v{ops.restoreReceipt.manifest.fdbase_version}
              </span>
            </div>
          ) : null}
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.restoreBusy}
              >
                {ops.restoreBusy
                  ? '执行中…'
                  : ops.restoreForm.mode === 'verify_only'
                    ? '校验备份完整性'
                    : '解包恢复备份'}
              </button>
            </div>
          ) : null}
        </form>

        {/* 3. Sync Encrypted Backup to Remote FDBase Instance */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleSyncRemote(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <CloudUpload size={14} strokeWidth={1.75} />
            <span className="settings-row-title">同步加密备份至远端实例</span>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="sync-filename">
                待同步备份文件
              </label>
              <input
                id="sync-filename"
                className="settings-input"
                value={ops.syncForm.backupFilename}
                disabled={!isAdmin || ops.syncBusy}
                onChange={(e) =>
                  ops.setSyncForm((prev) => ({
                    ...prev,
                    backupFilename: e.target.value,
                  }))
                }
                placeholder="填写本地加密备份文件名"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="sync-remote-url">
                远端实例同步地址
              </label>
              <input
                id="sync-remote-url"
                type="url"
                className="settings-input"
                value={ops.syncForm.remoteUrl}
                disabled={!isAdmin || ops.syncBusy}
                onChange={(e) =>
                  ops.setSyncForm((prev) => ({
                    ...prev,
                    remoteUrl: e.target.value,
                  }))
                }
                placeholder="输入远端 FDBase 接收端点 URL"
              />
            </div>
            <div className="settings-field is-full">
              <label className="settings-label" htmlFor="sync-bearer-token">
                远端 Bearer Token
              </label>
              <input
                id="sync-bearer-token"
                type="password"
                className="settings-input"
                value={ops.syncForm.remoteBearerToken}
                disabled={!isAdmin || ops.syncBusy}
                onChange={(e) =>
                  ops.setSyncForm((prev) => ({
                    ...prev,
                    remoteBearerToken: e.target.value,
                  }))
                }
                placeholder="输入目标实例签发的 Scoped API Token"
                autoComplete="new-password"
              />
            </div>
          </div>
          {ops.syncReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span>
                远端同步成功（HTTP {ops.syncReceipt.status_code} · SHA-256:{' '}
                <code>{ops.syncReceipt.archive_sha256.slice(0, 16)}…</code>）
              </span>
              <span className="tabular-nums">
                {formatDateTime(ops.syncReceipt.synced_at)}
              </span>
            </div>
          ) : null}
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.syncBusy}
              >
                <CloudUpload size={13} strokeWidth={1.75} />
                {ops.syncBusy ? '推送中…' : '推送加密备份到远端'}
              </button>
            </div>
          ) : null}
        </form>
      </div>

      {/* Confirm Apply Update Dialog */}
      <ConfirmDialog
        open={ops.confirmApplyOpen}
        title="确认执行安全增量升级"
        description={`即将把当前实例升级至 v${ops.applyForm.targetVersion}。升级前将自动备份旧二进制并在探活失败时执行自动回滚，是否继续？`}
        confirmLabel="确认升级"
        busy={ops.applyBusy}
        onConfirm={() => void ops.handleConfirmApplyUpdate()}
        onOpenChange={ops.setConfirmApplyOpen}
      />

      {/* Confirm Restore Backup Dialog */}
      <ConfirmDialog
        open={ops.confirmRestoreOpen}
        title="确认解包恢复加密备份"
        description={`即将使用口令解密并恢复备份「${ops.restoreForm.backupFilename}」至恢复目录，是否继续？`}
        confirmLabel="确认恢复"
        busy={ops.restoreBusy}
        onConfirm={() => void ops.runVerifyOrRestore()}
        onOpenChange={ops.setConfirmRestoreOpen}
      />
    </>
  );
}

/* ==========================================================================
   Section 6: Core Plugins (Obsidian-Style Toggles)
   ========================================================================== */

function CorePluginsSection({
  isAdmin,
  currentUserId,
}: {
  isAdmin: boolean;
  currentUserId: string | null;
}) {
  const {
    spaces,
    effectiveScope,
    effectiveSpaceId,
    corePlugins,
    canEdit,
    pluginAction,
    setScope,
    setSelectedSpaceId,
    loadPlugins,
    handleToggle,
    handleResetOverride,
  } = useSettingsPlugins(isAdmin, currentUserId);

  const isRefreshing = pluginAction.status === 'loading';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">核心插件</h2>
        </div>
        <div className="live-settings-header-actions">
          {isAdmin ? (
            <div
              className="settings-segmented"
              role="group"
              aria-label="插件配置作用域"
            >
              <button
                type="button"
                className={`settings-seg-btn${effectiveScope === 'space' ? ' is-active' : ''}`}
                onClick={() => setScope('space')}
              >
                当前空间
              </button>
              <button
                type="button"
                className={`settings-seg-btn${effectiveScope === 'org' ? ' is-active' : ''}`}
                onClick={() => setScope('org')}
              >
                整个组织
              </button>
            </div>
          ) : null}
          {effectiveScope === 'space' && spaces.length > 0 ? (
            <Select
              className="settings-select-compact"
              ariaLabel="选择配置空间"
              value={effectiveSpaceId ?? ''}
              onChange={(val) => setSelectedSpaceId(val || null)}
              options={spaces.map((space) => ({
                value: space.id,
                label: space.name,
              }))}
            />
          ) : null}
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadPlugins()}
            disabled={isRefreshing}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        </div>
      </div>

      {!canEdit ? (
        <div className="settings-notice">
          当前账号为只读权限，仅组织管理员或空间管理员可启停核心插件。
        </div>
      ) : null}

      {pluginAction.status === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {pluginAction.message}
        </div>
      ) : null}

      {pluginAction.status === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {pluginAction.message}
        </div>
      ) : null}

      <div className="settings-card">
        {isRefreshing && corePlugins.length === 0 ? (
          <div className="settings-empty-state">正在加载核心插件…</div>
        ) : corePlugins.length === 0 ? (
          <div className="settings-empty-state">暂无可配置的核心插件。</div>
        ) : (
          corePlugins.map((plugin) => {
            const isRowUpdating =
              pluginAction.status === 'updating' &&
              pluginAction.pluginId === plugin.id;
            const orgDisabledInSpace =
              effectiveScope === 'space' && !plugin.org_enabled;
            const hasSpaceOverride =
              effectiveScope === 'space' &&
              plugin.org_enabled &&
              plugin.space_override !== null;
            const checked =
              effectiveScope === 'org' ? plugin.org_enabled : plugin.enabled;
            const switchDisabled =
              !canEdit || isRowUpdating || orgDisabledInSpace;

            return (
              <div key={plugin.id} className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-badges">
                    <span className="settings-row-title">{plugin.name}</span>
                    <span className="settings-mono-badge">{plugin.id}</span>
                    {orgDisabledInSpace ? (
                      <span className="settings-pill is-warn">
                        组织级已关闭
                      </span>
                    ) : hasSpaceOverride ? (
                      <span className="settings-pill">空间覆盖</span>
                    ) : null}
                  </div>
                  <span className="settings-row-sub">{plugin.description}</span>
                </div>

                <div className="settings-row-actions">
                  {hasSpaceOverride && canEdit ? (
                    <button
                      type="button"
                      className="settings-action-btn"
                      disabled={isRowUpdating}
                      onClick={() => void handleResetOverride(plugin)}
                    >
                      恢复继承
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    aria-label={`${checked ? '关闭' : '开启'}${plugin.name}`}
                    disabled={switchDisabled}
                    className={`settings-plugin-switch${checked ? ' is-checked' : ''}`}
                    onClick={() => void handleToggle(plugin)}
                  >
                    <span
                      className="settings-plugin-switch-thumb"
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <p className="settings-plugin-footnote">
        关闭后仅隐藏入口，已有数据保留。
      </p>
    </>
  );
}

/* ==========================================================================
   Section 7: Security, Sessions, Scoped API Tokens, Share Links & OIDC SSO
   ========================================================================== */

function SecurityTokensSection({ isAdmin }: { isAdmin: boolean }) {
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
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">安全与令牌</h2>
        </div>
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadAll()}
            disabled={isRefreshing || isBusy}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        </div>
      </div>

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

      {revealedToken ? (
        <div className="settings-secret-reveal" role="status">
          <div className="settings-secret-reveal-head">
            <span className="settings-secret-reveal-title">
              {revealedToken.mode === 'rotated'
                ? `已轮换令牌「${revealedToken.name}」— 仅此一次展示明文`
                : `已创建令牌「${revealedToken.name}」— 仅此一次展示明文`}
            </span>
            <button
              type="button"
              className="settings-action-btn"
              onClick={() => setRevealedToken(null)}
            >
              我已保存
            </button>
          </div>
          <div className="settings-secret-reveal-box">
            <code className="settings-secret-code selectable">
              {revealedToken.token}
            </code>
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={() => void handleCopyRevealedToken()}
            >
              {revealedToken.copied ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  已复制
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  复制令牌
                </>
              )}
            </button>
          </div>
        </div>
      ) : null}

      {revealedShare ? (
        <div className="settings-secret-reveal" role="status">
          <div className="settings-secret-reveal-head">
            <span className="settings-secret-reveal-title">
              {`已创建分享链接「${revealedShare.title}」— 仅此一次展示完整链接`}
            </span>
            <button
              type="button"
              className="settings-action-btn"
              onClick={() => setRevealedShare(null)}
            >
              我已保存
            </button>
          </div>
          <div className="settings-secret-reveal-box">
            <code className="settings-secret-code selectable">
              {revealedShare.url}
            </code>
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={() => void handleCopyRevealedShareUrl()}
            >
              {revealedShare.copied ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  已复制
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  复制链接
                </>
              )}
            </button>
          </div>
        </div>
      ) : null}

      {/* 1. Active Sessions */}
      <div className="settings-sub-header">
        <h3 className="settings-section-title">活跃会话</h3>
      </div>
      <div className="settings-card">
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
      <div className="settings-card">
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
          className="settings-action-btn is-primary"
          disabled={isBusy || spaces.length === 0}
          onClick={openCreateShareDialog}
        >
          <Plus size={13} strokeWidth={2} />
          新建分享链接
        </button>
      </div>
      <div className="settings-card">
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
          <div className="settings-card">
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

      {/* Create API Token Dialog */}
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

      {/* Create Share Link Dialog */}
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

      {/* Create OIDC Provider Dialog */}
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

/* ==========================================================================
   Main LiveSettingsView Component
   ========================================================================== */

const NAV_ITEMS: Array<{
  id: LiveSettingsSection;
  label: string;
  icon: typeof FolderKanban;
}> = [
  { id: 'spaces', label: '空间管理', icon: FolderKanban },
  { id: 'plugins', label: '核心插件', icon: Puzzle },
  { id: 'members', label: '成员管理', icon: Users },
  { id: 'security', label: '安全与令牌', icon: Shield },
  { id: 'providers', label: '模型网关', icon: Cpu },
  { id: 'approvals', label: '审批记录', icon: ShieldCheck },
  { id: 'audit', label: '审计日志', icon: ScrollText },
  { id: 'general', label: '常规与更新', icon: SlidersHorizontal },
];

export const SettingsView = LiveSettingsView;

export function LiveSettingsView({
  section,
  initialSection = 'spaces',
  onSectionChange,
  onOpenWhatsNew,
  selectedApprovalId,
  onSelectApproval,
  onJumpToConversation,
}: LiveSettingsViewProps = {}) {
  const {
    activeSection,
    isAdmin,
    currentUserId,
    updateCheck,
    refreshUpdates,
    localSheetOpen,
    handleSelectSection,
    handleOpenWhatsNew,
    handleWhatsNewOpenChange,
  } = useSettings({
    section,
    initialSection,
    onSectionChange,
    onOpenWhatsNew,
  });

  return (
    <div className="live-settings-shell">
      <nav className="live-settings-nav" aria-label="设置分组">
        <span className="live-settings-nav-label">系统设置</span>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`live-settings-nav-btn${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => handleSelectSection(item.id)}
            >
              <Icon size={15} strokeWidth={1.75} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="live-settings-content">
        <div className="live-settings-inner">
          {activeSection === 'spaces' ? (
            <SpacesSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'plugins' ? (
            <CorePluginsSection
              isAdmin={isAdmin}
              currentUserId={currentUserId}
            />
          ) : null}
          {activeSection === 'members' ? (
            <MembersSection isAdmin={isAdmin} currentUserId={currentUserId} />
          ) : null}
          {activeSection === 'security' ? (
            <SecurityTokensSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'providers' ? (
            <ProvidersSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'approvals' ? (
            <ApprovalsView
              selectedApprovalId={selectedApprovalId}
              onSelectApproval={onSelectApproval}
              onJumpToConversation={onJumpToConversation}
            />
          ) : null}
          {activeSection === 'audit' ? <AuditLogsSection /> : null}
          {activeSection === 'general' ? (
            <GeneralUpdatesSection
              isAdmin={isAdmin}
              onOpenWhatsNew={handleOpenWhatsNew}
            />
          ) : null}
        </div>
      </div>

      {!onOpenWhatsNew ? (
        <WhatsNewSheet
          open={localSheetOpen}
          onOpenChange={handleWhatsNewOpenChange}
          updateCheck={updateCheck}
          onRefreshCheck={refreshUpdates}
        />
      ) : null}
    </div>
  );
}
