/**
 * Regression tests for Wave 2 Slice 1c `store.ts` decomposition:
 * - Verifies 100% barrel re-export identity for `extensionSlots` and `edgeBus`.
 * - Verifies declarative extension slot building and EdgeEvent core + wildcard fan-out.
 */
import { describe, expect, test } from "nsh/test";
import * as barrel from "../store";
import * as edgeBusMod from "./edgeBus";
import * as extensionSlotsMod from "./extensionSlots";

describe("store Wave 2 Slice 1c modular decomposition", () => {
  test("barrel re-exports preserve exact identity for extensionSlots and edgeBus", () => {
    expect(barrel.extensionSlotContributions).toBe(extensionSlotsMod.extensionSlotContributions);
    expect(barrel.buildExtensionSlotContributions).toBe(
      extensionSlotsMod.buildExtensionSlotContributions,
    );
    expect(barrel.syncExtensionSlotContributions).toBe(
      extensionSlotsMod.syncExtensionSlotContributions,
    );
    expect(barrel.setExtensionSlotContributions).toBe(
      extensionSlotsMod.setExtensionSlotContributions,
    );
    expect(barrel.handleExtensionSlotAction).toBe(extensionSlotsMod.handleExtensionSlotAction);

    expect(barrel.subscribeEdgeEvent).toBe(edgeBusMod.subscribeEdgeEvent);
    expect(barrel.dispatchEdgeEvent).toBe(edgeBusMod.dispatchEdgeEvent);
    expect(barrel.reconnectSystemEventsNow).toBe(edgeBusMod.reconnectSystemEventsNow);
    expect(barrel.resyncBootstrapInBackground).toBe(edgeBusMod.resyncBootstrapInBackground);
  });

  test("extensionSlots builds declarative nodes and edgeBus fans out core + wildcard events", () => {
    const slots = barrel.buildExtensionSlotContributions([
      {
        id: "ext.demo",
        name: "Demo Ext",
        driver: "sidecar",
        grade: "official",
        enabled: true,
        status: "connected",
        ui_slots: ["command_palette", "sidebar_panel", "invalid_slot"],
      } as never,
    ]);
    expect(slots.length).toBe(2);
    expect(slots[0].slot).toBe("command_palette");
    expect(slots[1].slot).toBe("sidebar_panel");

    let exactCount = 0;
    let wildcardCount = 0;
    const unsubExact = barrel.subscribeEdgeEvent("audio.status", () => {
      exactCount += 1;
    });
    const unsubWild = barrel.subscribeEdgeEvent("*", () => {
      wildcardCount += 1;
    });
    barrel.dispatchEdgeEvent({
      event_type: "audio.status",
      payload: { recording: true, durationSec: 42 },
    } as never);
    unsubExact();
    unsubWild();

    expect(barrel.activeRecording()).toBe(true);
    expect(barrel.recordingSeconds()).toBe(42);
    expect(exactCount).toBe(1);
    expect(wildcardCount).toBe(1);
    barrel.activeRecording.set(false);
    barrel.recordingSeconds.set(0);
  });
});
