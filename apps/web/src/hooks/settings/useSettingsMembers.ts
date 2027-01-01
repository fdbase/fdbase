import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { humanizeApiError } from '../../api/client';
import { createMember, listMembers, updateMember } from '../../api/endpoints';
import type { Role, UserSummary } from '../../api/types';
import {
  ROLE_LABELS,
  type InviteMemberDialogState,
  type SettingsAsyncState,
  type SettingsFeedback,
} from './types';

const EMPTY_INVITE_DIALOG: InviteMemberDialogState = {
  mode: 'closed',
  email: '',
  displayName: '',
  password: '',
  role: 'member',
};

export function useSettingsMembers() {
  const [members, setMembers] = useState<UserSummary[]>([]);
  const [phase, setPhase] = useState<SettingsAsyncState>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [inviteDialog, setInviteDialog] =
    useState<InviteMemberDialogState>(EMPTY_INVITE_DIALOG);

  const loadMembers = useCallback(async (signal?: AbortSignal) => {
    setPhase({ status: 'loading' });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const list = await listMembers(signal);
      if (signal?.aborted) return;
      setMembers(list);
      setPhase({ status: 'idle' });
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setPhase({ status: 'idle' });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadMembers(controller.signal);
    return () => controller.abort();
  }, [loadMembers]);

  const setInviteOpen = useCallback((open: boolean) => {
    if (open) {
      setInviteDialog((prev) => ({ ...prev, mode: 'open' }));
    } else {
      setInviteDialog((prev) => ({ ...prev, mode: 'closed' }));
    }
  }, []);

  const updateInviteField = useCallback(
    (field: 'email' | 'displayName' | 'password', value: string) => {
      setInviteDialog((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const setInviteRole = useCallback((role: Role) => {
    setInviteDialog((prev) => ({ ...prev, role }));
  }, []);

  const handleCreateMember = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (
        !inviteDialog.email.trim() ||
        !inviteDialog.displayName.trim() ||
        !inviteDialog.password
      ) {
        return;
      }
      setPhase({ status: 'saving' });
      setFeedback({ kind: 'none' });
      try {
        const created = await createMember({
          email: inviteDialog.email.trim(),
          display_name: inviteDialog.displayName.trim(),
          password: inviteDialog.password,
          role: inviteDialog.role,
        });
        setInviteDialog(EMPTY_INVITE_DIALOG);
        setFeedback({
          kind: 'notice',
          message: `已添加成员「${created.display_name}」。`,
        });
        await loadMembers();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [inviteDialog, loadMembers],
  );

  const handleRoleChange = useCallback(
    async (member: UserSummary, nextRole: Role) => {
      setPhase({ status: 'busy', targetId: member.id });
      setFeedback({ kind: 'none' });
      try {
        await updateMember(member.id, { role: nextRole });
        setFeedback({
          kind: 'notice',
          message: `已将「${member.display_name}」角色调整为${ROLE_LABELS[nextRole]}。`,
        });
        await loadMembers();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [loadMembers],
  );

  const handleToggleStatus = useCallback(
    async (member: UserSummary) => {
      const nextStatus = member.status === 'active' ? 'disabled' : 'active';
      setPhase({ status: 'busy', targetId: member.id });
      setFeedback({ kind: 'none' });
      try {
        await updateMember(member.id, { status: nextStatus });
        setFeedback({
          kind: 'notice',
          message: `已${nextStatus === 'active' ? '启用' : '停用'}账号「${member.display_name}」。`,
        });
        await loadMembers();
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setPhase({ status: 'idle' });
      }
    },
    [loadMembers],
  );

  return {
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
  };
}
