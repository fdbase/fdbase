/**
 * Page title input (with CJK IME composition guard) and W4 `EmptyPageStarter` bar extracted
 * from `PageEditorCanvas`'s `WorkspacePageChrome.headerSlot`.
 * Never snapshots or destructures `props`.
 */
import { type InputRef, type JSX, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import type { WorkspacePageTemplate } from "../../lib/workspaceCreateApi";
import type { ChromeFontSize } from "../workspace/chrome/WorkspacePageChrome";
import {
  EmptyPageStarter,
  type PageTemplateDef,
  type StarterTemplateId,
} from "../workspace/editor/EmptyPageStarter";

export interface PagesEditorHeaderProps {
  title: string;
  fontSize: ChromeFontSize;
  isEmptyPage: boolean;
  pageTemplates?: readonly WorkspacePageTemplate[];
  tablesEnabled?: boolean;
  filesEnabled?: boolean;
  onTitleRef: (ref: InputRef | null) => void;
  onTitleCompositionChange: (composing: boolean) => void;
  onTitleChange: (value: string) => void;
  onTitleSubmit: () => void;
  onConvertToTable: () => void;
  onUploadFile: () => void;
  onApplyTemplate: (tpl: PageTemplateDef | StarterTemplateId) => void;
}

export function PagesEditorHeader(props: PagesEditorHeaderProps): JSX.Element {
  const titleFontSize = () =>
    typographyPrefs().uiFontSize +
    (props.fontSize === "large" ? 22 : props.fontSize === "small" ? 14 : 18);

  return (
    <View class="pl-12 pr-2 pb-2 flex-col gap-1">
      <Input
        ref={(ref) => props.onTitleRef(ref)}
        value={props.title}
        placeholder={t("pages.untitled")}
        accessibilityLabel={t("pages.docTitleA11y")}
        testID="pages-title-input"
        style={{
          fontSize: titleFontSize(),
          lineHeight: titleFontSize() + 8,
          fontWeight: typographyPrefs().headingFontWeight,
          letterSpacing: 0.2,
        }}
        class="text-3xl font-semibold text-foreground placeholder:text-ink-tertiary bg-transparent py-1"
        onCompositionChange={({ composing }) => props.onTitleCompositionChange(composing)}
        onChange={({ value }) => props.onTitleChange(value)}
        onSubmit={() => props.onTitleSubmit()}
      />
      <EmptyPageStarter
        visible={props.isEmptyPage}
        templates={props.pageTemplates}
        tablesEnabled={props.tablesEnabled}
        filesEnabled={props.filesEnabled}
        onConvertToTable={() => props.onConvertToTable()}
        onUploadFile={() => props.onUploadFile()}
        onApplyTemplate={(tpl) => props.onApplyTemplate(tpl)}
      />
    </View>
  );
}
