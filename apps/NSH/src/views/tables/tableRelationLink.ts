/**
 * tableRelationLink — Resolves relation-cell / `fdb://` links to in-view table selection
 * or workspace navigation / deep links.
 */
import { navigate, openDeepLink } from "../../lib/store";
import type { TableSchema } from "../../lib/types";
import { parseTargetUri, type RelationLinkItem } from "../workspace/workspaceData";

export interface RelationLinkDeps {
  tables: () => TableSchema[];
  selectTable: (table: TableSchema) => void;
}

export function createRelationLinkOpener(deps: RelationLinkDeps): (link: RelationLinkItem) => void {
  return (link: RelationLinkItem): void => {
    if (link.uri && link.uri.startsWith("fdb://")) {
      const parsed = parseTargetUri(link.uri);
      if (parsed.kind === "table" || parsed.kind === "tables") {
        const targetId = parsed.targetId ?? undefined;
        const localTable = targetId ? deps.tables().find((tb) => tb.id === targetId) : null;
        if (localTable) {
          deps.selectTable(localTable);
          return;
        }
        navigate("workspace", {
          workspaceKind: "table",
          ...(targetId ? { tableId: targetId } : {}),
        });
        return;
      }
      if (parsed.kind === "file" || parsed.kind === "files") {
        navigate("workspace", {
          workspaceKind: "file",
          ...(parsed.targetId ? { fileId: parsed.targetId } : {}),
        });
        return;
      }
      if (parsed.kind === "page" || parsed.kind === "kb" || parsed.kind === "document") {
        navigate("workspace", {
          workspaceKind: "page",
          ...(parsed.targetId ? { pageId: parsed.targetId } : {}),
        });
        return;
      }
      openDeepLink(link.uri);
      return;
    }
    const matchingTable = deps.tables().find(
      (tb) => tb.name.toLowerCase() === link.label.toLowerCase() || tb.id === link.label,
    );
    if (matchingTable) {
      deps.selectTable(matchingTable);
      return;
    }
    navigate("workspace", { workspaceKind: "page" });
  };
}
