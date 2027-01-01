/**
 * SidePanePanesTestHarness — Headless `nsh/test` mount harness exercising all 4
 * cross-module Side Pane renderers across empty, loading, populated, and error+retry states.
 */
import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import type { CalendarEventSummary, MeetingDetail } from "../../lib/types";
import type { WorkflowRunDetail } from "../../api/workflows";
import {
  CalendarEventSidePane,
  MeetingSidePane,
  WorkflowRunSidePane,
  WorkspaceNodeSidePane,
} from "./index";

const SAMPLE_EVENT: CalendarEventSummary = {
  id: "evt-1",
  calendar_id: "cal-1",
  org_id: "org-1",
  space_id: "space-1",
  title: "Q2 Architecture Sync",
  description: "## Agenda\n\n- Review side pane spec\n- Confirm release date",
  location: "Room 402 / Online",
  starts_at: "2026-06-10T02:00:00Z",
  ends_at: "2026-06-10T03:00:00Z",
  all_day: false,
  timezone: "Asia/Shanghai",
  rrule: "FREQ=WEEKLY",
  status: "confirmed",
  attendees: ["Alice", "Bob"],
  linked_uris: ["fdb://page/roadmap-q2"],
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
};

const SAMPLE_MEETING: MeetingDetail = {
  meeting: {
    id: "mtg-1",
    space_id: "space-1",
    title: "Weekly Design Review",
    status: "completed",
    started_at: "2026-06-10T06:00:00Z",
    audio_duration_ms: 1_845_000,
    participants: ["Alice", "Charlie"],
    summary_md: "## Key Decisions\n\n- Adopt single-row 48px tab bar",
  },
  transcript_md: "Alice: Let's ship the side pane.",
  notes_md: "",
  action_items: [
    {
      id: "act-1",
      meeting_id: "mtg-1",
      title: "Finalize Diff empty state",
      assignee_name: "Alice",
      due_at: "2026-06-12",
      priority: "high",
      status: "open",
    },
  ],
  segments: [
    {
      id: "seg-1",
      meeting_id: "mtg-1",
      seq: 1,
      start_ms: 12_000,
      end_ms: 18_000,
      channel: "mic",
      speaker_label: "Alice",
      text: "We should remove dead chrome from empty diff panes.",
    },
  ],
};

const SAMPLE_RUN: WorkflowRunDetail = {
  run: {
    id: "run-99",
    workflow_id: "wf-9",
    org_id: "org-1",
    space_id: "space-1",
    trigger_kind: "schedule",
    status: "succeeded",
    workflow_version: 3,
    input_json: { target: "daily" },
    output_json: { published: true, count: 4 },
    started_at: "2026-06-10T01:00:00Z",
    finished_at: "2026-06-10T01:00:04Z",
  },
  steps: [
    {
      id: "sr-1",
      run_id: "run-99",
      step_key: "fetch_digest",
      step_name: "Fetch Digest",
      kind: "tool_call",
      step_order: 1,
      status: "succeeded",
      attempt_count: 1,
      input_json: { limit: 10 },
      output_json: { rows: 4 },
      started_at: "2026-06-10T01:00:00Z",
      finished_at: "2026-06-10T01:00:02Z",
    },
  ],
};

