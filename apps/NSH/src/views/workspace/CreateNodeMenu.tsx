/**
 * CreateNodeMenu — Unified Feishu-style type-picker popover driven by backend `create-options` SSOT.
 *
 * Displays core options (`instant_page`, `instant_table` when enabled, `upload_file`) followed by a
 * clean separator and enabled `extension` workspace_node plugins. Preserves full zh-CN / en locale
 * support, crisp monochrome `<ToneIcon>`, zero Folder clutter, and backward-compatible props.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  resolveWorkspaceCreateIcon,
  testIdForCreateOption,
  type WorkspaceCreateNodeOption,
} from "../../lib/workspaceCreateApi";
import { MOTION, ToneIcon, type ToneIconName } from "../../ui";

export interface CreateNodeMenuOption {
  id: string;
  icon: ToneIconName;
  title: string;
  description?: string;
  testID?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export interface CreateNodeMenuProps {
  parentTitle?: string | null;
  /** Unified backend SSOT options (`GET /api/v1/spaces/{id}/workspace/create-options`). */
  nodeTypes?: readonly WorkspaceCreateNodeOption[];
  kbEnabled?: boolean;
  tablesEnabled?: boolean;
  filesEnabled?: boolean;
  extraOptions?: CreateNodeMenuOption[];
  onCreatePage: () => void;
  onCreateTable: () => void;
  onUploadFile: () => void;
  onCreateExtension?: (option: WorkspaceCreateNodeOption) => void;
  onClose?: () => void;
}

const OPTION_ROW_CLASS =
  "w-full flex-row items-start gap-2.5 rounded-[8px] px-2.5 py-2 hover:bg-tint-field active:bg-tint-strong focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40";

function defaultIconForMode(mode: WorkspaceCreateNodeOption["create_mode"]): ToneIconName {
  switch (mode) {
    case "instant_page":
      return "file-text";
    case "instant_table":
      return "table-2";
    case "upload_file":
      return "upload";
    case "plugin_resource":
      return "blocks";
  }
}

