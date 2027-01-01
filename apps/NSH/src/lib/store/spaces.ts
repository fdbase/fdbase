/**
 * Active workspace space switching and creation (restarts SSE, resyncs approvals & extension slots).
 */
import { Storage } from "nsh";
import { apiClient } from "../api";
import { nativeBridge } from "../native";
import type { SpaceItem } from "../types";
import { activeSpaceId, spaces } from "./authServer";
import { restartSystemEventStream } from "./edgeBus";
import { syncExtensionSlotContributions } from "./extensionSlots";
import { bumpNavigationGeneration, triggerDataRefresh } from "./navigation";
import { syncPendingApprovals } from "./notification";
import { PREF_SPACE } from "./types";

export function selectSpace(spaceId: string): void {
  bumpNavigationGeneration();
  activeSpaceId.set(spaceId);
  void Storage.setItem(PREF_SPACE, spaceId).catch(() => undefined);
  void nativeBridge.appStatePatch({ activeSpaceId: spaceId }).catch(() => undefined);
  restartSystemEventStream(spaceId);
  void syncPendingApprovals(spaceId);
  void syncExtensionSlotContributions(spaceId);
  triggerDataRefresh();
}

export async function createSpace(name: string): Promise<SpaceItem | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const created = await apiClient.createSpace({ name: trimmed });
  spaces.update((list) => (list.some((s) => s.id === created.id) ? list : [...list, created]));
  selectSpace(created.id);
  return created;
}
