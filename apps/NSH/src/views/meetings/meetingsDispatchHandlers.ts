import { Clipboard } from "nsh";
import { apiClient } from "../../lib/api";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { StructuredMeetingMinutesPayload } from "./meetingsBridge";

export async function copyTextToClipboardSafe(value: string): Promise<boolean> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(value);
      return true;
    }
    const fallback = (Clipboard as unknown as { write?: (item: { text: string }) => Promise<void> })
      .write;
    if (typeof fallback === "function") {
      await fallback({ text: value });
      return true;
    }
  } catch {
    // ignore clipboard errors in headless runners
  }
  return false;
}

export async function dispatchSaveAsPage(
  m: StructuredMeetingMinutesPayload,
  isZh: boolean,
): Promise<string | null> {
  try {
    const node = await apiClient.createKbNode(activeSpaceId(), {
      title: m.pagePayload.title,
      kind: "page",
      content_markdown: m.pagePayload.markdown,
    });
    pushToast({
      title: isZh ? "已保存为 Space Page" : "Saved as Space Page",
      description: node.title,
      severity: "success",
    });
    return node.id;
  } catch (err) {
    pushToast({
      title: isZh ? "保存 Space Page 失败" : "Failed to save Space Page",
      description: err instanceof Error ? err.message : String(err),
      severity: "danger",
    });
    return null;
  }
}

export async function dispatchWriteToTable(
  m: StructuredMeetingMinutesPayload,
  isZh: boolean,
): Promise<number> {
  try {
    const spaceId = activeSpaceId();
    const { tables } = await apiClient.listTables(spaceId).catch(() => ({ tables: [] }));
    // Strict slug match only: prevents accidentally polluting unrelated user tables.
    let targetTable = tables.find((tbl) => tbl.slug === "meeting_action_items");
    if (!targetTable) {
      targetTable = await apiClient.createTable(spaceId, {
        name: isZh ? "会议待办清单" : "Meeting Action Items",
        description: isZh
          ? "由会议纪要自动抽取的待办事项 (slug: meeting_action_items)"
          : "Action items extracted from meetings (slug: meeting_action_items)",
        fields: [
          { key: "title", name: isZh ? "待办事项" : "Task", field_type: "text" },
          { key: "owner", name: isZh ? "负责人" : "Owner", field_type: "text" },
          { key: "priority", name: isZh ? "优先级" : "Priority", field_type: "select" },
          { key: "status", name: isZh ? "状态" : "Status", field_type: "select" },
          { key: "meetingTitle", name: isZh ? "来源会议" : "Meeting", field_type: "text" },
        ],
      });
    }
    let written = 0;
    for (const row of m.tableRows) {
      await apiClient.createTableRecord(targetTable.id, { data: row });
      written += 1;
    }
    pushToast({
      title: isZh ? `已将 ${written} 条待办写入多维表` : `Wrote ${written} action items to Space Table`,
      description: targetTable.name,
      severity: "success",
    });
    return written;
  } catch (err) {
    pushToast({
      title: isZh ? "写入 Space Table 失败" : "Failed to write to Space Table",
      description: err instanceof Error ? err.message : String(err),
      severity: "danger",
    });
    return 0;
  }
}

export async function dispatchDistillToMemory(
  m: StructuredMeetingMinutesPayload,
  activeMeetingId: string | null,
  isZh: boolean,
): Promise<number> {
  try {
    const spaceId = activeSpaceId();
    const canonicalId = activeMeetingId || m.meetingId || m.sessionId;
    let saved = 0;
    for (const prop of m.memoryProposals) {
      await apiClient.createMemory(spaceId, {
        kind: "decision",
        content: prop.content,
        source_uri: `fdb://${spaceId}/meetings/${encodeURIComponent(canonicalId)}`,
        source_label: m.title,
        tags: ["meeting", "decision"],
      });
      saved += 1;
    }
    pushToast({
      title: isZh ? `已沉淀 ${saved} 条关键决策至 MemoryHub` : `Distilled ${saved} decisions to MemoryHub`,
      severity: "success",
    });
    return saved;
  } catch (err) {
    pushToast({
      title: isZh ? "沉淀至 MemoryHub 失败" : "Failed to distill to MemoryHub",
      description: err instanceof Error ? err.message : String(err),
      severity: "danger",
    });
    return 0;
  }
}
