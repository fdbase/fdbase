/**
 * CreateNodeMenu — Unified type-picker menu for creating workspace nodes (W4).
 *
 * Reusable inside both the sidebar topbar `+` Popover and any tree-row hover `+` Popover.
 * Displays crisp monochrome `<ToneIcon>`, clear action title, and concise 1-line description
 * with zero Folder clutter (everything nests universally) and zero Emoji.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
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
  kbEnabled?: boolean;
  tablesEnabled?: boolean;
  filesEnabled?: boolean;
  extraOptions?: CreateNodeMenuOption[];
  onCreatePage: () => void;
  onCreateTable: () => void;
  onUploadFile: () => void;
  onClose?: () => void;
}

const OPTION_ROW_CLASS =
  "w-full flex-row items-start gap-2.5 rounded-[8px] px-2.5 py-2 hover:bg-tint-field active:bg-tint-strong focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40";

export function CreateNodeMenu(props: CreateNodeMenuProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const showPage = () => props.kbEnabled ?? true;
  const showTable = () => props.tablesEnabled ?? true;
  const showFile = () => props.filesEnabled ?? (props.kbEnabled ?? true);
  const extras = () => props.extraOptions ?? [];
  const hasBuiltIn = () => showPage() || showTable() || showFile();
  const hasAny = () => hasBuiltIn() || extras().length > 0;
  const trimmedParent = () => (props.parentTitle ?? "").trim();

  const triggerAction = (fn: () => void) => {
    props.onClose?.();
    fn();
  };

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

      <If when={showPage()}>
        <Button
          testID="workspace-create-page"
          style={MOTION.hover}
          class={OPTION_ROW_CLASS}
          onPress={() => triggerAction(props.onCreatePage)}
        >
          <View class="mt-0.5 shrink-0">
            <ToneIcon name="file-text" size={15} class="tint-ink-secondary" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-medium text-foreground truncate">
              {t("workspace.newPage")}
            </Text>
            <Text class="text-xs text-ink-tertiary truncate">
              {isEn()
                ? "Block notes, specs, and live embeds"
                : "撰写块级文档、笔记与嵌入式内容"}
            </Text>
          </View>
        </Button>
      </If>

      <If when={showTable()}>
        <Button
          testID="workspace-create-table"
          style={MOTION.hover}
          class={OPTION_ROW_CLASS}
          onPress={() => triggerAction(props.onCreateTable)}
        >
          <View class="mt-0.5 shrink-0">
            <ToneIcon name="table-2" size={15} class="tint-ink-secondary" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-medium text-foreground truncate">
              {t("workspace.newTable")}
            </Text>
            <Text class="text-xs text-ink-tertiary truncate">
              {isEn()
                ? "Grid, kanban, gallery, and calendar views"
                : "网格、看板、画廊与日历多视图数据表"}
            </Text>
          </View>
        </Button>
      </If>

      <If when={showFile()}>
        <Button
          testID="workspace-create-file"
          style={MOTION.hover}
          class={OPTION_ROW_CLASS}
          onPress={() => triggerAction(props.onUploadFile)}
        >
          <View class="mt-0.5 shrink-0">
            <ToneIcon name="upload" size={15} class="tint-ink-secondary" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-medium text-foreground truncate">
              {t("workspace.uploadFile")}
            </Text>
            <Text class="text-xs text-ink-tertiary truncate">
              {isEn()
                ? "Import PDFs, images, or docs into the tree"
                : "导入 PDF、图片或资料并挂入知识树"}
            </Text>
          </View>
        </Button>
      </If>

      <If when={extras().length > 0}>
        <If when={hasBuiltIn()}>
          <View class="h-[1px] bg-border my-1" />
        </If>
        <Each of={extras()} key={(opt) => opt.id}>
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
                <Text class="text-sm font-medium text-foreground truncate">{opt().title}</Text>
                <If when={Boolean(opt().description)}>
                  <Text class="text-xs text-ink-tertiary truncate">{opt().description}</Text>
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
