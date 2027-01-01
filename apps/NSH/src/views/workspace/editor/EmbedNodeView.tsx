/**
 * EmbedNodeView (W25 & W26) — Live native embed card for `fdb-embed` code blocks inside documents:
 * - `kind: "table"`: interactive mini table card (switch saved view, quick search/filter, toggle checkbox, open full)
 * - `kind: "file"`: dual-sided File card (toggle between Original Preview & Refinery Structured Summary)
 * - `kind: "calendar"` / `"meeting"`: compact event/meeting card
 * - Graceful lock/disabled fallback card when `pluginEnabled === false` or `unauthorized === true`
 */
import { effect, Image, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { G2, MOTION, ToneButton, ToneIcon } from "../../../ui";
import { isImageMime, type ParsedFdbEmbedKind } from "./editorHelpers";
import { editorCopy, formatEditorText } from "./editorI18n";

export type FdbEmbedKind = ParsedFdbEmbedKind;

export interface FdbEmbedSpec {
  kind: FdbEmbedKind;
  id: string;
  spaceId?: string;
  uri?: string;
  view?: string;
  filter?: string;
  title?: string;
  pluginId?: string;
}

export interface EmbedTableSavedView {
  id: string;
  name: string;
  type?: "grid" | "kanban" | "gallery" | "calendar" | "dashboard";
}

export interface EmbedTableColumn {
  key: string;
  name: string;
  fieldType?: "text" | "number" | "select" | "checkbox" | "date";
}

export interface EmbedTableRow {
  id: string;
  title: string;
  checked?: boolean;
  cells: Record<string, string | number | boolean | null | undefined>;
}

export interface EmbedTableData {
  title: string;
  views?: readonly EmbedTableSavedView[];
  activeViewId?: string;
  columns: readonly EmbedTableColumn[];
  rows: readonly EmbedTableRow[];
}

export interface EmbedFileData {
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  previewUrl?: string;
  previewText?: string;
  refinerySummary?: string;
  refineryBullets?: readonly string[];
  refineryTags?: readonly string[];
  updatedAt?: string;
}

export interface EmbedCalendarData {
  title: string;
  startTime: string;
  endTime?: string;
  location?: string;
  attendees?: readonly string[];
  status?: "upcoming" | "live" | "ended";
  summary?: string;
  actionItems?: readonly string[];
}

export interface EmbedNodeViewProps {
  spec: FdbEmbedSpec;
  pluginEnabled?: boolean;
  unauthorized?: boolean;
  disabledReason?: string;
  tableData?: EmbedTableData | null;
  fileData?: EmbedFileData | null;
  calendarData?: EmbedCalendarData | null;
  onOpenFull?: (spec: FdbEmbedSpec) => void;
  onSwitchTableView?: (viewId: string) => void;
  onToggleTableRow?: (rowId: string, nextChecked: boolean) => void;
  onEnablePlugin?: (pluginId: string) => void;
}

function formatByteSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function EmbedNodeView(props: EmbedNodeViewProps): JSX.Element {
  // Interactive mini-table state
  const tableSearch = signal<string>("");
  const activeViewId = signal<string>(
    props.tableData?.activeViewId ?? props.spec.view ?? props.tableData?.views?.[0]?.id ?? "",
  );
  const rowChecks = signal<Record<string, boolean>>({});
  let searchComposing = false;

  // Dual-sided File card state ("preview" | "refinery")
  const fileSide = signal<"preview" | "refinery">("preview");

  effect(() => {
    const incoming = props.tableData?.activeViewId ?? props.spec.view ?? props.tableData?.views?.[0]?.id ?? "";
    if (incoming && !activeViewId()) {
      activeViewId.set(incoming);
    }
  });

  const isLocked = () => props.pluginEnabled === false || props.unauthorized === true;

  const isRowChecked = (row: EmbedTableRow): boolean => {
    const overrides = rowChecks();
    if (Object.prototype.hasOwnProperty.call(overrides, row.id)) {
      return overrides[row.id];
    }
    return Boolean(row.checked);
  };

  const toggleRow = (row: EmbedTableRow) => {
    const next = !isRowChecked(row);
    rowChecks.update((prev) => ({ ...prev, [row.id]: next }));
    props.onToggleTableRow?.(row.id, next);
  };

  const filteredTableRows = (): EmbedTableRow[] => {
    const rows = props.tableData?.rows ?? [];
    const q = tableSearch().trim().toLowerCase();
    if (!q) return [...rows];
    return rows.filter((row) => {
      if (row.title.toLowerCase().includes(q)) return true;
      for (const val of Object.values(row.cells)) {
        if (val !== null && val !== undefined && String(val).toLowerCase().includes(q)) {
          return true;
        }
      }
      return false;
    });
  };

  const calendarStatusLabel = (status: EmbedCalendarData["status"]): string => {
    const copy = editorCopy();
    if (status === "live") return copy.embedCalendarLive;
    if (status === "ended") return copy.embedCalendarEnded;
    return copy.embedCalendarUpcoming;
  };

  return (
    <View
      testID={`embed-node-${props.spec.kind}`}
      style={G2}
      class="rounded-[12px] border border-border bg-surface overflow-hidden flex-col my-2"
    >
      {/* Graceful lock / disabled fallback card */}
      <If when={isLocked()}>
        <View
          testID="embed-node-locked"
          class="p-4 bg-tint-group/60 flex-row items-center justify-between gap-3"
        >
          <View class="flex-row items-start gap-3 flex-1 min-w-0">
            <View class="h-8 w-8 rounded-[8px] bg-background border border-border items-center justify-center shrink-0">
              <ToneIcon name="lock" size={15} class="tint-ink-secondary" />
            </View>
            <View class="flex-col gap-0.5 flex-1 min-w-0">
              <Text class="text-sm font-medium text-foreground">
                {props.unauthorized
                  ? editorCopy().embedLockedUnauthTitle
                  : editorCopy().embedLockedPluginTitle}
              </Text>
              <Text class="text-xs text-ink-secondary">
                {props.disabledReason ||
                  (props.unauthorized
                    ? editorCopy().embedLockedUnauthDesc
                    : editorCopy().embedLockedPluginDesc)}
              </Text>
              <If when={Boolean(props.spec.uri || props.spec.id)}>
                <Text class="text-xs font-mono text-ink-tertiary truncate">
                  {props.spec.uri || `${props.spec.kind}:${props.spec.id}`}
                </Text>
              </If>
            </View>
          </View>

          <If
            when={
              !props.unauthorized &&
              props.pluginEnabled === false &&
              Boolean(props.onEnablePlugin)
            }
          >
            <ToneButton
              label={editorCopy().embedEnablePlugin}
              variant="secondary"
              size="sm"
              testID="embed-enable-plugin-btn"
              onPress={() =>
                props.onEnablePlugin?.(props.spec.pluginId ?? `core.${props.spec.kind}`)
              }
            />
          </If>
        </View>
      </If>

      {/* Active Embed Cards */}
      <If when={!isLocked()}>
        {/* W25: Live Interactive Mini Table Card */}
        <If when={props.spec.kind === "table"}>
          <View class="flex-col" testID="embed-table-card">
            {/* Header */}
            <View class="px-3.5 py-2.5 border-b border-border flex-row items-center justify-between gap-2 bg-background">
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name="table-2" size={14} class="tint-ink-secondary" />
                <Text class="text-sm font-semibold text-foreground truncate">
                  {props.tableData?.title || props.spec.title || props.spec.id || "Table"}
                </Text>
                <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                  {formatEditorText(editorCopy().embedTableRowsCount, {
                    count: String(filteredTableRows().length),
                  })}
                </Text>
              </View>

              <If when={Boolean(props.onOpenFull)}>
                <Button
                  testID="embed-open-full"
                  accessibilityLabel={editorCopy().embedOpenFull}
                  style={MOTION.press}
                  class="h-7 px-2 rounded-[6px] hover:bg-tint-field flex-row items-center gap-1 shrink-0"
                  onPress={() => props.onOpenFull?.(props.spec)}
                >
                  <Text class="text-xs text-ink-secondary">{editorCopy().embedOpenFull}</Text>
                  <ToneIcon name="external-link" size={12} class="tint-ink-secondary" />
                </Button>
              </If>
            </View>

            {/* Saved Views + Quick Filter Bar */}
            <View class="px-3 py-2 border-b border-border flex-row flex-wrap items-center justify-between gap-2 bg-surface">
              <View class="flex-row items-center gap-1 flex-wrap">
                <Each of={props.tableData?.views ?? []} key={(v) => v.id}>
                  {(v) => {
                    const isActive = () => activeViewId() === v().id;
                    return (
                      <Button
                        testID={`embed-table-view-${v().id}`}
                        accessibilityLabel={v().name}
                        selected={isActive()}
                        style={MOTION.press}
                        class={`h-6 px-2 rounded-[6px] items-center justify-center ${
                          isActive()
                            ? "bg-tint-strong border border-outline"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                        onPress={() => {
                          activeViewId.set(v().id);
                          props.onSwitchTableView?.(v().id);
                        }}
                      >
                        <Text
                          class={`text-xs ${
                            isActive() ? "font-medium text-foreground" : "text-ink-secondary"
                          }`}
                        >
                          {v().name}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>

              <View class="flex-row items-center gap-1.5 bg-tint-field border border-input rounded-[7px] px-2 h-7 w-[190px]">
                <ToneIcon name="search" size={12} class="tint-ink-tertiary" />
                <Input
                  value={tableSearch()}
                  placeholder={editorCopy().embedTableSearchPlaceholder}
                  accessibilityLabel={editorCopy().embedTableSearchPlaceholder}
                  testID="embed-table-search"
                  class="flex-1 text-xs text-foreground placeholder:text-ink-tertiary bg-transparent"
                  onCompositionChange={({ composing }) => {
                    searchComposing = composing;
                  }}
                  onChange={({ value }) => {
                    if (!searchComposing) {
                      tableSearch.set(value);
                    } else {
                      tableSearch.set(value);
                    }
                  }}
                />
              </View>
            </View>

            {/* Compact Data Rows */}
            <If
              when={filteredTableRows().length > 0}
              else={
                <View class="px-4 py-5 items-center justify-center" testID="embed-table-empty">
                  <Text class="text-xs text-ink-tertiary">
                    {tableSearch().trim()
                      ? editorCopy().embedTableNoMatches
                      : editorCopy().embedTableEmpty}
                  </Text>
                </View>
              }
            >
              <Scroll class="max-h-[220px]" contentClass="flex-col">
                <Each of={filteredTableRows()} key={(r) => r.id}>
                  {(row) => {
                    const checked = () => isRowChecked(row());
                    const cols = () => (props.tableData?.columns ?? []).slice(0, 3);
                    return (
                      <View
                        testID={`embed-table-row-${row().id}`}
                        class="px-3.5 py-2 border-b border-border/60 flex-row items-center gap-2.5 bg-background hover:bg-tint-field"
                      >
                        <Button
                          testID={`embed-table-check-${row().id}`}
                          accessibilityLabel={row().title}
                          selected={checked()}
                          style={MOTION.press}
                          class="h-5 w-5 rounded-[5px] items-center justify-center hover:bg-tint-strong shrink-0"
                          onPress={() => toggleRow(row())}
                        >
                          <ToneIcon
                            name={checked() ? "check-square" : "minus"}
                            size={14}
                            class={checked() ? "tint-foreground" : "tint-ink-tertiary"}
                          />
                        </Button>

                        <Text
                          class={`text-sm flex-1 truncate ${
                            checked() ? "line-through text-ink-tertiary" : "text-foreground"
                          }`}
                        >
                          {row().title}
                        </Text>

                        <View class="flex-row items-center gap-2 shrink-0">
                          <Each of={cols()} key={(c) => c.key}>
                            {(col) => {
                              const rawVal = () => row().cells[col().key];
                              const textVal = () =>
                                rawVal() === null || rawVal() === undefined
                                  ? ""
                                  : String(rawVal());
                              return (
                                <If when={Boolean(textVal())}>
                                  <View class="px-1.5 py-0.5 rounded-[5px] bg-tint-field max-w-[110px]">
                                    <Text class="text-xs text-ink-secondary truncate tabular-nums">
                                      {textVal()}
                                    </Text>
                                  </View>
                                </If>
                              );
                            }}
                          </Each>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </Scroll>
            </If>
          </View>
        </If>

        {/* W26: Dual-Sided File Card (Original Preview <-> Refinery Structured Summary) */}
        <If when={props.spec.kind === "file"}>
          <View class="flex-col" testID="embed-file-card">
            <View class="px-3.5 py-2.5 border-b border-border flex-row items-center justify-between gap-2 bg-background">
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name="paperclip" size={14} class="tint-ink-secondary" />
                <Text class="text-sm font-semibold text-foreground truncate">
                  {props.fileData?.name || props.spec.title || props.spec.id || "File"}
                </Text>
                <If when={typeof props.fileData?.sizeBytes === "number"}>
                  <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                    {formatByteSize(props.fileData?.sizeBytes)}
                  </Text>
                </If>
              </View>

              <View class="flex-row items-center gap-1.5 shrink-0">
                <View class="flex-row items-center bg-tint-group p-0.5 rounded-[7px] gap-0.5">
                  <Button
                    testID="embed-file-side-preview"
                    accessibilityLabel={editorCopy().embedFileOriginal}
                    selected={fileSide() === "preview"}
                    style={MOTION.press}
                    class={`h-6 px-2 rounded-[5px] items-center justify-center ${
                      fileSide() === "preview"
                        ? "bg-background border border-border"
                        : "bg-transparent hover:bg-tint-field"
                    }`}
                    onPress={() => fileSide.set("preview")}
                  >
                    <Text class="text-xs text-foreground">{editorCopy().embedFileOriginal}</Text>
                  </Button>
                  <Button
                    testID="embed-file-side-refinery"
                    accessibilityLabel={editorCopy().embedFileRefinery}
                    selected={fileSide() === "refinery"}
                    style={MOTION.press}
                    class={`h-6 px-2 rounded-[5px] items-center justify-center flex-row gap-1 ${
                      fileSide() === "refinery"
                        ? "bg-background border border-border"
                        : "bg-transparent hover:bg-tint-field"
                    }`}
                    onPress={() => fileSide.set("refinery")}
                  >
                    <ToneIcon name="sparkles" size={11} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground">{editorCopy().embedFileRefinery}</Text>
                  </Button>
                </View>

                <If when={Boolean(props.onOpenFull)}>
                  <Button
                    testID="embed-open-full"
                    accessibilityLabel={editorCopy().embedOpenFull}
                    style={MOTION.press}
                    class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
                    onPress={() => props.onOpenFull?.(props.spec)}
                  >
                    <ToneIcon name="external-link" size={13} class="tint-ink-secondary" />
                  </Button>
                </If>
              </View>
            </View>

            {/* Side 1: Original Preview */}
            <If when={fileSide() === "preview"}>
              <View class="p-3.5 bg-background flex-col gap-2" testID="embed-file-preview-pane">
                <If
                  when={
                    Boolean(props.fileData?.previewUrl) &&
                    isImageMime(props.fileData?.mimeType, props.fileData?.name)
                  }
                >
                  <Image
                    src={props.fileData?.previewUrl ?? ""}
                    style={{ height: 160 }}
                    class="w-full rounded-[8px] object-contain bg-surface border border-border"
                  />
                </If>
                <If
                  when={Boolean(props.fileData?.previewText)}
                  else={
                    <If
                      when={
                        !(
                          Boolean(props.fileData?.previewUrl) &&
                          isImageMime(props.fileData?.mimeType, props.fileData?.name)
                        )
                      }
                    >
                      <Text class="text-xs text-ink-tertiary">
                        {editorCopy().embedFileNoPreview}
                      </Text>
                    </If>
                  }
                >
                  <Text class="text-xs text-ink-secondary">{props.fileData?.previewText ?? ""}</Text>
                </If>
              </View>
            </If>

            {/* Side 2: Refinery Structured Summary */}
            <If when={fileSide() === "refinery"}>
              <View class="p-3.5 bg-background flex-col gap-2" testID="embed-file-refinery-pane">
                <If
                  when={
                    Boolean(props.fileData?.refinerySummary) ||
                    (props.fileData?.refineryBullets?.length ?? 0) > 0
                  }
                  else={
                    <Text class="text-xs text-ink-tertiary">
                      {editorCopy().embedFileNoSummary}
                    </Text>
                  }
                >
                  <If when={Boolean(props.fileData?.refinerySummary)}>
                    <Text class="text-sm text-foreground">
                      {props.fileData?.refinerySummary ?? ""}
                    </Text>
                  </If>
                  <If when={(props.fileData?.refineryBullets?.length ?? 0) > 0}>
                    <View class="flex-col gap-1 pl-1">
                      <Each of={props.fileData?.refineryBullets ?? []} key={(b, i) => `${i}-${b}`}>
                        {(bullet) => (
                          <View class="flex-row items-start gap-1.5">
                            <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary mt-0.5" />
                            <Text class="text-xs text-ink-secondary flex-1">{bullet()}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                  <If when={(props.fileData?.refineryTags?.length ?? 0) > 0}>
                    <View class="flex-row flex-wrap gap-1 pt-1">
                      <Each of={props.fileData?.refineryTags ?? []} key={(tag) => tag}>
                        {(tag) => (
                          <View class="px-2 py-0.5 rounded-[5px] bg-tint-field">
                            <Text class="text-xs text-ink-secondary">{tag()}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </If>
              </View>
            </If>
          </View>
        </If>

        {/* W26: Compact Calendar / Meeting Card */}
        <If when={props.spec.kind === "calendar" || props.spec.kind === "meeting"}>
          <View class="p-3.5 bg-background flex-col gap-2.5" testID="embed-calendar-card">
            <View class="flex-row items-start justify-between gap-2">
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon
                  name={props.spec.kind === "meeting" ? "mic" : "calendar"}
                  size={15}
                  class="tint-ink-secondary"
                />
                <Text class="text-sm font-semibold text-foreground truncate">
                  {props.calendarData?.title || props.spec.title || props.spec.id}
                </Text>
                <View class="px-1.5 py-0.5 rounded-[5px] bg-tint-field shrink-0">
                  <Text class="text-xs text-ink-secondary">
                    {calendarStatusLabel(props.calendarData?.status)}
                  </Text>
                </View>
              </View>

              <If when={Boolean(props.onOpenFull)}>
                <Button
                  testID="embed-open-full"
                  accessibilityLabel={editorCopy().embedOpenFull}
                  style={MOTION.press}
                  class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field shrink-0"
                  onPress={() => props.onOpenFull?.(props.spec)}
                >
                  <ToneIcon name="external-link" size={13} class="tint-ink-secondary" />
                </Button>
              </If>
            </View>

            <View class="flex-row flex-wrap items-center gap-3">
              <If when={Boolean(props.calendarData?.startTime)}>
                <View class="flex-row items-center gap-1">
                  <ToneIcon name="clock" size={12} class="tint-ink-tertiary" />
                  <Text class="text-xs text-ink-secondary tabular-nums">
                    {props.calendarData?.endTime
                      ? `${props.calendarData?.startTime} - ${props.calendarData?.endTime}`
                      : (props.calendarData?.startTime ?? "")}
                  </Text>
                </View>
              </If>
              <If when={Boolean(props.calendarData?.location)}>
                <View class="flex-row items-center gap-1">
                  <ToneIcon name="map-pin" size={12} class="tint-ink-tertiary" />
                  <Text class="text-xs text-ink-secondary">
                    {props.calendarData?.location ?? ""}
                  </Text>
                </View>
              </If>
              <If when={(props.calendarData?.attendees?.length ?? 0) > 0}>
                <View class="flex-row items-center gap-1">
                  <ToneIcon name="users" size={12} class="tint-ink-tertiary" />
                  <Text class="text-xs text-ink-secondary">
                    {(props.calendarData?.attendees ?? []).join(", ")}
                  </Text>
                </View>
              </If>
            </View>

            <If when={Boolean(props.calendarData?.summary)}>
              <View class="rounded-[8px] bg-surface border border-border p-2.5 flex-col gap-1">
                <Text class="text-xs font-medium text-ink-tertiary">
                  {editorCopy().embedMeetingSummary}
                </Text>
                <Text class="text-xs text-foreground">{props.calendarData?.summary ?? ""}</Text>
              </View>
            </If>

            <If when={(props.calendarData?.actionItems?.length ?? 0) > 0}>
              <View class="flex-col gap-1">
                <Text class="text-xs font-medium text-ink-tertiary">
                  {editorCopy().embedActionItems}
                </Text>
                <Each of={props.calendarData?.actionItems ?? []} key={(a, i) => `${i}-${a}`}>
                  {(item) => (
                    <View class="flex-row items-center gap-1.5">
                      <ToneIcon name="check-square" size={12} class="tint-ink-secondary" />
                      <Text class="text-xs text-ink-secondary flex-1">{item()}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>

        {/* Unknown fallback */}
        <If
          when={
            props.spec.kind !== "table" &&
            props.spec.kind !== "file" &&
            props.spec.kind !== "calendar" &&
            props.spec.kind !== "meeting"
          }
        >
          <View class="p-3.5 bg-background flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 min-w-0">
              <ToneIcon name="layers" size={14} class="tint-ink-tertiary" />
              <Text class="text-xs text-ink-secondary truncate">
                {props.spec.uri || editorCopy().embedUnsupported}
              </Text>
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}
