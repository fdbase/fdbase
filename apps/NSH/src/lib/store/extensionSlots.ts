/**
 * Declarative ManifestV2 / ADR-0013 extension UI slot contributions, typed `emit` action
 * bus, and HITL `requiresApproval` gating for NSH Desktop.
 */
import { Clipboard, signal } from "nsh";
import {
  type ExtensionSlotActionEvent,
  type ExtensionSlotContribution,
  type ExtensionSlotId,
  normalizeExtensionSlotId,
} from "../../ui/extensionSlotSchema";
import { apiClient } from "../api";
import { resolvedLocale, t } from "../i18n";
import type { UnifiedExtensionEntry, WorkbenchRoute } from "../types";
import { activeSpaceId, authToken } from "./authServer";
import {
  commandPaletteOpen,
  navigate,
  toggleInspector,
  VALID_ROUTES,
} from "./navigation";
import { pushToast } from "./toast";

/** Declarative extension UI slot contributions rendered by `ExtensionSlotHost`. */
export const extensionSlotContributions = signal<ExtensionSlotContribution[]>([]);

/** Typed payload emitted when a declarative extension action has `actionType: "emit"`. */
export interface ExtensionActionEmitEvent {
  pluginId: string;
  slot: ExtensionSlotId;
  actionId: string;
  label: string;
  command?: string;
  payload?: Record<string, unknown>;
  approved: boolean;
  emittedAt: string;
}

export type ExtensionActionEmitListener = (event: ExtensionActionEmitEvent) => void;

/** Pending HITL approval request intercepted when `action.requiresApproval === true`. */
export interface ExtensionApprovalRequest {
  id: string;
  pluginId: string;
  slot: ExtensionSlotId;
  event: ExtensionSlotActionEvent;
  requestedAt: string;
  status: "pending" | "approved" | "rejected";
}

export type ExtensionApprovalHandler = (request: ExtensionApprovalRequest) => void;

/** Most recent emitted declarative extension action (for reactive consumers & diagnostics). */
export const lastExtensionActionEmit = signal<ExtensionActionEmitEvent | null>(null);

/** Most recent approved declarative `copy` action written to the clipboard via HITL flow. */
export interface ExtensionActionCopyEvent {
  pluginId: string;
  slot: ExtensionSlotId;
  actionId: string;
  copyText: string;
  approved: boolean;
  copiedAt: string;
}

export const lastExtensionActionCopy = signal<ExtensionActionCopyEvent | null>(null);

/** Active HITL confirmation request awaiting human approval before action execution. */
export const pendingExtensionApproval = signal<ExtensionApprovalRequest | null>(null);

const emitListeners = new Set<ExtensionActionEmitListener>();
let customApprovalHandler: ExtensionApprovalHandler | null = null;
let approvalSeq = 0;

/** Subscribes to typed `emit` actions dispatched from any `ExtensionSlotHost`. */
export function subscribeExtensionActionEmit(listener: ExtensionActionEmitListener): () => void {
  emitListeners.add(listener);
  return () => {
    emitListeners.delete(listener);
  };
}

/** Registers a custom HITL approval hook (e.g. modal or approvals queue bridge). */
export function registerExtensionApprovalHandler(handler: ExtensionApprovalHandler | null): () => void {
  customApprovalHandler = handler;
  return () => {
    if (customApprovalHandler === handler) {
      customApprovalHandler = null;
    }
  };
}

/** Resolves the currently pending HITL extension approval request. */
export function resolvePendingExtensionApproval(approved: boolean): boolean {
  const current = pendingExtensionApproval();
  if (!current || current.status !== "pending") return false;
  pendingExtensionApproval.set({
    ...current,
    status: approved ? "approved" : "rejected",
  });
  pendingExtensionApproval.set(null);
  if (approved) {
    executeExtensionSlotAction(current.event, true);
  }
  return true;
}

