/**
 * TableFieldExtraConfig.tsx — Type-specific option configuration panels for the 18 Feishu Bitable
 * field types inside `TableFieldModal` (currency, progress, rating, barcode, bi_relation, lookup,
 * auto_number, button, ai_field), keeping `TableFieldModal.tsx` compact and under 600 lines.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { TableField, TableSchema } from "../../lib/types";
import { MOTION, ToneButton, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  type AiOutputFormatKind,
  type BarcodeFormatKind,
  type ButtonActionKind,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  isRelationLikeFieldKind,
  type RatingIconKind,
  resolveExtendedFieldKind,
} from "./tableFieldTypes";

export interface FeishuFieldDraftState {
  currencyCode: string;
  currencyPrecision: number;
  progressMin: number;
  progressMax: number;
  progressShowPercent: boolean;
  ratingMax: number;
  ratingIcon: RatingIconKind;
  barcodeFormat: BarcodeFormatKind;
  biReverseFieldKey: string;
  lookupRelationKey: string;
  lookupTargetKey: string;
  autoPrefix: string;
  autoSuffix: string;
  autoDigits: number;
  autoIncludeDate: boolean;
  buttonLabel: string;
  buttonActionType: ButtonActionKind;
  buttonWorkflowId: string;
  buttonWebhookUrl: string;
  buttonUrlTemplate: string;
  buttonTargetFieldKey: string;
  aiPrompt: string;
  aiSourceFields: string[];
  aiAutoRun: boolean;
  aiOutputFormat: AiOutputFormatKind;
}

export function createDefaultFeishuFieldDraft(): FeishuFieldDraftState {
  return {
    currencyCode: "CNY",
    currencyPrecision: 2,
    progressMin: 0,
    progressMax: 100,
    progressShowPercent: true,
    ratingMax: 5,
    ratingIcon: "star",
    barcodeFormat: "code128",
    biReverseFieldKey: "",
    lookupRelationKey: "",
    lookupTargetKey: "",
    autoPrefix: "",
    autoSuffix: "",
    autoDigits: 4,
    autoIncludeDate: false,
    buttonLabel: "执行",
    buttonActionType: "open_url",
    buttonWorkflowId: "",
    buttonWebhookUrl: "",
    buttonUrlTemplate: "",
    buttonTargetFieldKey: "",
    aiPrompt: "",
    aiSourceFields: [],
    aiAutoRun: false,
    aiOutputFormat: "text",
  };
}

export function draftFromFieldMeta(meta?: ExtendedFieldMeta | null): FeishuFieldDraftState {
  const base = createDefaultFeishuFieldDraft();
  if (!meta) return base;
  return {
    ...base,
    currencyCode: meta.currency?.currencyCode ?? base.currencyCode,
    currencyPrecision: meta.currency?.precision ?? base.currencyPrecision,
    progressMin: meta.progress?.min ?? base.progressMin,
    progressMax: meta.progress?.max ?? base.progressMax,
    progressShowPercent: meta.progress?.showPercent ?? base.progressShowPercent,
    ratingMax: meta.rating?.max ?? base.ratingMax,
    ratingIcon: meta.rating?.icon ?? base.ratingIcon,
    barcodeFormat: meta.barcode?.format ?? base.barcodeFormat,
    biReverseFieldKey: meta.reverseFieldKey ?? base.biReverseFieldKey,
    lookupRelationKey: meta.lookup?.relationFieldKey ?? base.lookupRelationKey,
    lookupTargetKey: meta.lookup?.targetFieldKey ?? base.lookupTargetKey,
    autoPrefix: meta.autoNumber?.prefix ?? base.autoPrefix,
    autoSuffix: meta.autoNumber?.suffix ?? base.autoSuffix,
    autoDigits: meta.autoNumber?.digits ?? base.autoDigits,
    autoIncludeDate: meta.autoNumber?.includeDate ?? base.autoIncludeDate,
    buttonLabel: meta.button?.label ?? base.buttonLabel,
    buttonActionType: meta.button?.actionType ?? base.buttonActionType,
    buttonWorkflowId: meta.button?.workflowId ?? base.buttonWorkflowId,
    buttonWebhookUrl: meta.button?.webhookUrl ?? base.buttonWebhookUrl,
    buttonUrlTemplate: meta.button?.urlTemplate ?? base.buttonUrlTemplate,
    buttonTargetFieldKey: meta.button?.targetFieldKey ?? base.buttonTargetFieldKey,
    aiPrompt: meta.aiField?.prompt ?? base.aiPrompt,
    aiSourceFields: meta.aiField?.sourceFields ?? base.aiSourceFields,
    aiAutoRun: meta.aiField?.autoRun ?? base.aiAutoRun,
    aiOutputFormat: meta.aiField?.outputFormat ?? base.aiOutputFormat,
  };
}

export function applyFeishuDraftToMeta(
  kind: ExtendedFieldKind,
  draft: FeishuFieldDraftState,
  meta: ExtendedFieldMeta,
): ExtendedFieldMeta {
  const out: ExtendedFieldMeta = { ...meta };
  if (kind === "currency") {
    out.currency = { currencyCode: draft.currencyCode.trim() || "CNY", precision: draft.currencyPrecision };
  } else if (kind === "progress") {
    out.progress = { min: draft.progressMin, max: draft.progressMax, showPercent: draft.progressShowPercent };
  } else if (kind === "rating") {
    out.rating = { max: draft.ratingMax, icon: draft.ratingIcon };
  } else if (kind === "barcode") {
    out.barcode = { format: draft.barcodeFormat };
  } else if (kind === "bi_relation") {
    if (draft.biReverseFieldKey.trim()) out.reverseFieldKey = draft.biReverseFieldKey.trim();
  } else if (kind === "lookup" && draft.lookupRelationKey && draft.lookupTargetKey.trim()) {
    out.lookup = { relationFieldKey: draft.lookupRelationKey, targetFieldKey: draft.lookupTargetKey.trim() };
  } else if (kind === "auto_number") {
    out.autoNumber = {
      prefix: draft.autoPrefix,
      suffix: draft.autoSuffix,
      digits: draft.autoDigits,
      includeDate: draft.autoIncludeDate,
    };
  } else if (kind === "button") {
    out.button = {
      label: draft.buttonLabel.trim() || "Run",
      actionType: draft.buttonActionType,
      ...(draft.buttonWorkflowId.trim() ? { workflowId: draft.buttonWorkflowId.trim() } : {}),
      ...(draft.buttonWebhookUrl.trim() ? { webhookUrl: draft.buttonWebhookUrl.trim() } : {}),
      ...(draft.buttonUrlTemplate.trim() ? { urlTemplate: draft.buttonUrlTemplate.trim() } : {}),
      ...(draft.buttonTargetFieldKey.trim() ? { targetFieldKey: draft.buttonTargetFieldKey.trim() } : {}),
    };
  } else if (kind === "ai_field") {
    out.aiField = {
      prompt: draft.aiPrompt,
      sourceFields: draft.aiSourceFields,
      autoRun: draft.aiAutoRun,
      outputFormat: draft.aiOutputFormat,
    };
  }
  return out;
}

export interface TableFieldExtraConfigProps {
  kind: ExtendedFieldKind;
  activeTable: TableSchema | null;
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  draft: FeishuFieldDraftState;
  onPatchDraft: (patch: Partial<FeishuFieldDraftState>) => void;
}

export function TableFieldExtraConfig(props: TableFieldExtraConfigProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const relationFields = (): TableField[] =>
    (props.activeTable?.fields ?? []).filter((f) =>
      isRelationLikeFieldKind(resolveExtendedFieldKind(f, props.fieldMetaByKey[f.key])),
    );

  return (
    <View class="gap-2">
      <If when={props.kind === "currency"}>
        <View class="flex-row items-center gap-2" testID="tables-currency-config">
          <View class="flex-1">
            <StyledSelect
              items={[
                { value: "CNY", title: "CNY (¥)" },
                { value: "USD", title: "USD ($)" },
                { value: "EUR", title: "EUR (€)" },
                { value: "GBP", title: "GBP (£)" },
                { value: "JPY", title: "JPY (¥)" },
                { value: "HKD", title: "HKD (HK$)" },
              ]}
              value={props.draft.currencyCode}
              accessibilityLabel="Currency code"
              onChange={(v) => {
                if (v) props.onPatchDraft({ currencyCode: v });
              }}
            />
          </View>
          <ToneInput
            class="w-[100px]"
            label={zh() ? "小数位" : "Precision"}
            value={String(props.draft.currencyPrecision)}
            onChange={(v) => {
              const n = Math.max(0, Math.min(6, Math.trunc(Number(v) || 0)));
              props.onPatchDraft({ currencyPrecision: n });
            }}
          />
        </View>
      </If>

      <If when={props.kind === "progress"}>
        <View class="gap-2" testID="tables-progress-config">
          <View class="flex-row items-center gap-2">
            <ToneInput
              class="flex-1"
              label={zh() ? "最小值" : "Min"}
              value={String(props.draft.progressMin)}
              onChange={(v) => props.onPatchDraft({ progressMin: Number(v) || 0 })}
            />
            <ToneInput
              class="flex-1"
              label={zh() ? "最大值" : "Max"}
              value={String(props.draft.progressMax)}
              onChange={(v) => props.onPatchDraft({ progressMax: Number(v) || 100 })}
            />
          </View>
          <ToneButton
            label={
              props.draft.progressShowPercent
                ? zh() ? "显示百分比" : "Show percent"
                : zh() ? "显示原始数值" : "Show raw value"
            }
            variant="secondary"
            size="sm"
            selected={props.draft.progressShowPercent}
            onPress={() => props.onPatchDraft({ progressShowPercent: !props.draft.progressShowPercent })}
          />
        </View>
      </If>

      <If when={props.kind === "rating"}>
        <View class="flex-row items-center gap-2" testID="tables-rating-config">
          <ToneInput
            class="w-[100px]"
            label={zh() ? "最高分 (1-10)" : "Max (1-10)"}
            value={String(props.draft.ratingMax)}
            onChange={(v) =>
              props.onPatchDraft({ ratingMax: Math.max(1, Math.min(10, Math.trunc(Number(v) || 5))) })
            }
          />
          <View class="flex-1">
            <StyledSelect
              items={[
                { value: "star", title: zh() ? "星标 (Star)" : "Star" },
                { value: "heart", title: zh() ? "红心 (Heart)" : "Heart" },
                { value: "flame", title: zh() ? "火焰 (Flame)" : "Flame" },
              ]}
              value={props.draft.ratingIcon}
              accessibilityLabel="Rating icon"
              onChange={(v) => {
                if (v) props.onPatchDraft({ ratingIcon: v as RatingIconKind });
              }}
            />
          </View>
        </View>
      </If>

      <If when={props.kind === "barcode"}>
        <StyledSelect
          items={[
            { value: "code128", title: "Code 128" },
            { value: "qr", title: "QR Code" },
            { value: "ean13", title: "EAN-13" },
          ]}
          value={props.draft.barcodeFormat}
          accessibilityLabel="Barcode format"
          onChange={(v) => {
            if (v) props.onPatchDraft({ barcodeFormat: v as BarcodeFormatKind });
          }}
        />
      </If>

      <If when={props.kind === "bi_relation"}>
        <ToneInput
          label={zh() ? "反向关联字段 Key（可选）" : "Reverse field key (optional)"}
          value={props.draft.biReverseFieldKey}
          placeholder="related_items"
          onChange={(v) => props.onPatchDraft({ biReverseFieldKey: v })}
        />
      </If>

      <If when={props.kind === "lookup"}>
        <View class="gap-2" testID="tables-lookup-config">
          <StyledSelect
            items={[
              { value: "", title: zh() ? "选择关联字段…" : "Select relation field…" },
              ...relationFields().map((f) => ({ value: f.key, title: f.name })),
            ]}
            value={props.draft.lookupRelationKey}
            accessibilityLabel="Lookup relation field"
            onChange={(v) => props.onPatchDraft({ lookupRelationKey: v ?? "" })}
          />
          <ToneInput
            label={zh() ? "目标引用字段 Key" : "Target field key"}
            value={props.draft.lookupTargetKey}
            placeholder="status"
            onChange={(v) => props.onPatchDraft({ lookupTargetKey: v })}
          />
        </View>
      </If>

      <If when={props.kind === "auto_number"}>
        <View class="gap-2" testID="tables-autonumber-config">
          <View class="flex-row items-center gap-2">
            <ToneInput
              class="flex-1"
              label={zh() ? "前缀" : "Prefix"}
              value={props.draft.autoPrefix}
              placeholder="TASK-"
              onChange={(v) => props.onPatchDraft({ autoPrefix: v })}
            />
            <ToneInput
              class="flex-1"
              label={zh() ? "后缀" : "Suffix"}
              value={props.draft.autoSuffix}
              placeholder=""
              onChange={(v) => props.onPatchDraft({ autoSuffix: v })}
            />
            <ToneInput
              class="w-[84px]"
              label={zh() ? "位数" : "Digits"}
              value={String(props.draft.autoDigits)}
              onChange={(v) =>
                props.onPatchDraft({ autoDigits: Math.max(1, Math.min(12, Math.trunc(Number(v) || 4))) })
              }
            />
          </View>
          <ToneButton
            label={
              props.draft.autoIncludeDate
                ? zh() ? "已包含日期 (YYYYMMDD)" : "Includes date (YYYYMMDD)"
                : zh() ? "包含创建日期" : "Include creation date"
            }
            variant="secondary"
            size="sm"
            selected={props.draft.autoIncludeDate}
            onPress={() => props.onPatchDraft({ autoIncludeDate: !props.draft.autoIncludeDate })}
          />
        </View>
      </If>

      <If when={props.kind === "button"}>
        <View class="gap-2" testID="tables-button-config">
          <ToneInput
            label={zh() ? "按钮文案" : "Button label"}
            value={props.draft.buttonLabel}
            placeholder={zh() ? "触发动作" : "Run action"}
            onChange={(v) => props.onPatchDraft({ buttonLabel: v })}
          />
          <StyledSelect
            items={[
              { value: "open_url", title: zh() ? "打开链接模板 (open_url)" : "Open URL template" },
              { value: "ai_fill", title: zh() ? "触发 AI 填充 (ai_fill)" : "Run AI Fill" },
              { value: "workflow", title: zh() ? "运行工作流 (workflow)" : "Trigger Workflow" },
              { value: "webhook", title: zh() ? "发送 Webhook (webhook)" : "Send Webhook" },
            ]}
            value={props.draft.buttonActionType}
            accessibilityLabel="Button action type"
            onChange={(v) => {
              if (v) props.onPatchDraft({ buttonActionType: v as ButtonActionKind });
            }}
          />
          <If when={props.draft.buttonActionType === "open_url"}>
            <ToneInput
              label={zh() ? "URL 模板（支持 {{field}}）" : "URL template ({{field}})"}
              value={props.draft.buttonUrlTemplate}
              placeholder="https://example.com/item/{{id}}"
              onChange={(v) => props.onPatchDraft({ buttonUrlTemplate: v })}
            />
          </If>
          <If when={props.draft.buttonActionType === "workflow"}>
            <ToneInput
              label="Workflow ID"
              value={props.draft.buttonWorkflowId}
              placeholder="workflow UUID"
              onChange={(v) => props.onPatchDraft({ buttonWorkflowId: v })}
            />
          </If>
          <If when={props.draft.buttonActionType === "webhook"}>
            <ToneInput
              label="Webhook URL"
              value={props.draft.buttonWebhookUrl}
              placeholder="https://hooks.example.com/…"
              onChange={(v) => props.onPatchDraft({ buttonWebhookUrl: v })}
            />
          </If>
          <If when={props.draft.buttonActionType === "ai_fill"}>
            <ToneInput
              label={zh() ? "目标 AI 字段 Key" : "Target AI field key"}
              value={props.draft.buttonTargetFieldKey}
              placeholder="ai_summary"
              onChange={(v) => props.onPatchDraft({ buttonTargetFieldKey: v })}
            />
          </If>
        </View>
      </If>

      <If when={props.kind === "ai_field"}>
        <View class="gap-2" testID="tables-aifield-config">
          <ToneInput
            label={zh() ? "AI 填充提示词 (Prompt)" : "AI Fill prompt"}
            value={props.draft.aiPrompt}
            placeholder={zh() ? "根据标题与备注生成一句话摘要…" : "Summarize title and notes…"}
            onChange={(v) => props.onPatchDraft({ aiPrompt: v })}
          />
          <If when={(props.activeTable?.fields.length ?? 0) > 0}>
            <View class="gap-1">
              <Text class="text-[11px] text-ink-tertiary">
                {zh() ? "选择参考源字段：" : "Reference source fields:"}
              </Text>
              <View class="flex-row flex-wrap gap-1">
                <Each of={props.activeTable?.fields ?? []} key={(f) => `aisrc-${f.key}`}>
                  {(fld) => {
                    const picked = () => props.draft.aiSourceFields.includes(fld().key);
                    return (
                      <Button
                        style={MOTION.press}
                        class={`px-2 py-0.5 rounded-[5px] border active:scale-[0.96] ${
                          picked()
                            ? "bg-cobalt/12 border-cobalt/35"
                            : "bg-tint-field border-border hover:bg-tint-strong"
                        }`}
                        onPress={() => {
                          const cur = props.draft.aiSourceFields;
                          const next = cur.includes(fld().key)
                            ? cur.filter((k) => k !== fld().key)
                            : [...cur, fld().key];
                          props.onPatchDraft({ aiSourceFields: next });
                        }}
                      >
                        <Text class={`text-xs ${picked() ? "text-cobalt font-medium" : "text-foreground"}`}>
                          {fld().name}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
