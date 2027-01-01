/**
 * Plugin-gated live resource search catalog & contextual recommendations loader
 * for `SidePaneNewTabLauncher.tsx`.
 */
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import type { ToneIconName } from "../../ui";
import { isSidePanePluginEffectiveEnabled } from "./sidePaneRegistry";
import type {
  SidePaneRecommendationItem,
  SidePaneTabDescriptor,
  SidePaneTabKind,
} from "./sidePaneTypes";

export interface SearchableResourceItem {
  id: string;
  title: string;
  subtitle?: string;
  kind: SidePaneTabKind;
  icon: ToneIconName;
  descriptor: SidePaneTabDescriptor;
}

export interface SidePaneCatalogSnapshot {
  resources: SearchableResourceItem[];
  recommendations: SidePaneRecommendationItem[];
}

export async function loadSidePaneSearchCatalog(
  spaceId: string,
): Promise<SidePaneCatalogSnapshot> {
  const wsEnabled = isSidePanePluginEffectiveEnabled("core.workspace");
  const tablesEnabled = isSidePanePluginEffectiveEnabled("core.tables");
  const calendarEnabled = isSidePanePluginEffectiveEnabled("core.calendar");
  const meetingsEnabled = isSidePanePluginEffectiveEnabled("core.meetings");
  const harnessEnabled = isSidePanePluginEffectiveEnabled("core.agent.harness", true);

  const resources: SearchableResourceItem[] = [];
  const recommendations: SidePaneRecommendationItem[] = [];
  const seenKeys = new Set<string>();

  const pushRes = (item: SearchableResourceItem) => {
    if (seenKeys.has(item.descriptor.key)) return;
    seenKeys.add(item.descriptor.key);
    resources.push(item);
  };

  const [wsRes, tblRes, mtgRes, calRes, trusted] = await Promise.all([
    wsEnabled && spaceId
      ? apiClient.listWorkspaceNodes(spaceId).catch(() => ({ nodes: [] }))
      : Promise.resolve({ nodes: [] }),
    tablesEnabled && spaceId
      ? apiClient.listTables(spaceId).catch(() => ({ tables: [] }))
      : Promise.resolve({ tables: [] }),
    meetingsEnabled && spaceId
      ? apiClient.listMeetings({ space_id: spaceId, limit: 6 }).catch(() => [])
      : Promise.resolve([]),
    calendarEnabled && spaceId
      ? apiClient
          .listCalendarEvents({
            space_id: spaceId,
            start: new Date().toISOString(),
            end: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          })
          .catch(() => [])
      : Promise.resolve([]),
    harnessEnabled ? nativeBridge.trustList().catch(() => []) : Promise.resolve([]),
  ]);

  for (const node of wsRes.nodes.slice(0, 20)) {
    if (node.archived_at) continue;
    if (node.node_kind !== "page" && node.node_kind !== "file") continue;
    const uri = node.target_uri || `fdb://${node.node_kind}/${node.id}`;
    const icon: ToneIconName = node.node_kind === "file" ? "file" : "file-text";
    const desc: SidePaneTabDescriptor = {
      key: uri,
      kind: "workspace_doc",
      title: node.title_cache || node.id,
      subtitle: node.node_kind,
      icon,
      scope: "workspace",
      uri,
      meta: { nodeId: node.id, nodeKind: node.node_kind },
    };
    pushRes({
      id: `ws:${node.id}`,
      title: desc.title,
      subtitle: desc.subtitle,
      kind: "workspace_doc",
      icon,
      descriptor: desc,
    });
    if (recommendations.length < 2) {
      recommendations.push({
        id: `rec-doc:${node.id}`,
        kind: "workspace_doc",
        title: desc.title,
        subtitle: t("sidepane.recommend.recentDoc"),
        icon,
        priority: 30 + recommendations.length,
        descriptor: desc,
      });
    }
  }

  for (const tbl of tblRes.tables.slice(0, 12)) {
    const uri = `fdb://table/${tbl.id}`;
    pushRes({
      id: `tbl:${tbl.id}`,
      title: tbl.name,
      subtitle: tbl.description ?? undefined,
      kind: "workspace_table",
      icon: "table-2",
      descriptor: {
        key: uri,
        kind: "workspace_table",
        title: tbl.name,
        subtitle: tbl.description ?? undefined,
        icon: "table-2",
        scope: "workspace",
        uri,
        meta: { tableId: tbl.id },
      },
    });
  }

  for (const mtg of mtgRes.slice(0, 8)) {
    const uri = `fdb://meeting/${mtg.id}`;
    pushRes({
      id: `mtg:${mtg.id}`,
      title: mtg.title,
      subtitle: mtg.status,
      kind: "meeting",
      icon: "mic",
      descriptor: {
        key: uri,
        kind: "meeting",
        title: mtg.title,
        subtitle: mtg.status,
        icon: "mic",
        scope: "workspace",
        uri,
        meta: { meetingId: mtg.id },
      },
    });
  }

  for (const ev of calRes.slice(0, 8)) {
    const uri = `fdb://calendar/event/${ev.id}`;
    pushRes({
      id: `cal:${ev.id}`,
      title: ev.title,
      subtitle: ev.starts_at,
      kind: "calendar_event",
      icon: "calendar",
      descriptor: {
        key: uri,
        kind: "calendar_event",
        title: ev.title,
        subtitle: ev.starts_at,
        icon: "calendar",
        scope: "workspace",
        uri,
        meta: { eventId: ev.id, calendarId: ev.calendar_id },
      },
    });
  }

  if (calRes.length > 0) {
    const nextEv = calRes[0];
    recommendations.push({
      id: `rec-cal:${nextEv.id}`,
      kind: "calendar_event",
      title: nextEv.title,
      subtitle: t("sidepane.recommend.nextEvent"),
      icon: "calendar",
      priority: 20,
      descriptor: {
        key: `fdb://calendar/event/${nextEv.id}`,
        kind: "calendar_event",
        title: nextEv.title,
        subtitle: nextEv.starts_at,
        icon: "calendar",
        scope: "workspace",
        uri: `fdb://calendar/event/${nextEv.id}`,
        meta: { eventId: nextEv.id, calendarId: nextEv.calendar_id },
      },
    });
  }

  if (harnessEnabled && trusted.length > 0) {
    const root = trusted[0].path;
    const [entries, gitSt] = await Promise.all([
      nativeBridge.workspaceListDir(root, "").catch(() => []),
      nativeBridge.gitStatus(root).catch(() => null),
    ]);
    if (gitSt) {
      const dirtyCount =
        (gitSt.unstaged?.length ?? 0) +
        (gitSt.staged?.length ?? 0) +
        (gitSt.untracked?.length ?? 0);
      if (dirtyCount > 0) {
        recommendations.push({
          id: `rec-git-diff:${root}`,
          kind: "git_diff",
          title: t("sidepane.recommend.dirtyDiff"),
          subtitle: gitSt.branch ? `${gitSt.branch} · ${dirtyCount} files` : `${dirtyCount} files`,
          badge: `${dirtyCount}`,
          icon: "git-branch",
          priority: 12,
          descriptor: {
            key: "git_diff:session",
            kind: "git_diff",
            title: t("sidepane.launcher.changes"),
            icon: "git-branch",
            scope: "session",
          },
        });
      }
    }
    for (const entry of entries.slice(0, 16)) {
      if (entry.isDir) continue;
      const relPath = entry.path || entry.name;
      pushRes({
        id: `local:${relPath}`,
        title: entry.name,
        subtitle: relPath,
        kind: "local_file",
        icon: "file",
        descriptor: {
          key: `file:${relPath}`,
          kind: "local_file",
          title: entry.name,
          subtitle: relPath,
          icon: "file",
          scope: "workspace",
          uri: relPath,
          meta: { relPath, repoRoot: root },
        },
      });
    }
  }

  return { resources, recommendations };
}
