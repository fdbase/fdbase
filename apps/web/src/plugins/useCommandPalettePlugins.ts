import { useEffect, useMemo, useState } from 'react';
import { getUnifiedExtensionCatalog } from '../api/client';
import type { Role, SpaceId } from '../api/types';
import type { NavSection } from '../shell/NavRail';
import { filterExtensionsForRole } from './slotRegistry';
import type { UnifiedExtensionEntry } from './types';

export function resolvePluginPaletteTarget(
  entry: UnifiedExtensionEntry,
): NavSection {
  if (entry.id === 'core.tables' || entry.ui_slots.includes('table_view')) {
    return 'tables';
  }
  if (
    entry.id === 'core.kb' ||
    entry.id === 'core.refinery' ||
    entry.id === 'core.gitkb' ||
    entry.ui_slots.includes('file_renderer')
  ) {
    return 'kb';
  }
  return 'extensions';
}

export function useCommandPalettePlugins(
  open: boolean,
  activeSpaceId: SpaceId | null,
  userRole: Role | undefined,
): UnifiedExtensionEntry[] {
  const [entries, setEntries] = useState<UnifiedExtensionEntry[]>([]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    getUnifiedExtensionCatalog(activeSpaceId ?? undefined, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setEntries(Array.isArray(res?.entries) ? res.entries : []);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setEntries([]);
        }
      });
    return () => controller.abort();
  }, [activeSpaceId, open]);

  const isAdmin = userRole === 'owner' || userRole === 'admin';

  return useMemo(
    () =>
      filterExtensionsForRole(entries, isAdmin).filter(
        (entry) => entry.enabled && entry.ui_slots.includes('context_action'),
      ),
    [entries, isAdmin],
  );
}
