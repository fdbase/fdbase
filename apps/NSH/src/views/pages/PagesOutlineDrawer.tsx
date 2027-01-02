/**
 * Outline, Embeds, WikiLinks & Backlinks drawer extracted from `PageEditorCanvas`.
 * Purely presentational; navigation side effects are injected via callbacks.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { MOTION, ToneSheet } from "../../ui";
import type { DocHeadingPosition, FdbEmbedItem } from "../workspace/editor/editorHelpers";
import { editorCopy, formatEditorText } from "../workspace/editor/editorI18n";
import type { PageBacklink } from "../workspace/workspaceData";

export interface PagesOutlineDrawerProps {
  open: boolean;
  pageTitle: string;
  headings: DocHeadingPosition[];
  activeHeadingIndex: number;
  fdbEmbeds: FdbEmbedItem[];
  wikiLinks: string[];
  backlinks: PageBacklink[];
  onClose: () => void;
  onJumpToHeading: (heading: DocHeadingPosition) => void;
  onOpenEmbed: (uri: string) => void;
  onOpenWikiLink: (target: string) => void;
  onSelectBacklink: (pageId: string) => void;
}

export function PagesOutlineDrawer(props: PagesOutlineDrawerProps): JSX.Element {
  return (
    <ToneSheet
      open={props.open}
      title={t("pages.outlineAndBacklinks")}
      subtitle={props.pageTitle}
      widthClass="w-[360px]"
      onClose={() => props.onClose()}
    >
      <View class="gap-2" testID="pages-outline-section">
        <Text class="text-sm font-medium text-ink-tertiary">{t("pages.outline")}</Text>
        <If
          when={props.headings.length > 0}
          else={<Text class="text-sm text-ink-tertiary">{t("pages.noHeadings")}</Text>}
        >
          <View class="gap-0.5">
            <Each of={props.headings} key={(h) => h.id}>
              {(heading) => {
                const isActiveHeading = () => props.activeHeadingIndex === heading().index;
                return (
                  <Button
                    testID={`pages-outline-heading-${heading().index}`}
                    accessibilityLabel={formatEditorText(editorCopy().outlineJumpA11y, {
                      text: heading().text,
                    })}
                    selected={isActiveHeading()}
                    style={{
                      ...MOTION.hover,
                      paddingLeft: 8 + (heading().level - 1) * 14,
                    }}
                    class={`py-1.5 pr-2 rounded-[6px] items-start focus-visible:outline-2 focus-visible:outline-ring ${
                      isActiveHeading()
                        ? "bg-tint-strong"
                        : "hover:bg-tint-field active:bg-tint-strong"
                    }`}
                    onPress={() => props.onJumpToHeading(heading())}
                  >
                    <Text
                      class={`text-base truncate ${
                        isActiveHeading() ? "font-medium text-foreground" : "text-foreground"
                      }`}
                    >
                      {heading().text}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      <If when={props.fdbEmbeds.length > 0}>
        <View class="gap-2 pt-3 border-t border-border" testID="pages-embeds-section">
          <Text class="text-sm font-medium text-ink-tertiary">{editorCopy().embedsSection}</Text>
          <View class="gap-1.5">
            <Each of={props.fdbEmbeds} key={(emb) => emb.uri}>
              {(emb) => (
                <Button
                  testID={`pages-embed-${emb().uri}`}
                  accessibilityLabel={formatEditorText(editorCopy().openEmbedA11y, {
                    uri: emb().uri,
                  })}
                  style={MOTION.press}
                  class="rounded-[10px] bg-surface border border-border px-3 py-2 flex-row items-center justify-between gap-2 hover:bg-tint-field active:scale-[0.98]"
                  onPress={() => props.onOpenEmbed(emb().uri)}
                >
                  <Text class="text-xs font-mono text-cobalt truncate flex-1">{emb().uri}</Text>
                  <If when={Boolean(emb().view)}>
                    <Text class="text-xs text-ink-tertiary">{emb().view ?? ""}</Text>
                  </If>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={props.wikiLinks.length > 0}>
        <View class="gap-2 pt-3 border-t border-border">
          <Text class="text-sm font-medium text-ink-tertiary">{t("pages.wikilinks")}</Text>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={props.wikiLinks} key={(link) => link}>
              {(link) => (
                <Button
                  testID={`pages-wikilink-${link()}`}
                  accessibilityLabel={t("pages.jumpToA11y", { target: link() })}
                  style={MOTION.press}
                  class="px-2.5 py-1 rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
                  onPress={() => props.onOpenWikiLink(link())}
                >
                  <Text class="text-xs font-medium text-cobalt">{`[[${link()}]]`}</Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      <View class="gap-2 pt-3 border-t border-border" testID="pages-backlinks-section">
        <Text class="text-sm font-medium text-ink-tertiary">{t("pages.backlinks")}</Text>
        <If
          when={props.backlinks.length > 0}
          else={<Text class="text-sm text-ink-tertiary">{t("pages.noBacklinks")}</Text>}
        >
          <View class="gap-1.5">
            <Each of={props.backlinks} key={(b) => b.pageId}>
              {(link) => (
                <Button
                  testID={`pages-backlink-${link().pageId}`}
                  accessibilityLabel={t("home.openDocA11y", { title: link().pageTitle })}
                  style={MOTION.press}
                  class="rounded-[12px] bg-surface p-3 gap-1 items-start hover:bg-tint-field active:scale-[0.98]"
                  onPress={() => props.onSelectBacklink(link().pageId)}
                >
                  <Text class="text-base font-medium text-foreground">{link().pageTitle}</Text>
                  <Text class="text-sm text-ink-secondary line-clamp-2">{link().snippet}</Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </View>
    </ToneSheet>
  );
}
