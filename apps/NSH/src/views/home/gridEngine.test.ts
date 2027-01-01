/**
 * Unit tests for `gridEngine.ts`, `templates.ts`, and `defaults.ts` upgrades:
 * - `previewMoveGrid` smart swap vs. smooth push-aside reflow (immutable)
 * - `compactGridLayout` horizontal + vertical hole elimination
 * - `nudgeWidget` 4-way directional nudging & boundary constraints
 * - All 3 `HOME_TEMPLATES` zero-overlap & responsive validity
 * - `builtin.checklist` (`allow_add: true` + custom items) & `builtin.quick_capture`
 */
import { describe, expect, test } from "nsh/test";
import type { CanvasWidgetItem } from "../../lib/types";
import {
  createDefaultHomeLayout,
  getBuiltinWidgetSources,
  resolveWidgetsLocally,
} from "./defaults";
import {
  compactGridLayout,
  computeGridRows,
  nudgeWidget,
  packGrid,
  previewMoveGrid,
  sizeToSpan,
} from "./gridEngine";
import {
  buildHomeTemplateLayout,
  getHomeTemplates,
  HOME_TEMPLATES,
  type HomeTemplateId,
} from "./templates";

function assertZeroOverlapAndInBounds(widgets: readonly CanvasWidgetItem[], columns: number): void {
  const occupied = new Set<string>();
  for (const w of widgets) {
    const span = sizeToSpan(w.size, columns);
    expect(w.x >= 0 && w.x + span.w <= columns).toBe(true);
    expect(w.y >= 0).toBe(true);
    for (let dy = 0; dy < span.h; dy += 1) {
      for (let dx = 0; dx < span.w; dx += 1) {
        const cell = `${w.x + dx},${w.y + dy}`;
        expect(occupied.has(cell)).toBe(false);
        occupied.add(cell);
      }
    }
  }
}

describe("gridEngine.previewMoveGrid", () => {
  test("swaps same-sized widgets cleanly without disturbing sibling cards or mutating input", () => {
    const initial: CanvasWidgetItem[] = [
      { id: "a", source_id: "s1", size: "1x1", x: 0, y: 0 },
      { id: "b", source_id: "s2", size: "1x1", x: 1, y: 0 },
      { id: "c", source_id: "s3", size: "2x1", x: 2, y: 0 },
      { id: "d", source_id: "s4", size: "1x1", x: 0, y: 1 },
    ];
    const snapshot = JSON.stringify(initial);

    const preview = previewMoveGrid(initial, "a", 1, 0, 4);

    // Input array must remain untouched
    expect(JSON.stringify(initial)).toBe(snapshot);
    assertZeroOverlapAndInBounds(preview, 4);

    // Exact swap between a and b; c and d remain completely stationary
    expect(preview.find((w) => w.id === "a")).toMatchObject({ x: 1, y: 0 });
    expect(preview.find((w) => w.id === "b")).toMatchObject({ x: 0, y: 0 });
    expect(preview.find((w) => w.id === "c")).toMatchObject({ x: 2, y: 0 });
    expect(preview.find((w) => w.id === "d")).toMatchObject({ x: 0, y: 1 });
  });

  test("swaps adjacent single collider when center overlaps and swap fits without collision", () => {
    const initial: CanvasWidgetItem[] = [
      { id: "wide", source_id: "s1", size: "2x1", x: 0, y: 0 },
      { id: "tall", source_id: "s2", size: "1x1", x: 2, y: 0 },
    ];

    const preview = previewMoveGrid(initial, "wide", 1, 0, 4);
    assertZeroOverlapAndInBounds(preview, 4);
    expect(preview.find((w) => w.id === "wide")).toMatchObject({ x: 1, y: 0 });
    expect(preview.find((w) => w.id === "tall")).toMatchObject({ x: 0, y: 0 });
  });

  test("smoothly pushes aside and compacts when overlapping multiple cards", () => {
    const initial: CanvasWidgetItem[] = [
      { id: "a", source_id: "s1", size: "1x1", x: 0, y: 0 },
      { id: "b", source_id: "s2", size: "1x1", x: 1, y: 0 },
      { id: "c", source_id: "s3", size: "2x1", x: 2, y: 0 },
      { id: "wide", source_id: "s4", size: "2x1", x: 0, y: 1 },
    ];

    // Dragging 2x1 `wide` onto (0, 0) collides with both `a` and `b`
    const preview = previewMoveGrid(initial, "wide", 0, 0, 4);
    assertZeroOverlapAndInBounds(preview, 4);
    expect(preview.find((w) => w.id === "wide")).toMatchObject({ x: 0, y: 0 });
    expect(preview.length).toBe(4);
  });

  test("returns a shallow copy when widgetId is unknown", () => {
    const initial: CanvasWidgetItem[] = [{ id: "a", source_id: "s1", size: "1x1", x: 0, y: 0 }];
    const preview = previewMoveGrid(initial, "missing", 2, 0, 4);
    expect(preview).toEqual(initial);
    expect(preview).not.toBe(initial);
  });
});

