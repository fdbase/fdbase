/**
 * Widget action & `fdb://` URI dispatcher shared across Home Bento primitives.
 */
import { navigate, quickCaptureOpen } from "../../lib/store";

export interface WidgetInteractionHandlers {
  onUri?: (uri: string) => void;
  onCommand?: (command: string) => void;
  onToggleChecklist?: (itemId: string, checked: boolean, widgetId?: string) => void;
  onAddChecklistItem?: (label: string, widgetId?: string) => void;
  onQuickInputSubmit?: (value: string, command?: string, widgetId?: string) => void;
}

/** Routes standard `fdb://` deep links or builtin widget commands to NSH views. */
export function dispatchWidgetAction(
  uri?: string,
  command?: string,
  handlers?: WidgetInteractionHandlers,
): void {
  if (command) {
    if (handlers?.onCommand) {
      handlers.onCommand(command);
      return;
    }
    if (command === "new_chat") {
      navigate("agent");
      return;
    }
    if (command === "new_bot") {
      navigate("bots", { openCreateBot: true });
      return;
    }
    if (command === "quick_capture") {
      quickCaptureOpen.set(true);
      return;
    }
  }
  if (!uri) return;
  if (handlers?.onUri) {
    handlers.onUri(uri);
    return;
  }
  const clean = uri
    .replace(/^fdb:\/\/[^/]+\//i, "")
    .replace(/^\/?spaces\/[^/]+\//i, "")
    .replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  const section = parts[0];
  const id =
    section === "kb" && parts[1] === "documents"
      ? parts[2]
      : section === "calendar" && (parts[1] === "event" || parts[1] === "events")
        ? parts[2]
        : parts[1];
  switch (section) {
    case "kb":
    case "pages":
    case "documents":
    case "workspace":
    case "meetings":
      navigate("pages", id ? { pageId: id } : {});
      break;
    case "calendar":
      navigate("calendar", id ? { eventId: id } : {});
      break;
    case "tables":
      navigate("tables", id ? { tableId: id } : {});
      break;
    case "files":
      navigate("files", id ? { fileId: id } : {});
      break;
    case "chat":
    case "agent":
    case "conversations":
      navigate("agent", id ? { conversationId: id } : {});
      break;
    case "memory":
      navigate("memory");
      break;
    case "bots":
      navigate("bots", id ? { botId: id } : {});
      break;
    case "workflows":
    case "workflow": {
      const runId = parts[1] === "runs" ? parts[2] : parts[1];
      navigate("workflows", runId ? { runId } : {});
      break;
    }
    case "plugins":
      navigate("plugins");
      break;
    case "settings":
    case "usage":
      navigate("settings");
      break;
    default:
      navigate("home");
      break;
  }
}