export function CreateNodeMenu(props: CreateNodeMenuProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const trimmedParent = () => (props.parentTitle ?? "").trim();

  const triggerAction = (fn: () => void) => {
    props.onClose?.();
    fn();
  };

  const toMenuOption = (opt: WorkspaceCreateNodeOption): CreateNodeMenuOption => ({
    id: `${opt.group}:${opt.provider_plugin}:${opt.node_kind}`,
    icon: resolveWorkspaceCreateIcon(opt.icon, defaultIconForMode(opt.create_mode)),
    title: (isEn() ? opt.title_en : opt.title_zh) || opt.node_kind,
    description: (isEn() ? opt.description_en : opt.description_zh) || undefined,
    testID: testIdForCreateOption(opt),
    onSelect: () => {
      if (opt.create_mode === "instant_page") {
        props.onCreatePage();
      } else if (opt.create_mode === "instant_table") {
        props.onCreateTable();
      } else if (opt.create_mode === "upload_file") {
        props.onUploadFile();
      } else {
        props.onCreateExtension?.(opt);
      }
    },
  });

  const coreOptions = (): CreateNodeMenuOption[] => {
    if (props.nodeTypes !== undefined) {
      return props.nodeTypes.filter((o) => o.group === "core").map(toMenuOption);
    }
    const items: CreateNodeMenuOption[] = [];
    const showPage = props.kbEnabled ?? true;
    const showTable = props.tablesEnabled ?? true;
    const showFile = props.filesEnabled ?? showPage;
    if (showPage) {
      items.push({
        id: "core:page",
        icon: "file-text",
        title: t("workspace.newPage"),
        description: isEn()
          ? "Block notes, specs, and live embeds"
          : "撰写块级文档、笔记与嵌入式内容",
        testID: "workspace-create-page",
        onSelect: () => props.onCreatePage(),
      });
    }
    if (showTable) {
      items.push({
        id: "core:table",
        icon: "table-2",
        title: t("workspace.newTable"),
        description: isEn()
          ? "Grid, kanban, gallery, and calendar views"
          : "网格、看板、画廊与日历多视图数据表",
        testID: "workspace-create-table",
        onSelect: () => props.onCreateTable(),
      });
    }
    if (showFile) {
      items.push({
        id: "core:file",
        icon: "upload",
        title: t("workspace.uploadFile"),
        description: isEn()
          ? "Import PDFs, images, or docs into the tree"
          : "导入 PDF、图片或资料并挂入知识树",
        testID: "workspace-create-file",
        onSelect: () => props.onUploadFile(),
      });
    }
    return items;
  };

  const extensionOptions = (): CreateNodeMenuOption[] => {
    const dynamicExt =
      props.nodeTypes !== undefined
        ? props.nodeTypes.filter((o) => o.group === "extension").map(toMenuOption)
        : [];
    const manualExtras = props.extraOptions ?? [];
    if (manualExtras.length === 0) return dynamicExt;
    const seen = new Set(dynamicExt.map((o) => o.testID ?? o.id));
    return [...dynamicExt, ...manualExtras.filter((o) => !seen.has(o.testID ?? o.id))];
  };

  const hasCore = () => coreOptions().length > 0;
  const hasExtensions = () => extensionOptions().length > 0;
  const hasAny = () => hasCore() || hasExtensions();

  return (
    <View class="w-full min-w-[236px] flex-col gap-0.5" testID="workspace-create-node-menu">
      <If when={trimmedParent().length > 0}>
        <View
          class="px-2.5 pt-1 pb-1.5 mb-0.5 border-b border-border"
          testID="workspace-create-parent-header"
        >
          <Text class="text-xs text-ink-tertiary truncate">
            {isEn()
              ? `New inside "${trimmedParent()}"`
              : `在「${trimmedParent()}」下新建`}
          </Text>
        </View>
      </If>

      <Each of={coreOptions()} key={(opt) => opt.id}>
        {(opt) => (
          <Button
            testID={opt().testID ?? `workspace-create-core-${opt().id}`}
            disabled={opt().disabled}
            style={MOTION.hover}
            class={OPTION_ROW_CLASS}
            onPress={() => triggerAction(opt().onSelect)}
          >
            <View class="mt-0.5 shrink-0">
              <ToneIcon name={opt().icon} size={15} class="tint-ink-secondary" />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-base font-medium text-foreground truncate">{opt().title}</Text>
              <If when={Boolean(opt().description)}>
                <Text class="text-sm text-ink-tertiary truncate">{opt().description}</Text>
              </If>
            </View>
          </Button>
        )}
      </Each>

      <If when={hasExtensions()}>
        <If when={hasCore()}>
          <View class="h-[1px] bg-border my-1" testID="workspace-create-extension-separator" />
        </If>
        <Each of={extensionOptions()} key={(opt) => opt.id}>
          {(opt) => (
            <Button
              testID={opt().testID ?? `workspace-create-extra-${opt().id}`}
              disabled={opt().disabled}
              style={MOTION.hover}
              class={OPTION_ROW_CLASS}
              onPress={() => triggerAction(opt().onSelect)}
            >
              <View class="mt-0.5 shrink-0">
                <ToneIcon name={opt().icon} size={15} class="tint-ink-secondary" />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-base font-medium text-foreground truncate">{opt().title}</Text>
                <If when={Boolean(opt().description)}>
                  <Text class="text-sm text-ink-tertiary truncate">{opt().description}</Text>
                </If>
              </View>
            </Button>
          )}
        </Each>
      </If>

      <If when={!hasAny()}>
        <View class="px-2.5 py-4 items-center">
          <Text class="text-xs text-ink-tertiary">
            {isEn() ? "No creation modules enabled" : "当前空间未启用可新建的知识模块"}
          </Text>
        </View>
      </If>
    </View>
  );
}
