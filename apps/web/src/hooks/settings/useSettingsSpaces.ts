import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { humanizeApiError } from '../../api/client';
import {
  createSpace,
  deleteSpace,
  listMembers,
  listSpaceMembers,
  listSpaces,
  removeSpaceMember,
  updateSpace,
  upsertSpaceMember,
} from '../../api/endpoints';
import type {
  SpaceMemberSummary,
  SpaceRole,
  SpaceSummary,
  UserSummary,
} from '../../api/types';
import { useAppActions } from '../../state/app-store';
import type {
  SettingsAsyncState,
  SettingsFeedback,
  SpaceEditorState,
  SpaceMembersDialogState,
} from './types';

const EMPTY_SPACE_EDITOR: SpaceEditorState = {
  mode: 'closed',
  editingSpace: null,
  name: '',
  slug: '',
  description: '',
};

const EMPTY_SPACE_MEMBERS: SpaceMembersDialogState = {
  space: null,
  phase: 'idle',
  members: [],
  selectedUserId: '',
  selectedRole: 'editor',
  removeTarget: null,
};

export function useSettingsSpaces() {
  const { refreshSpaces } = useAppActions();
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [orgMembers, setOrgMembers] = useState<UserSummary[]>([]);
  const [phase, setPhase] = useState<SettingsAsyncState>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [editor, setEditor] = useState<SpaceEditorState>(EMPTY_SPACE_EDITOR);
  const [deleteTarget, setDeleteTarget] = useState<SpaceSummary | null>(null);
  const [membersDialog, setMembersDialog] =
    useState<SpaceMembersDialogState>(EMPTY_SPACE_MEMBERS);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setPhase({ status: 'loading' });
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const [spaceList, memberList] = await Promise.all([
        listSpaces(signal),
        listMembers(signal).catch(() => []),
      ]);
      if (signal?.aborted) return;
      setSpaces(spaceList);
      setOrgMembers(memberList);
      setPhase({ status: 'idle' });
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setPhase({ status: 'idle' });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const openCreateDialog = useCallback(() => {
    setEditor({
      mode: 'create',
      editingSpace: null,
      name: '',
      slug: '',
      description: '',
    });
  }, []);

  const openEditDialog = useCallback((space: SpaceSummary) => {
    setEditor({
      mode: 'edit',
      editingSpace: space,
      name: space.name,
      slug: space.slug,
      description: space.description,
    });
  }, []);

  const setEditorOpen = useCallback((open: boolean) => {
    if (!open) setEditor(EMPTY_SPACE_EDITOR);
  }, []);

  const updateEditorField = useCallback(
    (field: 'name' | 'slug' | 'description', value: string) => {
      setEditor((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleSaveSpace = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const trimmedName = editor.name.trim();
      if (!trimmedName) return;

      setPhase({ status: 'saving' });
      setFeedback({ kind: 'none' });
      try {
        if (editor.editingSpace) {
          await updateSpace(editor.editingSpace.id, {
            name: trimmedName,
            description: editor.description.trim(),
          });
          setFeedback({
            kind: 'notice',
            message: `已更新空间「${trimmedName}」。`,
          });
        } else {
          await createSpace({
            name: trimmedName,
            slug: editor.slug.trim() || null,
            description: editor.description.trim() || null,
          });
          setFeedback({
            kind: 'notice',
            message: `已创建空间「${trimmedName}」。`,
          });
        }
        setEditor(EMPTY_SPACE_EDITOR);
        await Promise.all([loadData(), refreshSpaces()]);
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [editor, loadData, refreshSpaces],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setPhase({ status: 'deleting' });
    setFeedback({ kind: 'none' });
    try {
      await deleteSpace(deleteTarget.id);
      setFeedback({
        kind: 'notice',
        message: `已删除空间「${deleteTarget.name}」。`,
      });
      setDeleteTarget(null);
      await Promise.all([loadData(), refreshSpaces()]);
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setPhase({ status: 'idle' });
    }
  }, [deleteTarget, loadData, refreshSpaces]);

  const openMembersDialog = useCallback(async (space: SpaceSummary) => {
    setMembersDialog({
      space,
      phase: 'loading',
      members: [],
      selectedUserId: '',
      selectedRole: 'editor',
      removeTarget: null,
    });
    try {
      const list = await listSpaceMembers(space.id);
      setMembersDialog((prev) =>
        prev.space?.id === space.id
          ? { ...prev, members: list, phase: 'idle' }
          : prev,
      );
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setMembersDialog((prev) =>
        prev.space?.id === space.id ? { ...prev, phase: 'idle' } : prev,
      );
    }
  }, []);

  const closeMembersDialog = useCallback(() => {
    setMembersDialog(EMPTY_SPACE_MEMBERS);
  }, []);

  const setSelectedUserId = useCallback((userId: string) => {
    setMembersDialog((prev) => ({ ...prev, selectedUserId: userId }));
  }, []);

  const setSelectedSpaceRole = useCallback((role: SpaceRole) => {
    setMembersDialog((prev) => ({ ...prev, selectedRole: role }));
  }, []);

  const setRemoveMemberTarget = useCallback(
    (target: SpaceMemberSummary | null) => {
      setMembersDialog((prev) => ({ ...prev, removeTarget: target }));
    },
    [],
  );

  const handleUpsertSpaceMember = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const targetSpace = membersDialog.space;
      if (!targetSpace || !membersDialog.selectedUserId) return;
      setMembersDialog((prev) => ({ ...prev, phase: 'saving' }));
      setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
      try {
        await upsertSpaceMember(targetSpace.id, {
          user_id: membersDialog.selectedUserId,
          role: membersDialog.selectedRole,
        });
        const updated = await listSpaceMembers(targetSpace.id);
        setMembersDialog((prev) => ({
          ...prev,
          members: updated,
          selectedUserId: '',
          phase: 'idle',
        }));
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
        setMembersDialog((prev) => ({ ...prev, phase: 'idle' }));
      }
    },
    [
      membersDialog.selectedRole,
      membersDialog.selectedUserId,
      membersDialog.space,
    ],
  );

  const handleChangeMemberRole = useCallback(
    async (member: SpaceMemberSummary, nextRole: SpaceRole) => {
      const targetSpace = membersDialog.space;
      if (!targetSpace) return;
      setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
      try {
        await upsertSpaceMember(targetSpace.id, {
          user_id: member.user_id,
          role: nextRole,
        });
        const updated = await listSpaceMembers(targetSpace.id);
        setMembersDialog((prev) => ({ ...prev, members: updated }));
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [membersDialog.space],
  );

  const handleConfirmRemoveSpaceMember = useCallback(async () => {
    const targetSpace = membersDialog.space;
    const removeTarget = membersDialog.removeTarget;
    if (!targetSpace || !removeTarget) return;
    setMembersDialog((prev) => ({ ...prev, phase: 'saving' }));
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      await removeSpaceMember(targetSpace.id, removeTarget.user_id);
      const updated = await listSpaceMembers(targetSpace.id);
      setMembersDialog((prev) => ({
        ...prev,
        members: updated,
        removeTarget: null,
        phase: 'idle',
      }));
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
      setMembersDialog((prev) => ({ ...prev, phase: 'idle' }));
    }
  }, [membersDialog.removeTarget, membersDialog.space]);

  return {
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
  };
}