/**
 * Converts enabled catalog entries declaring `ui_slots` (canonical or legacy aliases) into
 * safe declarative slot contributions normalized to the 9 canonical `snake_case` slots.
 */
export function buildExtensionSlotContributions(
  entries: readonly UnifiedExtensionEntry[],
): ExtensionSlotContribution[] {
  const out: ExtensionSlotContribution[] = [];
  for (const entry of entries) {
    if (!entry.enabled || !Array.isArray(entry.ui_slots) || entry.ui_slots.length === 0) continue;
    const pluginId = entry.id;
    const pluginName = entry.name || entry.id;
    const seenSlots = new Set<ExtensionSlotId>();
    for (const rawSlot of entry.ui_slots) {
      const slot = normalizeExtensionSlotId(rawSlot);
      if (!slot || seenSlots.has(slot)) continue;
      seenSlots.add(slot);

      if (slot === "context_action" || slot === "chat_artifact") {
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
      } else if (slot === "workspace_node" || slot === "file_renderer" || slot === "table_view") {
        out.push({
          pluginId,
          pluginName,
          slot,
          node: {
            type: "list",
            title: pluginName,
            items: [
              {
                id: `ext-${pluginId}-${slot}`,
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

function executeExtensionSlotAction(event: ExtensionSlotActionEvent, approved: boolean): void {
  const { action } = event;
  const canonicalSlot = normalizeExtensionSlotId(event.slot) ?? "context_action";

  if (action.actionType === "emit") {
    const emitted: ExtensionActionEmitEvent = {
      pluginId: event.pluginId,
      slot: canonicalSlot,
      actionId: action.id,
      label: action.label,
      command: action.command,
      payload: action.payload,
      approved,
      emittedAt: new Date().toISOString(),
    };
    lastExtensionActionEmit.set(emitted);
    for (const listener of emitListeners) {
      listener(emitted);
    }
    return;
  }

  if (action.actionType === "copy" && action.copyText) {
    if (approved) {
      void (async () => {
        try {
          await Clipboard.write({ text: action.copyText! });
        } catch {
          // headless fallback
        }
      })();
      lastExtensionActionCopy.set({
        pluginId: event.pluginId,
        slot: canonicalSlot,
        actionId: action.id,
        copyText: action.copyText,
        approved,
        copiedAt: new Date().toISOString(),
      });
      pushToast({
        title: resolvedLocale() === "zh-CN" ? "已复制到剪贴板" : "Copied to clipboard",
        severity: "success",
      });
    }
    return;
  }

  if (action.actionType === "navigate" && action.route && VALID_ROUTES.has(action.route as WorkbenchRoute)) {
    navigate(action.route as WorkbenchRoute);
    return;
  }

  if (action.actionType === "command" && action.command) {
    if (action.command === "command_palette") {
      commandPaletteOpen.set(true);
    } else if (action.command === "toggle_inspector") {
      toggleInspector();
    } else {
      pushToast({ title: action.label, description: action.command, severity: "neutral" });
    }
  }
}

/**
 * Dispatches a declarative extension action with L1 HITL gating (`requiresApproval`)
 * and typed `emit` event delivery.
 */
export function handleExtensionSlotAction(event: ExtensionSlotActionEvent): void {
  if (event.action.requiresApproval) {
    approvalSeq += 1;
    const canonicalSlot = normalizeExtensionSlotId(event.slot) ?? "context_action";
    const request: ExtensionApprovalRequest = {
      id: `ext-hitl-${approvalSeq}`,
      pluginId: event.pluginId,
      slot: canonicalSlot,
      event,
      requestedAt: new Date().toISOString(),
      status: "pending",
    };
    pendingExtensionApproval.set(request);
    if (customApprovalHandler) {
      customApprovalHandler(request);
    } else {
      pushToast({
        title: t("common.pendingApproval"),
        description: `${event.pluginId}: ${event.action.label}`,
        severity: "warning",
      });
    }
    return;
  }

  executeExtensionSlotAction(event, false);
}
