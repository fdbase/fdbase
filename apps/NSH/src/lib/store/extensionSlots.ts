/**
 * Declarative ManifestV2 extension UI slot contributions and action dispatch.
 */
import { signal } from "nsh";
import type {
  ExtensionSlotActionEvent,
  ExtensionSlotContribution,
  ExtensionUiSlotId,
} from "../../ui/ExtensionSlotHost";
import { apiClient } from "../api";
import { t } from "../i18n";
import type { UnifiedExtensionEntry, WorkbenchRoute } from "../types";
import { activeSpaceId, authToken } from "./authServer";
import {
  commandPaletteOpen,
  navigate,
  quickCaptureOpen,
  toggleInspector,
  VALID_ROUTES,
} from "./navigation";
import { pushToast } from "./toast";

/** Declarative ManifestV2 UI slot contributions rendered by `ExtensionSlotHost`. */
export const extensionSlotContributions = signal<ExtensionSlotContribution[]>([]);

const EXTENSION_SLOT_SET = new Set<string>([
  "home_widget",
  "sidebar_panel",
  "chat_toolbar",
  "detail_inspector",
  "settings_section",
  "command_palette",
]);

/** Converts enabled ManifestV2 extensions declaring `ui_slots` into safe declarative slot contributions. */
export function buildExtensionSlotContributions(
  entries: readonly UnifiedExtensionEntry[],
): ExtensionSlotContribution[] {
  const out: ExtensionSlotContribution[] = [];
  for (const entry of entries) {
    if (!entry.enabled || !Array.isArray(entry.ui_slots) || entry.ui_slots.length === 0) continue;
    const pluginId = entry.id;
    const pluginName = entry.name || entry.id;
    for (const rawSlot of entry.ui_slots) {
      if (!EXTENSION_SLOT_SET.has(rawSlot)) continue;
      const slot = rawSlot as ExtensionUiSlotId;
      if (slot === "command_palette" || slot === "chat_toolbar") {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "action_bar",
            actions: [
              {
                id: `open-${pluginId}`,
                label: pluginName,
                actionType: "navigate",
                route: "plugins",
              },
            ],
          },
        });
      } else if (slot === "sidebar_panel") {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "list",
            title: pluginName,
            items: [
              {
                id: `ext-${pluginId}`,
                title: pluginName,
                subtitle: entry.description || entry.driver,
                badge: entry.status === "connected" ? "ON" : undefined,
                action: {
                  id: `nav-${pluginId}`,
                  label: pluginName,
                  actionType: "navigate",
                  route: "plugins",
                },
              },
            ],
          },
        });
      } else {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "card",
            title: pluginName,
            subtitle: entry.description || entry.driver,
            badge: entry.grade,
            children: [
              {
                type: "action_bar",
                actions: [
                  {
                    id: `inspect-${pluginId}`,
                    label: t("nav.plugins"),
                    actionType: "navigate",
                    route: "plugins",
                  },
                ],
              },
            ],
          },
        });
      }
    }
  }
  return out;
}

export async function syncExtensionSlotContributions(spaceId?: string): Promise<void> {
  if (!authToken()) return;
  const sid = spaceId || activeSpaceId();
  try {
    const res = await apiClient.getExtensionCatalog(sid);
    extensionSlotContributions.set(buildExtensionSlotContributions(res.entries ?? []));
  } catch {
    // keep existing slot contributions if extension catalog is unavailable
  }
}

export function setExtensionSlotContributions(items: ExtensionSlotContribution[]): void {
  extensionSlotContributions.set(items);
}

export function handleExtensionSlotAction(event: ExtensionSlotActionEvent): void {
  const { action } = event;
  if (action.actionType === "navigate" && action.route && VALID_ROUTES.has(action.route as WorkbenchRoute)) {
    navigate(action.route as WorkbenchRoute);
    return;
  }
  if (action.actionType === "command" && action.command) {
    if (action.command === "quick_capture") {
      quickCaptureOpen.set(true);
    } else if (action.command === "command_palette") {
      commandPaletteOpen.set(true);
    } else if (action.command === "toggle_inspector") {
      toggleInspector();
    } else {
      pushToast({ title: action.label, description: action.command, severity: "neutral" });
    }
  }
}
