/**
 * Headless `nsh/test` suite covering all 4 cross-module Side Pane renderers:
 * - `CalendarEventSidePane` (empty, loading, error+retry, populated, linked URI, open in calendar)
 * - `MeetingSidePane` (empty, loading, error+retry, populated, collapsible transcript, open in meetings)
 * - `WorkflowRunSidePane` (empty, loading, error+retry, populated, step expand, open in workflows)
 * - `WorkspaceNodeSidePane` (empty, loading, error+retry, doc markdown & table inline row filter)
 */
import { describe, expect, open, test } from "nsh/test";

describe("Cross-module Side Pane renderers headless UI", () => {
  test("CalendarEventSidePane handles empty, loading, error+retry, populated details, linked URI, and Open in Calendar", async () => {
    const app = await open("./SidePanePanesTestHarness.tsx", {
      width: 1000,
      height: 760,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:sidepane-panes-harness");

    // Empty
    await app.waitFor("id:sidepane-calendar-event-empty");

    // Loading
    await app.press("id:state-loading");
    await app.waitFor("id:sidepane-calendar-event-loading");

    // Error -> Retry -> Populated
    await app.press("id:state-empty");
    await app.press("id:state-error");
    await app.waitFor("id:sidepane-calendar-event-error");
    expect(app.texts().join(" ")).toContain("Simulated fetch failure");

    await app.press("id:sidepane-calendar-event-retry");
    await app.waitFor("id:sidepane-calendar-event-content");
    const texts = app.texts().join(" ");
    expect(texts).toContain("Q2 Architecture Sync");
    expect(texts).toContain("每周重复");
    expect(texts).toContain("Room 402 / Online");
    expect(texts).toContain("Alice");
    expect(texts).toContain("Bob");

    await app.press("id:sidepane-calendar-event-linked-0");
    await app.waitUntil(() => app.texts().includes("log:linked:fdb://page/roadmap-q2"));

    await app.press("id:sidepane-calendar-event-open-btn");
    await app.waitUntil(() => app.texts().includes("log:open:calendar:evt-1"));
  });

  test("MeetingSidePane handles empty, loading, error+retry, minutes/action items, collapsible transcript, and Open in Meetings", async () => {
    const app = await open("./SidePanePanesTestHarness.tsx", {
      width: 1000,
      height: 760,
      locale: "zh-Hans-CN",
    });
    await app.press("id:pane-meeting");
    await app.waitFor("id:sidepane-meeting-empty");

    await app.press("id:state-loading");
    await app.waitFor("id:sidepane-meeting-loading");

    await app.press("id:state-empty");
    await app.press("id:state-error");
    await app.waitFor("id:sidepane-meeting-error");

    await app.press("id:sidepane-meeting-retry");
    await app.waitFor("id:sidepane-meeting-content");
    const texts = app.texts().join(" ");
    expect(texts).toContain("Weekly Design Review");
    expect(texts).toContain("Finalize Diff empty state");

    // Transcript starts collapsed and toggles cleanly
    expect(app.shows("id:sidepane-meeting-transcript-body")).toBe(false);
    await app.press("id:sidepane-meeting-transcript-toggle");
    await app.waitFor("id:sidepane-meeting-transcript-body");
    expect(app.texts().join(" ")).toContain("remove dead chrome");
    await app.press("id:sidepane-meeting-transcript-toggle");
    expect(app.shows("id:sidepane-meeting-transcript-body")).toBe(false);

    await app.press("id:sidepane-meeting-open-btn");
    await app.waitUntil(() => app.texts().includes("log:open:meeting:mtg-1"));
  });

  test("WorkflowRunSidePane handles empty, loading, error+retry, step timeline expand, output viewer, and Open in Workflows", async () => {
    const app = await open("./SidePanePanesTestHarness.tsx", {
      width: 1000,
      height: 760,
      locale: "zh-Hans-CN",
    });
    await app.press("id:pane-workflow");
    await app.waitFor("id:sidepane-workflow-run-empty");

    await app.press("id:state-loading");
    await app.waitFor("id:sidepane-workflow-run-loading");

    await app.press("id:state-empty");
    await app.press("id:state-error");
    await app.waitFor("id:sidepane-workflow-run-error");

    await app.press("id:sidepane-workflow-run-retry");
    await app.waitFor("id:sidepane-workflow-run-content");
    await app.waitUntil(() => app.texts().join(" ").includes("Morning Digest Sync"));
    expect(app.texts().join(" ")).toContain("Fetch Digest");
    expect(app.shows("id:sidepane-workflow-run-output")).toBe(true);

    // Expand step checkpoint output
    expect(app.shows("id:sidepane-workflow-run-step-detail-fetch_digest")).toBe(false);
    await app.press("id:sidepane-workflow-run-step-fetch_digest");
    await app.waitFor("id:sidepane-workflow-run-step-detail-fetch_digest");
    expect(app.texts().join(" ")).toContain('"rows": 4');

    await app.press("id:sidepane-workflow-run-open-btn");
    await app.waitUntil(() => app.texts().includes("log:open:workflow:run-99"));
  });

  test("WorkspaceNodeSidePane handles empty, loading, error+retry, workspace_doc preview, and workspace_table live filtering", async () => {
    const app = await open("./SidePanePanesTestHarness.tsx", {
      width: 1000,
      height: 760,
      locale: "zh-Hans-CN",
    });

    // 1. workspace_doc
    await app.press("id:pane-doc");
    await app.waitFor("id:sidepane-workspace-node-empty");

    await app.press("id:state-loading");
    await app.waitFor("id:sidepane-workspace-node-loading");

    await app.press("id:state-empty");
    await app.press("id:state-error");
    await app.waitFor("id:sidepane-workspace-node-error");

    await app.press("id:sidepane-workspace-node-retry");
    await app.waitFor("id:sidepane-workspace-node-page");
    expect(app.texts().join(" ")).toContain("Release Checklist");

    await app.press("id:sidepane-workspace-node-open-workspace");
    await app.waitUntil(() => app.texts().includes("log:open:workspace:page:page-1"));

    // 2. workspace_table + inline row filter
    await app.press("id:pane-table");
    await app.waitFor("id:sidepane-workspace-node-empty");
    await app.press("id:state-populated");
    await app.waitFor("id:sidepane-workspace-node-table");
    await app.waitFor("id:sidepane-workspace-node-table-filter-bar");
    expect(app.texts().join(" ")).toContain("Ship Diff Accordion");
    expect(app.texts().join(" ")).toContain("Wire Side Pane");

    await app.type("id:sidepane-workspace-node-table-filter-input", "Bob");
    await app.waitUntil(() => !app.texts().join(" ").includes("Ship Diff Accordion"));
    expect(app.texts().join(" ")).toContain("Wire Side Pane");
    expect(app.texts().join(" ")).toContain("共 1 行");

    await app.press("id:sidepane-workspace-node-open-workspace");
    await app.waitUntil(() => app.texts().includes("log:open:workspace:table:tbl-1"));
  });
});