function SidePanePanesTestHarness() {
  const pane = signal<"calendar" | "meeting" | "workflow" | "workspace_doc" | "workspace_table">("calendar");
  const mode = signal<"empty" | "loading" | "error" | "populated">("empty");
  const lastLog = signal("ready");

  let failOnce = false;
  let pendingResolve: (() => void) | null = null;

  const waitOrRun = async <T,>(factory: () => T): Promise<T> => {
    if (mode() === "loading") {
      await new Promise<void>((resolve) => { pendingResolve = resolve; });
    }
    if (failOnce) {
      failOnce = false;
      throw new Error("Simulated fetch failure");
    }
    return factory();
  };

  apiClient.getCalendarEvent = async () => waitOrRun(() => SAMPLE_EVENT);
  apiClient.getMeeting = async () => waitOrRun(() => SAMPLE_MEETING);
  apiClient.get = (async <T,>(path: string): Promise<T> => {
    if (path.includes("/workflows/runs/")) return waitOrRun(() => SAMPLE_RUN as unknown as T);
    if (path.includes("/workflows/")) {
      return { id: "wf-9", name: "Morning Digest Sync" } as unknown as T;
    }
    return {} as T;
  }) as typeof apiClient.get;
  apiClient.getKbNode = async () =>
    waitOrRun(() => ({
      id: "page-1",
      space_id: "space-1",
      title: "Release Checklist",
      kind: "page" as const,
      content_markdown: "# Release Checklist\n\nAll gates passing.",
      updated_at: "2026-06-10T00:00:00Z",
    }));
  apiClient.getTable = async () =>
    waitOrRun(() => ({
      id: "tbl-1",
      space_id: "space-1",
      name: "Sprint Tasks",
      description: "Active sprint tracker",
      fields: [
        { key: "title", name: "Task", type: "text" as const },
        { key: "owner", name: "Owner", type: "text" as const },
      ],
      views: [],
      updated_at: "2026-06-10T00:00:00Z",
    }));
  apiClient.listTableRecords = async () => ({
    records: [
      { id: "r1", table_id: "tbl-1", cells: { title: "Ship Diff Accordion", owner: "Alice" }, updated_at: "2026-06-10T00:00:00Z" },
      { id: "r2", table_id: "tbl-1", cells: { title: "Wire Side Pane", owner: "Bob" }, updated_at: "2026-06-10T00:00:00Z" },
    ],
    total: 2,
  });

  const setScenario = (next: "empty" | "loading" | "error" | "populated") => {
    if (pendingResolve) { const fn = pendingResolve; pendingResolve = null; fn(); }
    failOnce = next === "error";
    mode.set(next);
  };

  const activeId = (id: string) => (mode() === "empty" ? null : `${id}`);

  return (
    <View testID="sidepane-panes-harness" class="flex-1 bg-background flex-col p-3 gap-2">
      <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2 shrink-0 flex-wrap">
        <View class="flex-row items-center gap-1">
          <Button testID="pane-calendar" onPress={() => { setScenario("empty"); pane.set("calendar"); }} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Cal</Text></Button>
          <Button testID="pane-meeting" onPress={() => { setScenario("empty"); pane.set("meeting"); }} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Mtg</Text></Button>
          <Button testID="pane-workflow" onPress={() => { setScenario("empty"); pane.set("workflow"); }} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Wf</Text></Button>
          <Button testID="pane-doc" onPress={() => { setScenario("empty"); pane.set("workspace_doc"); }} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Doc</Text></Button>
          <Button testID="pane-table" onPress={() => { setScenario("empty"); pane.set("workspace_table"); }} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Tbl</Text></Button>
        </View>
        <View class="flex-row items-center gap-1">
          <Button testID="state-empty" onPress={() => setScenario("empty")} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Empty</Text></Button>
          <Button testID="state-loading" onPress={() => setScenario("loading")} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Loading</Text></Button>
          <Button testID="state-error" onPress={() => setScenario("error")} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Error</Text></Button>
          <Button testID="state-populated" onPress={() => setScenario("populated")} class="px-2 py-1 rounded-md bg-tint-field"><Text class="text-xs text-foreground">Populated</Text></Button>
        </View>
        <Text testID="harness-log" class="text-xs font-mono text-ink-secondary">{`log:${lastLog()}`}</Text>
      </View>

      <View class="flex-1 min-h-0">
        <If when={pane() === "calendar"}>
          <CalendarEventSidePane
            eventId={activeId("evt-1")}
            onOpenInCalendar={(ev) => lastLog.set(`open:calendar:${ev.id}`)}
            onOpenLinkedUri={(uri) => lastLog.set(`linked:${uri}`)}
          />
        </If>
        <If when={pane() === "meeting"}>
          <MeetingSidePane
            meetingId={activeId("mtg-1")}
            onOpenInMeetings={(d) => lastLog.set(`open:meeting:${d.meeting.id}`)}
          />
        </If>
        <If when={pane() === "workflow"}>
          <WorkflowRunSidePane
            runId={activeId("run-99")}
            onOpenInWorkflows={(d) => lastLog.set(`open:workflow:${d.run.id}`)}
          />
        </If>
        <If when={pane() === "workspace_doc"}>
          <WorkspaceNodeSidePane
            kind="workspace_doc"
            targetId={activeId("page-1")}
            onOpenInWorkspace={(a) => lastLog.set(`open:workspace:${a.kind}:${a.id}`)}
          />
        </If>
        <If when={pane() === "workspace_table"}>
          <WorkspaceNodeSidePane
            kind="workspace_table"
            targetId={activeId("tbl-1")}
            onOpenInWorkspace={(a) => lastLog.set(`open:workspace:${a.kind}:${a.id}`)}
          />
        </If>
      </View>
    </View>
  );
}

mount(SidePanePanesTestHarness);
