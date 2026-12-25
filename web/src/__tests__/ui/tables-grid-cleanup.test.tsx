import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TablesGrid } from "@/components/tables/TablesGrid";
import { I18nProvider } from "@/lib/i18n";
import type { TableField, TableRecord } from "@/types";

const TRACKED_EVENTS = new Set(["pointermove", "pointerup", "pointercancel"]);

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const SAMPLE_FIELDS: TableField[] = [
  {
    id: "fld-1",
    table_id: "tbl-1",
    field_key: "title",
    name: "Deal Name",
    type: "text",
    options: {},
    sensitive: false,
    position: 0,
  },
  {
    id: "fld-2",
    table_id: "tbl-1",
    field_key: "amount",
    name: "Amount",
    type: "number",
    options: {},
    sensitive: false,
    position: 1,
  },
];

const SAMPLE_RECORDS: TableRecord[] = [
  {
    id: "rec-1",
    table_id: "tbl-1",
    auto_number: 1,
    data: { title: "Acme Corp Renewal", amount: 42000 },
    data_version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

describe("TablesGrid column resize window listener lifecycle", () => {
  it("removes all window pointer listeners when unmounted mid-drag without leaking", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const activeListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    for (const type of TRACKED_EVENTS) {
      activeListeners.set(type, new Set());
    }

    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);

    vi.spyOn(window, "addEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (TRACKED_EVENTS.has(type)) {
          activeListeners.get(type)?.add(listener);
        }
        origAdd(type, listener, options);
      },
    );

    vi.spyOn(window, "removeEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions,
      ) => {
        if (TRACKED_EVENTS.has(type)) {
          activeListeners.get(type)?.delete(listener);
        }
        origRemove(type, listener, options);
      },
    );

    const onChangeColumnWidth = vi.fn();

    const { unmount } = render(
      <I18nProvider>
        <TablesGrid
          fields={SAMPLE_FIELDS}
          records={SAMPLE_RECORDS}
          anomalyFilter="all"
          sortState={null}
          selectedRowIds={new Set()}
          savingCellKey={null}
          onChangeSort={vi.fn()}
          onChangeColumnWidth={onChangeColumnWidth}
          onToggleSelectRow={vi.fn()}
          onToggleSelectAll={vi.fn()}
          onCommitCell={vi.fn(async () => true)}
          onToggleCheckbox={vi.fn(async () => {})}
          onOpenRecordDetail={vi.fn()}
          onOpenSourceInspector={vi.fn()}
          onOpenDiffSheetForException={vi.fn()}
          onEditField={vi.fn()}
          onDeleteField={vi.fn()}
          onResetAnomalyFilter={vi.fn()}
          onQuickAddRow={vi.fn()}
        />
      </I18nProvider>,
    );

    const resizeHandles = await screen.findAllByRole("separator");
    expect(resizeHandles.length).toBeGreaterThan(0);

    // Begin column resize drag
    fireEvent.pointerDown(resizeHandles[0], { clientX: 120 });

    expect(activeListeners.get("pointermove")?.size).toBe(1);
    expect(activeListeners.get("pointerup")?.size).toBe(1);
    expect(activeListeners.get("pointercancel")?.size).toBe(1);

    // Move pointer mid-drag
    fireEvent(window, new MouseEvent("pointermove", { clientX: 180 }));

    // Unmount mid-drag without ever releasing the pointer
    unmount();

    expect(activeListeners.get("pointermove")?.size).toBe(0);
    expect(activeListeners.get("pointerup")?.size).toBe(0);
    expect(activeListeners.get("pointercancel")?.size).toBe(0);

    // Subsequent window events after unmount must not trigger callbacks or throw
    fireEvent(window, new MouseEvent("pointermove", { clientX: 240 }));
    fireEvent(window, new MouseEvent("pointerup"));
    expect(onChangeColumnWidth).not.toHaveBeenCalled();
  });
});
