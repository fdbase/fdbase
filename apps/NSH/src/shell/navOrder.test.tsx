import { describe, expect, test } from "nsh/test";
import { getRouteShortcutCombo, getRouteShortcutLabel } from "../lib/shortcuts";
import {
  DEFAULT_PRIMARY_NAV_ORDER,
  isCustomNavOrder,
  movePrimaryNavRoute,
  primaryNavOrder,
  reorderNavList,
  reorderVisibleWithinFullOrder,
  resetPrimaryNavOrder,
  restorePrimaryNavOrder,
  sanitizePrimaryNavOrder,
  setPrimaryNavOrder,
} from "../lib/store";
import { computeMagneticTargetIdx } from "./sidebarDrag";

describe("NSH sidebar magnetic nav order", () => {
  test("sanitizePrimaryNavOrder drops invalid/duplicate routes and appends missing defaults", () => {
    const cleaned = sanitizePrimaryNavOrder([
      "workspace",
      "invalid-route",
      "workspace",
      "agent",
      123,
    ]);
    expect(cleaned).toEqual([
      "workspace",
      "agent",
      "home",
      "memory",
      "calendar",
      "meetings",
      "plugins",
    ]);
  });

  test("reorderNavList moves items safely without mutating input", () => {
    const source = ["a", "b", "c", "d"] as const;
    expect(reorderNavList(source, 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(reorderNavList(source, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(reorderNavList(source, -1, 2)).toEqual(["a", "b", "c", "d"]);
    expect(source).toEqual(["a", "b", "c", "d"]);
  });

  test("reorderVisibleWithinFullOrder preserves hidden plugin route anchors", () => {
    const full = [...DEFAULT_PRIMARY_NAV_ORDER];
    // Simulate calendar disabled/hidden
    const visible = full.filter((r) => r !== "calendar");
    const next = reorderVisibleWithinFullOrder(full, visible, "meetings", 1);
    expect(next.indexOf("calendar")).toBe(full.indexOf("calendar"));
    expect(next.filter((r) => r !== "calendar")).toEqual([
      "agent",
      "meetings",
      "home",
      "workspace",
      "memory",
      "plugins",
    ]);
  });

  test("computeMagneticTargetIdx clamps smoothly across slot midpoints", () => {
    expect(computeMagneticTargetIdx(2, 0, 40, 7)).toBe(2);
    expect(computeMagneticTargetIdx(2, -19, 40, 7)).toBe(2);
    expect(computeMagneticTargetIdx(2, -21, 40, 7)).toBe(1);
    expect(computeMagneticTargetIdx(2, -500, 40, 7)).toBe(0);
    expect(computeMagneticTargetIdx(2, 500, 40, 7)).toBe(6);
  });

  test("shortcuts follow active custom visual order and reset restores defaults", () => {
    resetPrimaryNavOrder();
    expect(isCustomNavOrder()).toBe(false);
    expect(getRouteShortcutCombo("agent")).toBe("mod+1");
    expect(getRouteShortcutCombo("workspace")).toBe("mod+3");

    movePrimaryNavRoute("workspace", 0, [...primaryNavOrder()]);
    expect(isCustomNavOrder()).toBe(true);
    expect(primaryNavOrder()[0]).toBe("workspace");
    expect(getRouteShortcutCombo("workspace")).toBe("mod+1");
    expect(getRouteShortcutCombo("pages")).toBe("mod+1");
    expect(getRouteShortcutCombo("agent")).toBe("mod+2");
    expect(getRouteShortcutLabel("workspace")).toBeTruthy();

    restorePrimaryNavOrder(JSON.stringify(["meetings", "agent"]));
    expect(primaryNavOrder()[0]).toBe("meetings");
    expect(primaryNavOrder()[1]).toBe("agent");

    resetPrimaryNavOrder();
    expect(isCustomNavOrder()).toBe(false);
    expect(primaryNavOrder()).toEqual([...DEFAULT_PRIMARY_NAV_ORDER]);
  });

  test("setPrimaryNavOrder ignores no-op writes", () => {
    resetPrimaryNavOrder();
    setPrimaryNavOrder([...DEFAULT_PRIMARY_NAV_ORDER], false);
    expect(isCustomNavOrder()).toBe(false);
  });
});