describe("gridEngine.compactGridLayout", () => {
  test("eliminates both horizontal and vertical holes in visual reading order without mutating input", () => {
    const sparse: CanvasWidgetItem[] = [
      { id: "a", source_id: "s1", size: "1x1", x: 0, y: 0 },
      { id: "b", source_id: "s2", size: "1x1", x: 3, y: 0 },
      { id: "c", source_id: "s3", size: "1x1", x: 2, y: 3 },
      { id: "d", source_id: "s4", size: "1x1", x: 0, y: 5 },
    ];
    const snapshot = JSON.stringify(sparse);

    const compacted = compactGridLayout(sparse, 4);
    expect(JSON.stringify(sparse)).toBe(snapshot);
    assertZeroOverlapAndInBounds(compacted, 4);

    // All 4 1x1 cards should pack tightly into Row 0 (cols 0..3)
    expect(computeGridRows(compacted, 4)).toBe(1);
    expect(compacted.map((w) => ({ id: w.id, x: w.x, y: w.y }))).toEqual([
      { id: "a", x: 0, y: 0 },
      { id: "b", x: 1, y: 0 },
      { id: "c", x: 2, y: 0 },
      { id: "d", x: 3, y: 0 },
    ]);
  });

  test("packs mixed-size cards tightly into upper holes", () => {
    const sparse: CanvasWidgetItem[] = [
      { id: "w2", source_id: "s1", size: "2x1", x: 0, y: 0 },
      { id: "w1", source_id: "s2", size: "1x1", x: 0, y: 2 },
      { id: "w3", source_id: "s3", size: "1x1", x: 3, y: 4 },
    ];

    const compacted = compactGridLayout(sparse, 4);
    assertZeroOverlapAndInBounds(compacted, 4);
    expect(computeGridRows(compacted, 4)).toBe(1);
    expect(compacted.find((w) => w.id === "w1")).toMatchObject({ x: 2, y: 0 });
    expect(compacted.find((w) => w.id === "w3")).toMatchObject({ x: 3, y: 0 });
  });
});

describe("gridEngine.nudgeWidget", () => {
  test("nudges in all 4 directions and enforces left/right/top grid boundaries", () => {
    const base: CanvasWidgetItem[] = [
      { id: "a", source_id: "s1", size: "1x1", x: 0, y: 0 },
      { id: "b", source_id: "s2", size: "1x1", x: 1, y: 0 },
      { id: "c", source_id: "s3", size: "2x1", x: 2, y: 0 },
      { id: "d", source_id: "s4", size: "1x1", x: 0, y: 1 },
    ];

    // Left boundary: x=0 stays at x=0
    const leftBlocked = nudgeWidget(base, "a", "left", 4);
    expect(leftBlocked.find((w) => w.id === "a")).toMatchObject({ x: 0, y: 0 });
    assertZeroOverlapAndInBounds(leftBlocked, 4);

    // Top boundary: y=0 stays at y=0
    const upBlocked = nudgeWidget(base, "a", "up", 4);
    expect(upBlocked.find((w) => w.id === "a")).toMatchObject({ x: 0, y: 0 });
    assertZeroOverlapAndInBounds(upBlocked, 4);

    // Right boundary: 2x1 at x=2 (2 + 2 === 4) stays at x=2
    const rightBlocked = nudgeWidget(base, "c", "right", 4);
    expect(rightBlocked.find((w) => w.id === "c")).toMatchObject({ x: 2, y: 0 });
    assertZeroOverlapAndInBounds(rightBlocked, 4);

    // Nudge right swaps `a` with `b`
    const movedRight = nudgeWidget(base, "a", "right", 4);
    expect(movedRight.find((w) => w.id === "a")).toMatchObject({ x: 1, y: 0 });
    expect(movedRight.find((w) => w.id === "b")).toMatchObject({ x: 0, y: 0 });
    assertZeroOverlapAndInBounds(movedRight, 4);

    // Nudge down swaps `a` with `d`
    const movedDown = nudgeWidget(base, "a", "down", 4);
    expect(movedDown.find((w) => w.id === "a")).toMatchObject({ x: 0, y: 1 });
    expect(movedDown.find((w) => w.id === "d")).toMatchObject({ x: 0, y: 0 });
    assertZeroOverlapAndInBounds(movedDown, 4);

    // Nudge up moves `d` back to (0, 0) swapping with `a`
    const movedUp = nudgeWidget(base, "d", "up", 4);
    expect(movedUp.find((w) => w.id === "d")).toMatchObject({ x: 0, y: 0 });
    expect(movedUp.find((w) => w.id === "a")).toMatchObject({ x: 0, y: 1 });
    assertZeroOverlapAndInBounds(movedUp, 4);

    // Nudge left moves `b` from (1, 0) to (0, 0)
    const movedLeft = nudgeWidget(base, "b", "left", 4);
    expect(movedLeft.find((w) => w.id === "b")).toMatchObject({ x: 0, y: 0 });
    expect(movedLeft.find((w) => w.id === "a")).toMatchObject({ x: 1, y: 0 });
    assertZeroOverlapAndInBounds(movedLeft, 4);
  });
});

