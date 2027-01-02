/**
 * TableFormView.tsx — Feishu-parity Form View (Builder + Live Fillable Internal Form +
 * Public Share Link Generator).
 * Persists `form_config` (`title`, `description`, `visible_field_keys`, `required_field_keys`,
 * `submit_label`, `success_message`, `allow_public_submit`) onto the active table view.
 */
import { Clipboard, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient, getApiOrigin } from "../../lib/api";
import { resolvedLocale } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  TableCellValue,
  TableField,
  TableFormConfig,
  TableRecord,
  TableSchema,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon, ToneInput } from "../../ui";
import {
  type ExtendedFieldMeta,
  isComputedOrSystemField,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
  type SpaceMemberOption,
} from "./tableContract";
import { TableFieldWidgetEditor } from "./TableFieldWidgets";
import { parseInlineCellInput } from "./tableGridHelpers";

export interface TableFormViewProps {
  spaceId: string;
  table: TableSchema;
  siblingTables: readonly TableSchema[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers: readonly SpaceMemberOption[];
  formConfig: TableFormConfig | null | undefined;
  viewLocked?: boolean;
  onSaveFormConfig: (next: TableFormConfig) => Promise<void> | void;
  onSubmitRecord: (cells: Record<string, TableCellValue>) => Promise<boolean>;
  onEnsureRelatedRecords: (tableId: string) => void;
  onEnsureFieldOption: (field: TableField, optionLabel: string) => Promise<boolean>;
}

export function TableFormView(props: TableFormViewProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const configOpen = signal<boolean>(false);
  const draftCells = signal<Record<string, TableCellValue>>({});
  const submitting = signal<boolean>(false);
  const submitted = signal<boolean>(false);
  const validationError = signal<string | null>(null);
  const shareUrl = signal<string | null>(null);
  const creatingShare = signal<boolean>(false);

  // Builder draft signals synced from props.formConfig
  const cfgTitle = signal<string>("");
  const cfgDesc = signal<string>("");
  const cfgSubmitLabel = signal<string>("");
  const cfgSuccessMsg = signal<string>("");
  const cfgAllowPublic = signal<boolean>(false);
  const cfgVisibleKeys = signal<string[]>([]);
  const cfgRequiredKeys = signal<string[]>([]);

  const editableFields = computed<TableField[]>(() =>
    props.table.fields.filter((f) => {
      const k = resolveExtendedFieldKind(f, props.fieldMetaByKey[f.key]);
      return !isComputedOrSystemField(k);
    }),
  );

  effect(() => {
    const fc = props.formConfig;
    const allEditable = editableFields().map((f) => f.key);
    cfgTitle.set(fc?.title ?? props.table.name);
    cfgDesc.set(fc?.description ?? (props.table.description ?? ""));
    cfgSubmitLabel.set(fc?.submit_label ?? (zh() ? "提交表单" : "Submit"));
    cfgSuccessMsg.set(fc?.success_message ?? (zh() ? "提交成功，感谢填写！" : "Submitted successfully!"));
    cfgAllowPublic.set(Boolean(fc?.allow_public_submit));
    cfgVisibleKeys.set(
      fc?.visible_field_keys && fc.visible_field_keys.length > 0
        ? fc.visible_field_keys.filter((k) => allEditable.includes(k))
        : allEditable,
    );
    cfgRequiredKeys.set(fc?.required_field_keys ?? []);
  });

  const visibleFormFields = computed<TableField[]>(() => {
    const allowed = new Set(cfgVisibleKeys());
    if (allowed.size === 0) return editableFields();
    return editableFields().filter((f) => allowed.has(f.key));
  });

  const isFieldRequired = (field: TableField): boolean =>
    Boolean(field.required) || cfgRequiredKeys().includes(field.key);

  const syntheticRecord = computed<TableRecord>(() => ({
    id: "form-draft",
    table_id: props.table.id,
    cells: draftCells() as TableRecord["cells"],
    updated_at: "",
  }));

  const handleSaveConfig = async () => {
    if (props.viewLocked) {
      pushToast({
        title: zh() ? "当前视图已锁定，请先解锁再修改配置" : "View is locked; unlock before editing",
        severity: "danger",
      });
      return;
    }
    const next: TableFormConfig = {
      title: cfgTitle().trim() || props.table.name,
      description: cfgDesc().trim(),
      submit_label: cfgSubmitLabel().trim() || (zh() ? "提交表单" : "Submit"),
      success_message: cfgSuccessMsg().trim() || (zh() ? "提交成功！" : "Submitted!"),
      allow_public_submit: cfgAllowPublic(),
      visible_field_keys: cfgVisibleKeys(),
      required_field_keys: cfgRequiredKeys(),
    };
    await props.onSaveFormConfig(next);
    pushToast({ title: zh() ? "表单配置已保存" : "Form settings saved", severity: "success" });
  };

  const handleGeneratePublicLink = async () => {
    if (creatingShare()) return;
    creatingShare.set(true);
    try {
      if (!cfgAllowPublic()) {
        cfgAllowPublic.set(true);
        await props.onSaveFormConfig({
          title: cfgTitle().trim() || props.table.name,
          description: cfgDesc().trim(),
          submit_label: cfgSubmitLabel().trim() || (zh() ? "提交表单" : "Submit"),
          success_message: cfgSuccessMsg().trim() || (zh() ? "提交成功！" : "Submitted!"),
          allow_public_submit: true,
          visible_field_keys: cfgVisibleKeys(),
          required_field_keys: cfgRequiredKeys(),
        });
      }
      const res = await apiClient.createTableShareLink({
        space_id: props.spaceId,
        resource_id: props.table.id,
        title: cfgTitle().trim() || props.table.name,
      });
      const origin = getApiOrigin().replace(/\/$/, "");
      const link = `${origin}/api/v1/shares/${encodeURIComponent(res.share_token)}/form`;
      shareUrl.set(link);
      await Clipboard.writeText(link).catch(() => {});
      pushToast({
        title: zh() ? "公开收集链接已生成并复制" : "Public form link created & copied",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "生成分享链接失败" : "Failed to create share link",
        severity: "danger",
      });
    } finally {
      creatingShare.set(false);
    }
  };

  const handleSubmit = async () => {
    validationError.set(null);
    const cells = draftCells();
    for (const field of visibleFormFields()) {
      if (isFieldRequired(field)) {
        const val = cells[field.key];
        const empty =
          val === undefined ||
          val === null ||
          (typeof val === "string" && !val.trim()) ||
          (Array.isArray(val) && val.length === 0);
        if (empty) {
          validationError.set(
            zh() ? `请填写必填字段「${field.name}」` : `Required field "${field.name}" is empty`,
          );
          return;
        }
      }
    }
    submitting.set(true);
    try {
      const ok = await props.onSubmitRecord(cells);
      if (ok) {
        submitted.set(true);
        draftCells.set({});
      }
    } finally {
      submitting.set(false);
    }
  };

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="tables-form-view">
      {/* Top Form Action Bar */}
      <View class="h-11 px-5 border-b border-border bg-surface/60 flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="file-text" size={14} class="tint-ink-secondary" />
          <Text class="text-base font-medium text-ink-secondary">
            {zh() ? "收集表视图" : "Form View"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <ToneButton
            label={configOpen() ? (zh() ? "收起配置" : "Hide builder") : (zh() ? "配置表单" : "Configure form")}
            variant="secondary"
            size="sm"
            testID="tables-form-toggle-config-btn"
            onPress={() => configOpen.update((v) => !v)}
          />
          <ToneButton
            label={zh() ? "生成公开收集链接" : "Generate Public Form Link"}
            variant="primary"
            size="sm"
            busy={creatingShare()}
            testID="tables-form-public-link-btn"
            onPress={() => void handleGeneratePublicLink()}
          />
        </View>
      </View>

      <If when={Boolean(shareUrl())}>
        <View class="px-5 py-2 bg-cobalt/8 border-b border-cobalt/25 flex-row items-center justify-between gap-2">
          <Text class="text-sm font-mono text-cobalt truncate flex-1" testID="tables-form-public-url">
            {shareUrl() ?? ""}
          </Text>
          <ToneButton
            label={zh() ? "复制链接" : "Copy"}
            variant="ghost"
            size="sm"
            onPress={() => {
              if (shareUrl()) void Clipboard.writeText(shareUrl()!);
            }}
          />
        </View>
      </If>

      <View class="flex-1 flex-row overflow-hidden">
        {/* Live Fillable Form Canvas */}
        <Scroll class="flex-1" contentClass="p-6 items-center">
          <View
            style={G2}
            class="w-full max-w-[640px] rounded-[16px] bg-panel border border-border p-6 gap-5"
          >
            <View class="gap-1.5 pb-3 border-b border-border">
              <Text class="text-xl font-bold text-foreground" testID="tables-form-title">
                {cfgTitle() || props.table.name}
              </Text>
              <If when={Boolean(cfgDesc().trim())}>
                <Text class="text-base text-ink-secondary">{cfgDesc()}</Text>
              </If>
            </View>

            <If
              when={!submitted()}
              else={
                <View class="py-8 items-center gap-3" testID="tables-form-success">
                  <ToneIcon name="check" size={24} class="tint-added" />
                  <Text class="text-base font-medium text-foreground">{cfgSuccessMsg()}</Text>
                  <ToneButton
                    label={zh() ? "再提交一条" : "Submit another"}
                    variant="secondary"
                    size="sm"
                    onPress={() => submitted.set(false)}
                  />
                </View>
              }
            >
              <View class="gap-4">
                <Each of={visibleFormFields()} key={(f) => `form-fld-${f.key}`}>
                  {(field) => {
                    const kind = () => resolveExtendedFieldKind(field(), props.fieldMetaByKey[field().key]);
                    const val = () => draftCells()[field().key];
                    const usesTextFallback = () =>
                      kind() === "text" ||
                      kind() === "number" ||
                      kind() === "date" ||
                      kind() === "url" ||
                      kind() === "email";
                    return (
                      <View class="gap-1.5" testID={`tables-form-field-${field().key}`}>
                        <View class="flex-row items-center gap-1.5">
                          <ToneIcon
                            name={resolveExtendedFieldIcon(kind())}
                            size={13}
                            class="tint-ink-tertiary"
                          />
                          <Text class="text-base font-medium text-foreground">{field().name}</Text>
                          <If when={isFieldRequired(field())}>
                            <Text class="text-sm font-bold text-destructive">*</Text>
                          </If>
                        </View>
                        <If
                          when={usesTextFallback()}
                          else={
                            <TableFieldWidgetEditor
                              spaceId={props.spaceId}
                              field={field()}
                              record={syntheticRecord()}
                              value={val()}
                              meta={props.fieldMetaByKey[field().key]}
                              allFields={props.table.fields}
                              siblingTables={props.siblingTables}
                              relatedRecordsByTable={props.relatedRecordsByTable}
                              spaceMembers={props.spaceMembers}
                              onEnsureRelatedRecords={props.onEnsureRelatedRecords}
                              onEnsureFieldOption={props.onEnsureFieldOption}
                              onValueChange={(k, v) =>
                                draftCells.update((prev) => ({ ...prev, [k]: v }))
                              }
                            />
                          }
                        >
                          <ToneInput
                            value={val() !== undefined && val() !== null ? String(val()) : ""}
                            placeholder={field().name}
                            onChange={(v) =>
                              draftCells.update((prev) => ({
                                ...prev,
                                [field().key]: parseInlineCellInput(field(), v),
                              }))
                            }
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>

                <If when={Boolean(validationError())}>
                  <Text class="text-sm font-medium text-destructive" testID="tables-form-error">
                    {validationError() ?? ""}
                  </Text>
                </If>

                <View class="pt-2 flex-row justify-end">
                  <ToneButton
                    label={cfgSubmitLabel() || (zh() ? "提交表单" : "Submit")}
                    variant="primary"
                    busy={submitting()}
                    testID="tables-form-submit-btn"
                    onPress={() => void handleSubmit()}
                  />
                </View>
              </View>
            </If>
          </View>
        </Scroll>

        {/* Right Form Builder Sidebar */}
        <If when={configOpen()}>
          <Scroll
            class="w-[300px] border-l border-border bg-surface/50 shrink-0"
            contentClass="p-4 gap-3"
            testID="tables-form-builder-panel"
          >
            <Text class="text-lg font-semibold text-foreground">
              {zh() ? "表单设置" : "Form Settings"}
            </Text>
            <ToneInput
              label={zh() ? "表单标题" : "Title"}
              value={cfgTitle()}
              onChange={(v) => cfgTitle.set(v)}
            />
            <ToneInput
              label={zh() ? "表单说明" : "Description"}
              value={cfgDesc()}
              onChange={(v) => cfgDesc.set(v)}
            />
            <ToneInput
              label={zh() ? "提交按钮文字" : "Submit button label"}
              value={cfgSubmitLabel()}
              onChange={(v) => cfgSubmitLabel.set(v)}
            />
            <ToneInput
              label={zh() ? "提交成功提示" : "Success message"}
              value={cfgSuccessMsg()}
              onChange={(v) => cfgSuccessMsg.set(v)}
            />
            <ToneButton
              label={
                cfgAllowPublic()
                  ? zh() ? "允许公开匿名提交：已开启" : "Public submit: Enabled"
                  : zh() ? "允许公开匿名提交：已关闭" : "Public submit: Disabled"
              }
              variant="secondary"
              size="sm"
              selected={cfgAllowPublic()}
              onPress={() => cfgAllowPublic.update((v) => !v)}
            />

            <View class="gap-1.5 pt-2 border-t border-border">
              <Text class="text-sm font-medium text-ink-secondary">
                {zh() ? "显示字段与必填控制" : "Visible & Required Fields"}
              </Text>
              <Each of={editableFields()} key={(f) => `fcfg-${f.key}`}>
                {(fld) => {
                  const shown = () => cfgVisibleKeys().includes(fld().key);
                  const req = () => cfgRequiredKeys().includes(fld().key);
                  return (
                    <View class="flex-row items-center justify-between gap-2 px-2 py-1 rounded-[7px] bg-background border border-border/70">
                      <Button
                        style={MOTION.press}
                        class="flex-1 flex-row items-center gap-1.5 min-w-0"
                        onPress={() => {
                          cfgVisibleKeys.update((list) =>
                            list.includes(fld().key)
                              ? list.filter((k) => k !== fld().key)
                              : [...list, fld().key],
                          );
                        }}
                      >
                        <ToneIcon
                          name={shown() ? "eye" : "eye-off"}
                          size={12}
                          class={shown() ? "tint-foreground shrink-0" : "tint-ink-tertiary shrink-0"}
                        />
                        <Text
                          class={`text-base truncate ${shown() ? "text-foreground" : "text-ink-tertiary"}`}
                        >
                          {fld().name}
                        </Text>
                      </Button>
                      <Button
                        class={`px-1.5 py-0.5 rounded-[5px] ${
                          req() ? "bg-destructive/15" : "bg-tint-group hover:bg-tint-field"
                        }`}
                        onPress={() => {
                          cfgRequiredKeys.update((list) =>
                            list.includes(fld().key)
                              ? list.filter((k) => k !== fld().key)
                              : [...list, fld().key],
                          );
                        }}
                      >
                        <Text class={`text-xs font-semibold ${req() ? "text-destructive" : "text-ink-tertiary"}`}>
                          {zh() ? "必填" : "Req"}
                        </Text>
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>

            <ToneButton
              label={zh() ? "保存表单配置" : "Save Form Config"}
              variant="primary"
              size="sm"
              testID="tables-form-save-config-btn"
              onPress={() => void handleSaveConfig()}
            />
          </Scroll>
        </If>
      </View>
    </View>
  );
}
