/**
 * TableCellPopovers.tsx — True in-cell Popover editors for rich Grid field types:
 * `select`, `multi_select`, `date`, `date_range`, `member`, and `relation`.
 *
 * Replaces bare `<Input>` fallback in `TableGridCellEditor.tsx` with immediate,
 * zero-layout-shift inline/popover pickers aligned with Tone UI 90/9/1 discipline.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  TableCellValue,
  TableField,
  TableRecord,
  TableRelationRef,
  TableSchema,
} from "../../lib/types";
import { MOTION, ToneButton, ToneIcon } from "../../ui";
import { getRecordTitle } from "../workspace/workspaceData";
import { TableFeishuFieldEditor } from "./TableFeishuFieldEditors";
import {
  type DateRangeValue,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  getTagToneSpec,
  memberInitial,
  normalizeMultiSelectValues,
  parseDateRangeValue,
  parseMemberEntries,
  parseRelationEntries,
  serializeDateRangeValue,
  serializeMemberValue,
  serializeRelationRefs,
  type SpaceMemberOption,
} from "./tableContract";

export interface TableCellPopoverEditorProps {
  kind: ExtendedFieldKind;
  spaceId: string;
  field: TableField;
  record: TableRecord;
  meta?: ExtendedFieldMeta | null;
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  onEnsureRelatedRecords?: (tableId: string) => void;
  onEnsureFieldOption?: (field: TableField, optionLabel: string) => Promise<boolean>;
  onCommit: (
    nextVal: TableCellValue,
    navAfter?: "commitDown" | "next" | "prev" | "stay",
  ) => void;
  onCancel: () => void;
  trigger: JSX.Element;
}

export function isPopoverCellKind(kind: ExtendedFieldKind): boolean {
  return (
    kind === "select" ||
    kind === "multi_select" ||
    kind === "stage" ||
    kind === "date" ||
    kind === "date_range" ||
    kind === "member" ||
    kind === "relation" ||
    kind === "bi_relation" ||
    kind === "location" ||
    kind === "attachment" ||
    kind === "group"
  );
}

function popoverCopy() {
  const zh = resolvedLocale() === "zh-CN";
  return {
    searchOrAdd: zh ? "搜索或输入新选项…" : "Search or add option…",
    createOption: (v: string) => (zh ? `创建选项「${v}」` : `Create "${v}"`),
    clear: zh ? "清空" : "Clear",
    done: zh ? "完成" : "Done",
    today: zh ? "今天" : "Today",
    startDate: zh ? "开始日期 (YYYY-MM-DD)" : "Start date (YYYY-MM-DD)",
    endDate: zh ? "结束日期 (YYYY-MM-DD)" : "End date (YYYY-MM-DD)",
    reminder: zh ? "提醒时间 (YYYY-MM-DD HH:mm)" : "Reminder (YYYY-MM-DD HH:mm)",
    searchMember: zh ? "搜索空间成员…" : "Search members…",
    noMembers: zh ? "暂无空间成员" : "No space members",
    searchRecord: zh ? "搜索关联记录…" : "Search records…",
    noTargetTable: zh ? "未配置关联目标表" : "No target table configured",
    noRecords: zh ? "目标表暂无记录" : "No records in target table",
  };
}

export function TableCellPopoverEditor(props: TableCellPopoverEditorProps): JSX.Element {
  const copy = () => popoverCopy();
  const colorMap = () => props.meta?.optionColors ?? props.field.option_colors;
  const rawVal = () => props.record.cells[props.field.key];

  const searchDraft = signal<string>("");
  const composing = signal<boolean>(false);
  const busyOption = signal<boolean>(false);

  // Date & date_range local drafts initialized from current cell value
  const initialRange = parseDateRangeValue(props.record.cells[props.field.key]);
  const dateDraft = signal<string>(
    typeof props.record.cells[props.field.key] === "string"
      ? String(props.record.cells[props.field.key]).slice(0, 10)
      : initialRange.start,
  );
  const rangeStart = signal<string>(initialRange.start);
  const rangeEnd = signal<string>(initialRange.end);
  const rangeReminder = signal<string>(initialRange.reminder ?? "");

  // Select / multi-select options
  const currentTags = computed<string[]>(() => normalizeMultiSelectValues(rawVal()));
  const allOptions = computed<string[]>(() => {
    const merged = new Set<string>([
      ...(props.field.options ?? []),
      ...(props.meta?.options ?? []),
      ...(props.kind === "multi_select"
        ? currentTags()
        : typeof rawVal() === "string" && String(rawVal()).trim()
          ? [String(rawVal()).trim()]
          : []),
    ]);
    const q = searchDraft().trim().toLowerCase();
    const arr = [...merged];
    return q ? arr.filter((o) => o.toLowerCase().includes(q)) : arr;
  });

  const canCreateSearchedOption = computed<boolean>(() => {
    const q = searchDraft().trim();
    if (!q) return false;
    return !allOptions().some((o) => o.toLowerCase() === q.toLowerCase());
  });

  const handleSelectPick = async (opt: string, isNew = false) => {
    if (isNew && props.onEnsureFieldOption) {
      busyOption.set(true);
      try {
        const ok = await props.onEnsureFieldOption(props.field, opt);
        if (!ok) return;
      } finally {
        busyOption.set(false);
      }
    }
    if (props.kind === "select" || props.kind === "stage") {
      props.onCommit(opt, "stay");
      return;
    }
    const cur = currentTags();
    const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
    searchDraft.set("");
    props.onCommit(next, "stay");
  };

  // Member picker
  const currentMemberIds = computed<string[]>(() => parseMemberEntries(rawVal()).map((m) => m.id));
  const filteredMembers = computed<SpaceMemberOption[]>(() => {
    const q = searchDraft().trim().toLowerCase();
    const pool = props.spaceMembers ?? [];
    if (!q) return [...pool];
    return pool.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.email && m.email.toLowerCase().includes(q)),
    );
  });

  const handleMemberPick = (member: SpaceMemberOption) => {
    const cur = currentMemberIds();
    const allowMulti = Boolean(props.meta?.allowMultipleMembers);
    const exists =
      cur.includes(member.id) ||
      cur.some((id) => id.toLowerCase() === member.name.toLowerCase());
    let nextIds: string[];
    if (exists) {
      nextIds = cur.filter(
        (id) => id !== member.id && id.toLowerCase() !== member.name.toLowerCase(),
      );
    } else if (allowMulti) {
      nextIds = [...cur, member.id];
    } else {
      nextIds = [member.id];
    }
    props.onCommit(serializeMemberValue(nextIds, allowMulti), "stay");
  };

  // Relation picker
  const targetTable = computed<TableSchema | null>(() => {
    const targetRef = props.meta?.relationTarget ?? props.field.relation_target ?? "";
    const siblings = props.siblingTables ?? [];
    if (targetRef) {
      const exact = siblings.find(
        (tb) => tb.id === targetRef || tb.name.toLowerCase() === targetRef.toLowerCase(),
      );
      if (exact) return exact;
    }
    return siblings[0] ?? null;
  });

  if ((props.kind === "relation" || props.kind === "bi_relation") && targetTable()) {
    props.onEnsureRelatedRecords?.(targetTable()!.id);
  }

  const currentRelationLinks = computed(() =>
    parseRelationEntries(rawVal(), {
      spaceId: props.spaceId,
      targetTableId: targetTable()?.id ?? props.meta?.relationTarget ?? props.field.relation_target,
      targetFields: targetTable()?.fields,
      relatedRecordsByTable: props.relatedRecordsByTable,
    }),
  );

  const filteredRelationRecords = computed<readonly TableRecord[]>(() => {
    const tb = targetTable();
    if (!tb) return [];
    const pool = props.relatedRecordsByTable?.[tb.id] ?? [];
    const q = searchDraft().trim().toLowerCase();
    if (!q) return pool;
    return pool.filter((r) => getRecordTitle(r, tb.fields).toLowerCase().includes(q));
  });

  const handleRelationPick = (rec: TableRecord) => {
    const tb = targetTable();
    if (!tb) return;
    const links = currentRelationLinks();
    const exists = links.some((l) => l.recordId === rec.id || l.raw === rec.id);
    const toRefs = (list: typeof links): TableRelationRef[] =>
      list
        .map((l) => ({ id: l.recordId || l.raw, label: l.label }))
        .filter((r) => Boolean(r.id));
    if (exists) {
      const remaining = toRefs(links.filter((l) => l.recordId !== rec.id && l.raw !== rec.id));
      props.onCommit(serializeRelationRefs(remaining), "stay");
    } else {
      const next: TableRelationRef[] = [
        ...toRefs(links),
        { id: rec.id, label: getRecordTitle(rec, tb.fields) },
      ];
      props.onCommit(serializeRelationRefs(next), "stay");
    }
  };

  const commitDateRange = () => {
    const val: DateRangeValue = {
      start: rangeStart(),
      end: rangeEnd(),
      ...(rangeReminder().trim() ? { reminder: rangeReminder().trim() } : {}),
    };
    props.onCommit(serializeDateRangeValue(val), "stay");
  };

  return (
    <Popover
      open={true}
      placement="bottom"
      align="start"
      offset={4}
      closeOnEscape={true}
      closeOnPressOutside={true}
      popupStyle={MOTION.popover}
      popupClass="w-[268px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2.5 gap-2"
      onOpenChange={({ open }) => {
        if (!open) props.onCancel();
      }}
      onCancel={props.onCancel}
      trigger={props.trigger}
    >
      <View class="gap-2" testID={`tables-cell-popover-${props.field.key}`}>
        {/* Select, Stage & Multi-select Popover */}
        <If when={props.kind === "select" || props.kind === "multi_select" || props.kind === "stage"}>
          <Input
            testID={`tables-cell-popover-search-${props.field.key}`}
            value={searchDraft()}
            autoFocus={true}
            placeholder={copy().searchOrAdd}
            submitBehavior="submit"
            class="min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
            onCompositionChange={({ composing: c }) => composing.set(c)}
            onChange={({ value }) => searchDraft.set(value)}
            onSubmit={() => {
              if (composing()) return;
              const q = searchDraft().trim();
              if (!q) return;
              const exact = allOptions().find((o) => o.toLowerCase() === q.toLowerCase());
              void handleSelectPick(exact ?? q, !exact);
            }}
          />
          <Scroll class="max-h-[200px]" contentClass="gap-1">
            <Each of={allOptions()} key={(o) => `pop-opt-${o}`}>
              {(opt) => {
                const picked = () =>
                  props.kind === "multi_select"
                    ? currentTags().includes(opt())
                    : String(rawVal() ?? "") === opt();
                const tone = () => getTagToneSpec(opt(), colorMap());
                return (
                  <Button
                    testID={`tables-cell-pop-opt-${props.field.key}-${opt()}`}
                    class="w-full flex-row items-center justify-between gap-2 px-2 py-1 rounded-[7px] hover:bg-tint-field"
                    onPress={() => void handleSelectPick(opt(), false)}
                  >
                    <View class={`px-2 py-0.5 rounded-[5px] ${tone().badgeClass}`}>
                      <Text class={`text-sm font-medium ${tone().textClass}`}>{opt()}</Text>
                    </View>
                    <If when={picked()}>
                      <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                    </If>
                  </Button>
                );
              }}
            </Each>
            <If when={canCreateSearchedOption()}>
              <Button
                testID={`tables-cell-pop-create-opt-${props.field.key}`}
                disabled={busyOption()}
                class="w-full flex-row items-center gap-1.5 px-2 py-1.5 rounded-[7px] bg-tint-field hover:bg-tint-strong"
                onPress={() => void handleSelectPick(searchDraft().trim(), true)}
              >
                <ToneIcon name="plus" size={13} class="tint-foreground" />
                <Text class="text-base font-medium text-foreground truncate">
                  {copy().createOption(searchDraft().trim())}
                </Text>
              </Button>
            </If>
          </Scroll>
          <View class="flex-row items-center justify-between pt-1 border-t border-border">
            <ToneButton
              label={copy().clear}
              variant="ghost"
              size="sm"
              onPress={() => props.onCommit(props.kind === "multi_select" ? [] : null, "stay")}
            />
            <ToneButton label={copy().done} variant="secondary" size="sm" onPress={props.onCancel} />
          </View>
        </If>

        {/* Date Popover */}
        <If when={props.kind === "date"}>
          <Input
            testID={`tables-cell-pop-date-${props.field.key}`}
            value={dateDraft()}
            autoFocus={true}
            placeholder="YYYY-MM-DD"
            submitBehavior="submit"
            class="min-h-8 px-2.5 rounded-[7px] bg-tint-field border border-input text-base text-foreground tabular-nums placeholder:text-ink-tertiary"
            onChange={({ value }) => dateDraft.set(value)}
            onSubmit={() => props.onCommit(dateDraft().trim() || null, "commitDown")}
          />
          <View class="flex-row items-center justify-between gap-1.5">
            <ToneButton
              label={copy().today}
              variant="secondary"
              size="sm"
              onPress={() => {
                const iso = new Date().toISOString().slice(0, 10);
                dateDraft.set(iso);
                props.onCommit(iso, "stay");
              }}
            />
            <View class="flex-row items-center gap-1">
              <ToneButton
                label={copy().clear}
                variant="ghost"
                size="sm"
                onPress={() => props.onCommit(null, "stay")}
              />
              <ToneButton
                label={copy().done}
                variant="primary"
                size="sm"
                onPress={() => props.onCommit(dateDraft().trim() || null, "stay")}
              />
            </View>
          </View>
        </If>

        {/* Date Range Popover */}
        <If when={props.kind === "date_range"}>
          <View class="gap-1.5">
            <Input
              testID={`tables-cell-pop-dr-start-${props.field.key}`}
              value={rangeStart()}
              autoFocus={true}
              placeholder={copy().startDate}
              class="min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground tabular-nums placeholder:text-ink-tertiary"
              onChange={({ value }) => rangeStart.set(value)}
            />
            <Input
              testID={`tables-cell-pop-dr-end-${props.field.key}`}
              value={rangeEnd()}
              placeholder={copy().endDate}
              class="min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground tabular-nums placeholder:text-ink-tertiary"
              onChange={({ value }) => rangeEnd.set(value)}
            />
            <Input
              testID={`tables-cell-pop-dr-reminder-${props.field.key}`}
              value={rangeReminder()}
              placeholder={copy().reminder}
              class="min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground tabular-nums placeholder:text-ink-tertiary"
              onChange={({ value }) => rangeReminder.set(value)}
            />
          </View>
          <View class="flex-row items-center justify-between pt-1 border-t border-border">
            <ToneButton
              label={copy().clear}
              variant="ghost"
              size="sm"
              onPress={() => props.onCommit(null, "stay")}
            />
            <ToneButton
              label={copy().done}
              variant="primary"
              size="sm"
              onPress={commitDateRange}
            />
          </View>
        </If>

        {/* Member Popover */}
        <If when={props.kind === "member"}>
          <Input
            value={searchDraft()}
            autoFocus={true}
            placeholder={copy().searchMember}
            class="min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
            onChange={({ value }) => searchDraft.set(value)}
          />
          <If
            when={filteredMembers().length > 0}
            else={<Text class="text-sm text-ink-tertiary px-1 py-2">{copy().noMembers}</Text>}
          >
            <Scroll class="max-h-[190px]" contentClass="gap-0.5">
              <Each of={filteredMembers()} key={(m) => `pop-mem-${m.id}`}>
                {(member) => {
                  const picked = () =>
                    currentMemberIds().includes(member().id) ||
                    currentMemberIds().some((id) => id.toLowerCase() === member().name.toLowerCase());
                  return (
                    <Button
                      testID={`tables-cell-pop-mem-${props.field.key}-${member().id}`}
                      class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field"
                      onPress={() => handleMemberPick(member())}
                    >
                      <View class="flex-row items-center gap-2 min-w-0 flex-1">
                        <View class="h-5 w-5 rounded-full bg-tint-strong items-center justify-center shrink-0">
                          <Text class="text-xs font-semibold text-foreground">
                            {memberInitial(member().name)}
                          </Text>
                        </View>
                        <Text class="text-base font-medium text-foreground truncate flex-1">
                          {member().name}
                        </Text>
                      </View>
                      <If when={picked()}>
                        <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </Scroll>
          </If>
          <View class="flex-row items-center justify-between pt-1 border-t border-border">
            <ToneButton
              label={copy().clear}
              variant="ghost"
              size="sm"
              onPress={() => props.onCommit(null, "stay")}
            />
            <ToneButton label={copy().done} variant="secondary" size="sm" onPress={props.onCancel} />
          </View>
        </If>

        {/* Relation & Bi-Relation Popover */}
        <If when={props.kind === "relation" || props.kind === "bi_relation"}>
          <If
            when={Boolean(targetTable())}
            else={<Text class="text-sm text-ink-tertiary p-1">{copy().noTargetTable}</Text>}
          >
            <Input
              value={searchDraft()}
              autoFocus={true}
              placeholder={copy().searchRecord}
              class="min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
              onChange={({ value }) => searchDraft.set(value)}
            />
            <If
              when={filteredRelationRecords().length > 0}
              else={<Text class="text-sm text-ink-tertiary px-1 py-2">{copy().noRecords}</Text>}
            >
              <Scroll class="max-h-[190px]" contentClass="gap-0.5">
                <Each of={[...filteredRelationRecords()]} key={(r) => `pop-rel-${r.id}`}>
                  {(rec) => {
                    const linked = () =>
                      currentRelationLinks().some((l) => l.recordId === rec().id || l.raw === rec().id);
                    return (
                      <Button
                        testID={`tables-cell-pop-rel-${props.field.key}-${rec().id}`}
                        class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field"
                        onPress={() => handleRelationPick(rec())}
                      >
                        <Text class="text-base text-foreground truncate flex-1">
                          {getRecordTitle(rec(), targetTable()?.fields ?? [])}
                        </Text>
                        <If when={linked()}>
                          <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </Scroll>
            </If>
          </If>
          <View class="flex-row items-center justify-between pt-1 border-t border-border">
            <ToneButton
              label={copy().clear}
              variant="ghost"
              size="sm"
              onPress={() => props.onCommit(null, "stay")}
            />
            <ToneButton label={t("common.close")} variant="secondary" size="sm" onPress={props.onCancel} />
          </View>
        </If>
        {/* Location, Attachment & Group Popover */}
        <If when={props.kind === "location" || props.kind === "attachment" || props.kind === "group"}>
          <TableFeishuFieldEditor
            kind={props.kind}
            spaceId={props.spaceId}
            field={props.field}
            record={props.record}
            value={rawVal()}
            meta={props.meta}
            spaceMembers={props.spaceMembers}
            onValueChange={(_k, val) => props.onCommit(val, "stay")}
          />
          <View class="flex-row items-center justify-between pt-1 border-t border-border">
            <ToneButton
              label={copy().clear}
              variant="ghost"
              size="sm"
              onPress={() => props.onCommit(null, "stay")}
            />
            <ToneButton label={copy().done} variant="secondary" size="sm" onPress={props.onCancel} />
          </View>
        </If>
      </View>
    </Popover>
  );
}