describe("HOME_TEMPLATES & defaults.ts integration", () => {
  test("exposes 3 domain-agnostic templates with zero overlap across 4/2/1 columns", () => {
    const templates = getHomeTemplates();
    expect(templates).toBe(HOME_TEMPLATES);
    expect(templates.map((item) => item.id)).toEqual(["overview", "focus", "knowledge"]);

    for (const preset of templates) {
      expect(preset.titleZh.length).toBeGreaterThan(0);
      expect(preset.titleEn.length).toBeGreaterThan(0);
      expect(preset.descZh.length).toBeGreaterThan(0);
      expect(preset.descEn.length).toBeGreaterThan(0);
      expect(preset.icon.length).toBeGreaterThan(0);

      const layout = buildHomeTemplateLayout(preset.id as HomeTemplateId);
      expect(layout.version).toBe(1);
      expect(layout.columns).toBe(4);
      expect(layout.widgets.length).toBeGreaterThanOrEqual(4);

      // Zero overlap & in bounds on native 4-col desktop grid
      assertZeroOverlapAndInBounds(layout.widgets, 4);

      // Also packs cleanly on 2-col and 1-col responsive breakpoints
      assertZeroOverlapAndInBounds(packGrid(layout.widgets, 2), 2);
      assertZeroOverlapAndInBounds(packGrid(layout.widgets, 1), 1);
    }
  });

  test("focus template has 4 high-signal cards and knowledge template covers docs/tables/memory/actions/stats", () => {
    const focus = buildHomeTemplateLayout("focus");
    expect(focus.widgets.length).toBe(4);
    const checklist = focus.widgets.find((w) => w.source_id === "builtin.checklist");
    expect(checklist?.config?.allow_add).toBe(true);
    const countdown = focus.widgets.find((w) => w.source_id === "builtin.countdown");
    expect(countdown?.appearance?.surface).toBe("inverted");
    expect(focus.widgets.some((w) => w.source_id === "core.calendar.calendar_schedule")).toBe(true);
    expect(focus.widgets.some((w) => w.source_id === "builtin.approvals")).toBe(true);

    const knowledge = buildHomeTemplateLayout("knowledge");
    const kbSources = knowledge.widgets.map((w) => w.source_id);
    expect(kbSources).toContain("builtin.recent_docs");
    expect(kbSources).toContain("builtin.tables_overview");
    expect(kbSources).toContain("core.memory.pinned_memories");
    expect(kbSources).toContain("builtin.quick_actions");
    expect(kbSources).toContain("builtin.workspace_stats");

    // Default home layout aligns with overview template
    const defaultLayout = createDefaultHomeLayout();
    const overviewLayout = buildHomeTemplateLayout("overview");
    expect(defaultLayout.widgets.map((w) => w.id)).toEqual(overviewLayout.widgets.map((w) => w.id));
  });

  test("builtin.checklist enables allow_add with custom items and builtin.quick_capture resolves to quick_input", () => {
    const sources = getBuiltinWidgetSources([]);
    expect(sources.builtins.some((s) => s.source_id === "builtin.quick_capture")).toBe(true);

    const widgets: CanvasWidgetItem[] = [
      {
        id: "w-chk",
        source_id: "builtin.checklist",
        size: "1x1",
        x: 0,
        y: 0,
        config: {
          items: [
            { id: "i1", label: "Review ADR-0004", checked: false },
            { id: "i2", label: "Run nsh test", checked: true },
          ],
        },
      },
      {
        id: "w-cap",
        source_id: "builtin.quick_capture",
        size: "2x1",
        x: 1,
        y: 0,
        config: {
          placeholder: "记录灵感...",
          submit_command: "quick_capture",
        },
      },
    ];

    const resolved = resolveWidgetsLocally(widgets, {
      spaceId: "default",
      docs: [],
      tables: [],
      conversations: [],
      approvals: [],
    });

    const chkSpec = resolved["w-chk"]?.spec;
    expect(chkSpec?.kind).toBe("checklist");
    if (chkSpec?.kind === "checklist") {
      expect(chkSpec.allow_add).toBe(true);
      expect(chkSpec.items.length).toBe(2);
      expect(chkSpec.items[0].label).toBe("Review ADR-0004");
      expect(chkSpec.items[1].checked).toBe(true);
    }

    const capSpec = resolved["w-cap"]?.spec;
    expect(capSpec?.kind).toBe("quick_input");
    if (capSpec?.kind === "quick_input") {
      expect(capSpec.placeholder).toBe("记录灵感...");
      expect(capSpec.submit_command).toBe("quick_capture");
    }
  });
});
