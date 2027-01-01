import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiClient, humanizeApiError } from '../../api/client';
import { listSpaceMembers } from '../../api/endpoints';
import type { PluginSummary, SpaceId, SpaceRole } from '../../api/types';
import {
  compareCorePluginOrder,
} from '../../plugins/corePlugins';
import {
  groupCorePluginsTwoLayer,
  isKnownCorePluginId,
  resolvePluginSelfEnabled,
} from '../../plugins/pluginHierarchy';
import {
  useAppActions,
  useAppWorkspace,
  type PluginScope,
} from '../../state/app-store';
import type { PluginActionState } from './types';

export function useSettingsPlugins(
  isAdmin: boolean,
  currentUserId: string | null,
) {
  const { spaces, activeSpaceId } = useAppWorkspace();
  const { setPluginEnabled } = useAppActions();
  const [scope, setScope] = useState<PluginScope>('space');
  const [selectedSpaceId, setSelectedSpaceId] = useState<SpaceId | null>(
    activeSpaceId,
  );
  const [items, setItems] = useState<PluginSummary[]>([]);
  const [spaceRole, setSpaceRole] = useState<SpaceRole | null>(null);
  const [pluginAction, setPluginAction] = useState<PluginActionState>({
    status: 'loading',
  });

  const effectiveSpaceId = useMemo<SpaceId | null>(() => {
    if (selectedSpaceId && spaces.some((s) => s.id === selectedSpaceId)) {
      return selectedSpaceId;
    }
    return activeSpaceId ?? spaces[0]?.id ?? null;
  }, [activeSpaceId, selectedSpaceId, spaces]);

  const effectiveScope: PluginScope = isAdmin ? scope : 'space';

  const loadPlugins = useCallback(
    async (signal?: AbortSignal) => {
      setPluginAction({ status: 'loading' });
      try {
        const spaceParam =
          effectiveScope === 'space'
            ? (effectiveSpaceId ?? undefined)
            : undefined;
        const res = await apiClient.listPlugins(spaceParam, signal);
        if (signal?.aborted) return;
        setItems(res.plugins);
        setPluginAction({ status: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setPluginAction({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [effectiveScope, effectiveSpaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadPlugins(controller.signal);
    return () => controller.abort();
  }, [loadPlugins]);

  useEffect(() => {
    if (isAdmin || !effectiveSpaceId || !currentUserId) {
      setSpaceRole(null);
      return;
    }
    const controller = new AbortController();
    listSpaceMembers(effectiveSpaceId, controller.signal)
      .then((members) => {
        const self = members.find((m) => m.user_id === currentUserId);
        setSpaceRole(self?.role ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSpaceRole(null);
        }
      });
    return () => controller.abort();
  }, [currentUserId, effectiveSpaceId, isAdmin]);

  const corePlugins = useMemo(
    () =>
      items
        .filter((item) => isKnownCorePluginId(item.id))
        .slice()
        .sort((a, b) => compareCorePluginOrder(a.id, b.id)),
    [items],
  );

  const pluginGroups = useMemo(
    () => groupCorePluginsTwoLayer(corePlugins, effectiveScope),
    [corePlugins, effectiveScope],
  );

  const canEdit =
    effectiveScope === 'org' ? isAdmin : isAdmin || spaceRole === 'admin';

  const handleToggle = useCallback(
    async (plugin: PluginSummary) => {
      if (!canEdit) return;
      if (effectiveScope === 'space' && !plugin.org_enabled) return;
      const currentSelf = resolvePluginSelfEnabled(plugin, effectiveScope);
      const nextEnabled = !currentSelf;
      setPluginAction({ status: 'updating', pluginId: plugin.id });
      try {
        await setPluginEnabled(
          plugin.id,
          nextEnabled,
          effectiveScope,
          effectiveScope === 'space' ? effectiveSpaceId : null,
        );
        const res = await apiClient.listPlugins(
          effectiveScope === 'space'
            ? (effectiveSpaceId ?? undefined)
            : undefined,
        );
        setItems(res.plugins);
        setPluginAction({
          status: 'notice',
          message: `已${nextEnabled ? '开启' : '关闭'}「${plugin.name}」。`,
        });
      } catch (err) {
        setPluginAction({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [canEdit, effectiveScope, effectiveSpaceId, setPluginEnabled],
  );

  const handleResetOverride = useCallback(
    async (plugin: PluginSummary) => {
      if (!canEdit || effectiveScope !== 'space') return;
      setPluginAction({ status: 'updating', pluginId: plugin.id });
      try {
        await setPluginEnabled(plugin.id, null, 'space', effectiveSpaceId);
        const res = await apiClient.listPlugins(effectiveSpaceId ?? undefined);
        setItems(res.plugins);
        setPluginAction({
          status: 'notice',
          message: `「${plugin.name}」已恢复继承组织默认状态。`,
        });
      } catch (err) {
        setPluginAction({ status: 'error', message: humanizeApiError(err) });
      }
    },
    [canEdit, effectiveScope, effectiveSpaceId, setPluginEnabled],
  );

  return {
    spaces,
    effectiveScope,
    effectiveSpaceId,
    corePlugins,
    pluginGroups,
    canEdit,
    pluginAction,
    setScope,
    setSelectedSpaceId,
    loadPlugins,
    handleToggle,
    handleResetOverride,
  };
}
