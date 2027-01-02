/**
 * TableFeishuFieldEditors.tsx — Interactive Row-as-Page & Popover editors for all 18 new
 * Feishu Bitable field types (currency, progress, rating, phone, barcode, location, attachment
 * with KB upload, stage stepper, group, bi_relation, lookup, 5 system fields, button, ai_field).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  TableAttachmentItem,
  TableCellValue,
  TableField,
  TableLocationValue,
  TableRecord,
} from "../../lib/types";
import { MOTION, ToneButton, ToneIcon, ToneInput, type ToneIconName } from "../../ui";
import {
  computeProgressPercent,
  currencySymbolForCode,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  formatSystemFieldDisplay,
  getTagToneSpec,
  parseAttachmentItems,
  parseGroupEntries,
  parseLocationValue,
  parseLookupValues,
  parseRatingValue,
  serializeAttachmentItems,
  serializeGroupEntries,
  serializeLocationValue,
  type SpaceMemberOption,
} from "./tableContract";

export interface TableFeishuFieldEditorProps {
  kind: ExtendedFieldKind;
  spaceId: string;
  field: TableField;
  record: TableRecord;
  value: TableCellValue | undefined;
  meta?: ExtendedFieldMeta | null;
  spaceMembers?: readonly SpaceMemberOption[];
  onValueChange: (fieldKey: string, value: TableCellValue) => void;
  onTriggerButton?: (record: TableRecord, field: TableField) => Promise<void> | void;
  onAiFillCell?: (record: TableRecord, field: TableField) => Promise<void> | void;
}

export function TableFeishuFieldEditor(props: TableFeishuFieldEditorProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const busy = signal<boolean>(false);
  const attachNameDraft = signal<string>("");
  const attachUrlDraft = signal<string>("");
  const groupDraft = signal<string>("");
  const colorMap = () => props.meta?.optionColors ?? props.field.option_colors;

  const ratingIcon = (filled: boolean): ToneIconName => {
    const icon = props.meta?.rating?.icon ?? "star";
    if (icon === "heart") return "heart";
    if (icon === "flame") return "flame";
    return filled ? "star-filled" : "star";
  };

  const handleUploadAttachment = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      const picked = await FileDialog.openFile({
        title: zh() ? "选择附件上传" : "Select attachment to upload",
      });
      const filePath = Array.isArray(picked) ? picked[0] : picked;
      if (!filePath || typeof filePath !== "string") return;
      const filename = filePath.split(/[\\/]/).pop() || "attachment";
      const uploaded = await apiClient.uploadKbLocalFile(props.spaceId, filePath, null, {
        filename,
      });
      const nextItem: TableAttachmentItem = {
        file_id: uploaded.id,
        name: uploaded.title || filename,
        url: `/api/v1/kb/documents/${encodeURIComponent(uploaded.id)}/download`,
      };
      const cur = parseAttachmentItems(props.value);
      props.onValueChange(props.field.key, serializeAttachmentItems([...cur, nextItem]));
      pushToast({
        title: zh() ? `已上传附件「${nextItem.name}」` : `Uploaded "${nextItem.name}"`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "附件上传失败" : "Upload failed",
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleAddAttachmentByUrl = () => {
    const url = attachUrlDraft().trim();
    if (!url) return;
    const name = attachNameDraft().trim() || url.split("/").pop() || "file";
    const cur = parseAttachmentItems(props.value);
    props.onValueChange(props.field.key, serializeAttachmentItems([...cur, { name, url }]));
    attachNameDraft.set("");
    attachUrlDraft.set("");
  };

  const updateLocationPatch = (patch: Partial<TableLocationValue>) => {
    const cur = parseLocationValue(props.value) ?? { address: "" };
    const next: TableLocationValue = { ...cur, ...patch };
    props.onValueChange(props.field.key, serializeLocationValue(next));
  };

  const runAction = async (fn?: () => Promise<void> | void) => {
    if (!fn || busy()) return;
    busy.set(true);
    try {
      await fn();
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="gap-1.5" testID={`tables-feishu-editor-${props.field.key}`}>
      {/* Currency */}
      <If when={props.kind === "currency"}>
        <View class="flex-row items-center gap-1.5">
          <View class="h-8 px-2 rounded-[7px] bg-tint-field border border-border items-center justify-center shrink-0">
            <Text class="text-sm font-semibold text-ink-secondary">
              {currencySymbolForCode(props.meta?.currency?.currencyCode)}
            </Text>
          </View>
          <ToneInput
            class="flex-1"
            value={props.value !== null && props.value !== undefined ? String(props.value) : ""}
            placeholder="0.00"
            onChange={(v) => {
              const trimmed = v.trim();
              if (!trimmed) {
                props.onValueChange(props.field.key, null);
                return;
              }
              const n = Number(trimmed);
              if (Number.isFinite(n)) props.onValueChange(props.field.key, n);
            }}
          />
        </View>
      </If>

      {/* Progress */}
      <If when={props.kind === "progress"}>
        {(() => {
          const prog = () => computeProgressPercent(props.value, props.meta);
          return (
            <View class="gap-1.5">
              <View class="flex-row items-center gap-2">
                <View class="flex-1 h-2.5 rounded-full bg-tint-strong overflow-hidden">
                  <View style={{ width: `${prog().percent}%` }} class="h-full rounded-full bg-cobalt" />
                </View>
                <Text class="text-sm font-semibold tabular-nums text-foreground shrink-0">
                  {prog().label || "0%"}
                </Text>
              </View>
              <ToneInput
                value={props.value !== null && props.value !== undefined ? String(props.value) : ""}
                placeholder={`${props.meta?.progress?.min ?? 0} ~ ${props.meta?.progress?.max ?? 100}`}
                onChange={(v) => {
                  const trimmed = v.trim();
                  if (!trimmed) {
                    props.onValueChange(props.field.key, null);
                    return;
                  }
                  const n = Number(trimmed);
                  if (Number.isFinite(n)) props.onValueChange(props.field.key, n);
                }}
              />
            </View>
          );
        })()}
      </If>

      {/* Rating */}
      <If when={props.kind === "rating"}>
        {(() => {
          const parsed = () => parseRatingValue(props.value, props.meta);
          const stars = () => Array.from({ length: parsed().max }, (_, i) => i + 1);
          return (
            <View class="flex-row items-center gap-1">
              <Each of={stars()} key={(n) => `ed-rat-${props.field.key}-${n}`}>
                {(n) => {
                  const filled = () => n() <= parsed().score;
                  return (
                    <Button
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.92]"
                      onPress={() =>
                        props.onValueChange(props.field.key, parsed().score === n() ? 0 : n())
                      }
                    >
                      <ToneIcon
                        name={ratingIcon(filled())}
                        size={15}
                        class={filled() ? "tint-warning" : "tint-ink-tertiary opacity-45"}
                      />
                    </Button>
                  );
                }}
              </Each>
              <Text class="text-xs text-ink-tertiary tabular-nums ml-1">
                {`${parsed().score}/${parsed().max}`}
              </Text>
            </View>
          );
        })()}
      </If>

      {/* Phone & Barcode */}
      <If when={props.kind === "phone" || props.kind === "barcode"}>
        <ToneInput
          value={typeof props.value === "string" ? props.value : ""}
          placeholder={
            props.kind === "phone"
              ? "+86 138-0000-0000"
              : `${(props.meta?.barcode?.format ?? "code128").toUpperCase()} code`
          }
          onChange={(v) => props.onValueChange(props.field.key, v.trim() || null)}
        />
      </If>

      {/* Location */}
      <If when={props.kind === "location"}>
        {(() => {
          const loc = () => parseLocationValue(props.value);
          return (
            <View class="gap-1.5">
              <ToneInput
                value={loc()?.address ?? ""}
                placeholder={zh() ? "输入详细地址…" : "Enter address…"}
                onChange={(v) => updateLocationPatch({ address: v })}
              />
              <View class="flex-row items-center gap-1.5">
                <ToneInput
                  class="flex-1"
                  value={loc()?.name ?? ""}
                  placeholder={zh() ? "地点名称（可选）" : "Place name (optional)"}
                  onChange={(v) => updateLocationPatch({ name: v || undefined })}
                />
                <ToneInput
                  class="w-[90px]"
                  value={loc()?.lat !== undefined && loc()?.lat !== null ? String(loc()?.lat) : ""}
                  placeholder="Lat"
                  onChange={(v) => {
                    const n = Number(v);
                    updateLocationPatch({ lat: v.trim() && Number.isFinite(n) ? n : undefined });
                  }}
                />
                <ToneInput
                  class="w-[90px]"
                  value={loc()?.lng !== undefined && loc()?.lng !== null ? String(loc()?.lng) : ""}
                  placeholder="Lng"
                  onChange={(v) => {
                    const n = Number(v);
                    updateLocationPatch({ lng: v.trim() && Number.isFinite(n) ? n : undefined });
                  }}
                />
              </View>
            </View>
          );
        })()}
      </If>

      {/* Attachment (file pills + native KB upload + URL add) */}
      <If when={props.kind === "attachment"}>
        {(() => {
          const items = () => parseAttachmentItems(props.value);
          return (
            <View class="gap-1.5">
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={items()} key={(a, i) => `ed-att-${i}-${a.url}`}>
                  {(att, idx) => (
                    <View class="flex-row items-center gap-1 pl-2 pr-1 py-1 rounded-[6px] bg-tint-field border border-border">
                      <ToneIcon name="paperclip" size={12} class="tint-ink-secondary shrink-0" />
                      <Text class="text-sm text-foreground max-w-[140px] truncate">{att().name}</Text>
                      <Button
                        accessibilityLabel={t("common.delete")}
                        class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                        onPress={() => {
                          const next = items().filter((_, i) => i !== idx());
                          props.onValueChange(props.field.key, serializeAttachmentItems(next));
                        }}
                      >
                        <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  )}
                </Each>
              </View>
              <View class="flex-row items-center gap-1.5">
                <ToneButton
                  label={zh() ? "上传本地文件" : "Upload file"}
                  variant="secondary"
                  size="sm"
                  busy={busy()}
                  onPress={() => void handleUploadAttachment()}
                />
                <Input
                  value={attachNameDraft()}
                  placeholder={zh() ? "文件名" : "Name"}
                  class="w-[96px] min-h-8 px-2 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
                  onChange={({ value }) => attachNameDraft.set(value)}
                />
                <Input
                  value={attachUrlDraft()}
                  placeholder="https://… / /api/v1/…"
                  class="flex-1 min-h-8 px-2 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
                  onChange={({ value }) => attachUrlDraft.set(value)}
                  onSubmit={handleAddAttachmentByUrl}
                />
                <ToneButton label="+" variant="secondary" size="sm" onPress={handleAddAttachmentByUrl} />
              </View>
            </View>
          );
        })()}
      </If>

      {/* Stage Stepper */}
      <If when={props.kind === "stage"}>
        {(() => {
          const stages = () => props.meta?.options ?? props.field.options ?? [];
          const curVal = () => (typeof props.value === "string" ? props.value : "");
          return (
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Each of={stages()} key={(s, i) => `ed-stg-${i}-${s}`}>
                {(stage) => {
                  const active = () => curVal() === stage();
                  const tone = () => getTagToneSpec(stage(), colorMap());
                  return (
                    <Button
                      style={MOTION.press}
                      class={`px-2.5 py-1 rounded-[7px] active:scale-[0.96] ${
                        active()
                          ? `${tone().badgeClass} outline-2 outline-ring`
                          : "bg-tint-group border border-border hover:bg-tint-field"
                      }`}
                      onPress={() => props.onValueChange(props.field.key, stage())}
                    >
                      <Text
                        class={`text-sm font-medium ${
                          active() ? tone().textClass : "text-ink-secondary"
                        }`}
                      >
                        {stage()}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          );
        })()}
      </If>

      {/* Group */}
      <If when={props.kind === "group"}>
        {(() => {
          const entries = () => parseGroupEntries(props.value);
          const addGroup = () => {
            const clean = groupDraft().trim();
            if (!clean) return;
            props.onValueChange(
              props.field.key,
              serializeGroupEntries([...entries(), { id: clean, name: clean }]),
            );
            groupDraft.set("");
          };
          return (
            <View class="gap-1.5">
              <View class="flex-row flex-wrap gap-1">
                <Each of={entries()} key={(g, i) => `ed-grp-${i}-${g.id}`}>
                  {(grp, idx) => (
                    <View class="flex-row items-center gap-1 pl-2 pr-1 py-0.5 rounded-[6px] bg-tint-field border border-border">
                      <ToneIcon name="users" size={12} class="tint-ink-secondary" />
                      <Text class="text-sm text-foreground">{grp().name || grp().id}</Text>
                      <Button
                        accessibilityLabel={t("common.delete")}
                        class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                        onPress={() => {
                          const next = entries().filter((_, i) => i !== idx());
                          props.onValueChange(props.field.key, serializeGroupEntries(next));
                        }}
                      >
                        <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  )}
                </Each>
              </View>
              <View class="flex-row items-center gap-1.5">
                <Input
                  value={groupDraft()}
                  placeholder={zh() ? "输入群组 / 部门名称后按 Enter" : "Add group / team, press Enter"}
                  submitBehavior="submit"
                  class="flex-1 min-h-8 px-2.5 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
                  onChange={({ value }) => groupDraft.set(value)}
                  onSubmit={addGroup}
                />
                <ToneButton label="+" variant="secondary" size="sm" onPress={addGroup} />
              </View>
            </View>
          );
        })()}
      </If>

      {/* Lookup & 5 System Metadata Fields (Read-Only) */}
      <If
        when={
          props.kind === "lookup" ||
          props.kind === "created_time" ||
          props.kind === "updated_time" ||
          props.kind === "created_by" ||
          props.kind === "updated_by" ||
          props.kind === "auto_number"
        }
      >
        <View class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] bg-tint-group border border-border/70">
          <Text class="text-base font-medium text-foreground truncate">
            {props.kind === "lookup"
              ? parseLookupValues(props.value).join(" · ") || "—"
              : formatSystemFieldDisplay(
                  props.kind,
                  props.record,
                  props.value,
                  props.meta,
                  props.spaceMembers,
                ) || "—"}
          </Text>
          <Text class="text-sm text-ink-tertiary shrink-0">
            {zh() ? "系统只读" : "Read-only"}
          </Text>
        </View>
      </If>

      {/* Button Action */}
      <If when={props.kind === "button"}>
        <View class="flex-row items-center gap-2">
          <ToneButton
            label={props.meta?.button?.label || props.field.name}
            variant="secondary"
            size="sm"
            busy={busy()}
            onPress={() => void runAction(() => props.onTriggerButton?.(props.record, props.field))}
          />
          <Text class="text-sm text-ink-tertiary">
            {props.meta?.button?.actionType ?? "open_url"}
          </Text>
        </View>
      </If>

      {/* AI Field */}
      <If when={props.kind === "ai_field"}>
        <View class="gap-1.5">
          <ToneInput
            value={typeof props.value === "string" ? props.value : ""}
            placeholder={zh() ? "可手动编辑或点击右侧 AI 填充…" : "Edit text or run AI Fill…"}
            onChange={(v) => props.onValueChange(props.field.key, v)}
          />
          <View class="flex-row items-center justify-between">
            <Text class="text-sm text-ink-tertiary truncate flex-1">
              {props.meta?.aiField?.prompt
                ? `${zh() ? "提示词：" : "Prompt: "}${props.meta.aiField.prompt}`
                : ""}
            </Text>
            <ToneButton
              label={zh() ? "AI 填充" : "AI Fill"}
              variant="secondary"
              size="sm"
              busy={busy()}
              onPress={() => void runAction(() => props.onAiFillCell?.(props.record, props.field))}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
