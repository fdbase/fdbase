/**
 * EmptyPageStarter (W4) — Restrained Tone UI starter bar mounted strictly via `<If when={isVisible()}>`
 * below an empty page's title. Lets the user keep typing seamlessly, convert the page in-place to a
 * database table, upload a file, or apply one of the dynamic `create-options` starter templates
 * (defaulting to Meeting Notes / Project Spec / Weekly Review / Decision Log).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../../lib/i18n";
import {
  DEFAULT_WORKSPACE_PAGE_TEMPLATES,
  resolveWorkspaceCreateIcon,
  type WorkspacePageTemplate,
} from "../../../lib/workspaceCreateApi";
import { G2, MOTION, ToneIcon, type ToneIconName } from "../../../ui";
import { editorCopy } from "./editorI18n";

export type StarterTemplateId = "meeting" | "prd" | "weekly" | "decision";
export type PageTemplateId =
  | "meeting-notes"
  | "project-spec"
  | "weekly-review"
  | "decision-log"
  | (string & {});

export interface PageTemplateDef {
  id: PageTemplateId;
  templateId: StarterTemplateId;
  icon: ToneIconName;
  title: string;
  description: string;
  suggestedTitle: string;
  markdown: string;
}

function starterTemplateIdFor(id: string): StarterTemplateId {
  switch (id) {
    case "meeting-notes":
      return "meeting";
    case "project-spec":
      return "prd";
    case "weekly-review":
      return "weekly";
    case "decision-log":
      return "decision";
    default:
      return "meeting";
  }
}

/** Converts backend `WorkspacePageTemplate[]` into localized `PageTemplateDef[]`. */
export function resolveEmptyPageTemplates(
  templates?: readonly WorkspacePageTemplate[] | null,
): readonly PageTemplateDef[] {
  const source =
    templates && templates.length > 0 ? templates : DEFAULT_WORKSPACE_PAGE_TEMPLATES;
  const isEn = resolvedLocale() === "en";
  return source.map((tpl) => ({
    id: tpl.id,
    templateId: starterTemplateIdFor(tpl.id),
    icon: resolveWorkspaceCreateIcon(tpl.icon, "file-text"),
    title: (isEn ? tpl.title_en : tpl.title_zh) || tpl.id,
    description: (isEn ? tpl.description_en : tpl.description_zh) || "",
    suggestedTitle:
      (isEn ? tpl.suggested_title_en : tpl.suggested_title_zh) ||
      (isEn ? tpl.title_en : tpl.title_zh) ||
      tpl.id,
    markdown: tpl.content_markdown,
  }));
}

export function getEmptyPageTemplates(): readonly PageTemplateDef[] {
  return resolveEmptyPageTemplates(DEFAULT_WORKSPACE_PAGE_TEMPLATES);
}

export interface EmptyPageStarterProps {
  visible?: boolean;
  /** Optional templates from backend `GET /api/v1/spaces/{id}/workspace/create-options`. */
  templates?: readonly WorkspacePageTemplate[];
  onConvertToTable?: () => void;
  onUploadFile?: () => void;
  onApplyTemplate?: (template: PageTemplateDef) => void;
  tablesEnabled?: boolean;
  filesEnabled?: boolean;
  testID?: string;
}

export function EmptyPageStarter(props: EmptyPageStarterProps): JSX.Element {
  const templatesOpen = signal<boolean>(false);

  const isVisible = () => props.visible !== false;
  const tablesEnabled = () => props.tablesEnabled !== false;
  const filesEnabled = () => props.filesEnabled !== false;
  const activeTemplates = () => resolveEmptyPageTemplates(props.templates);

  return (
    <If when={isVisible()}>
      <View
        testID={props.testID ?? "empty-page-starter"}
        class="flex-col gap-2.5 py-2"
      >
        <View class="flex-row flex-wrap items-center gap-2">
          <Text testID="empty-starter-prompt" class="text-sm text-ink-tertiary">
            {editorCopy().starterPrompt}
          </Text>

          <If when={tablesEnabled()}>
            <Button
              testID="empty-starter-table"
              accessibilityLabel={editorCopy().starterTable}
              style={MOTION.press}
              class="h-8 px-2.5 rounded-[7px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => {
                templatesOpen.set(false);
                props.onConvertToTable?.();
              }}
            >
              <ToneIcon name="table-2" size={13} class="tint-ink-secondary" />
              <Text class="text-base font-medium text-foreground">
                {editorCopy().starterTable}
              </Text>
            </Button>
          </If>

          <If when={filesEnabled()}>
            <Button
              testID="empty-starter-file"
              accessibilityLabel={editorCopy().starterUpload}
              style={MOTION.press}
              class="h-8 px-2.5 rounded-[7px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => {
                templatesOpen.set(false);
                props.onUploadFile?.();
              }}
            >
              <ToneIcon name="upload" size={13} class="tint-ink-secondary" />
              <Text class="text-base font-medium text-foreground">
                {editorCopy().starterUpload}
              </Text>
            </Button>
          </If>

          <Button
            testID="empty-starter-templates"
            accessibilityLabel={editorCopy().starterTemplate}
            selected={templatesOpen()}
            style={MOTION.press}
            class={`h-8 px-2.5 rounded-[7px] active:scale-[0.98] flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring ${
              templatesOpen()
                ? "bg-tint-strong border border-outline"
                : "bg-tint-field hover:bg-tint-strong"
            }`}
            onPress={() => templatesOpen.update((open) => !open)}
          >
            <ToneIcon
              name="sparkles"
              size={13}
              class={templatesOpen() ? "tint-foreground" : "tint-ink-secondary"}
            />
            <Text class="text-base font-medium text-foreground">
              {editorCopy().starterTemplate}
            </Text>
          </Button>
        </View>

        <If when={templatesOpen()}>
          <View
            testID="empty-starter-template-picker"
            style={{ ...G2, ...MOTION.popover }}
            class="rounded-[12px] bg-surface border border-border p-3 flex-col gap-2"
          >
            <Text class="text-sm font-medium text-ink-tertiary">
              {editorCopy().starterTemplatesHeading}
            </Text>
            <View class="flex-row flex-wrap gap-2">
              <Each of={activeTemplates()} key={(tpl) => tpl.id}>
                {(tpl) => (
                  <Button
                    testID={`empty-starter-template-${tpl().id}`}
                    accessibilityLabel={tpl().title}
                    style={MOTION.press}
                    class="flex-1 min-w-[180px] p-2.5 rounded-[9px] bg-background border border-border hover:bg-tint-field active:scale-[0.99] flex-col items-start gap-1 focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={() => {
                      const picked = tpl();
                      templatesOpen.set(false);
                      props.onApplyTemplate?.(picked);
                    }}
                  >
                    <View class="flex-row items-center gap-1.5">
                      <ToneIcon name={tpl().icon} size={14} class="tint-ink-secondary" />
                      <Text class="text-base font-medium text-foreground">{tpl().title}</Text>
                    </View>
                    <Text class="text-sm text-ink-tertiary">{tpl().description}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}
