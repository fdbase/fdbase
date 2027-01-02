/**
 * Isolated headless test harness for `WorkspacePageChrome` (W2, W3, W6, W7, W13):
 * Exercises 3-state save status, `<` `>` history nav, `headerInsetClass`,
 * `pageWidth` (`narrow` | `wide`), `fontSize` (`small` | `default` | `large`),
 * `onOpenHistory`, safe `•••` delete, conditional cover actions, and monochrome IconPicker.
 */
import { mount, signal, Text, View } from "nsh";
import { ToneButton, ToneToastHost } from "../../../ui";
import {
  type ChromeFontSize,
  type ChromePageWidth,
  WorkspacePageChrome,
} from "./WorkspacePageChrome";

function ChromeTestHarness() {
  const icon = signal<string | null>(null);
  const coverUrl = signal<string | null>(null);
  const coverPosition = signal<number>(0.5);
  const isPinned = signal<boolean>(false);
  const saveStatus = signal<"saved" | "dirty" | "saving">("saved");
  const pageWidth = signal<ChromePageWidth>("narrow");
  const fontSize = signal<ChromeFontSize>("default");
  const historyOpened = signal<number>(0);
  const deleteCount = signal<number>(0);
  const navIndex = signal<number>(1);
  const navStack = ["doc-a", "doc-b", "doc-c"];

  return (
    <View class="flex-1 bg-background flex-col" testID="chrome-harness">
      <View class="flex-row items-center gap-1.5 px-3 py-1.5 border-b border-border bg-surface">
        <ToneButton
          label="Status:saving"
          size="sm"
          variant="ghost"
          testID="harness-status-saving"
          onPress={() => saveStatus.set("saving")}
        />
        <ToneButton
          label="Status:dirty"
          size="sm"
          variant="ghost"
          testID="harness-status-dirty"
          onPress={() => saveStatus.set("dirty")}
        />
        <ToneButton
          label="Status:saved"
          size="sm"
          variant="ghost"
          testID="harness-status-saved"
          onPress={() => saveStatus.set("saved")}
        />
        <Text class="text-xs text-ink-tertiary ml-auto" testID="harness-state-summary">
          {`width:${pageWidth()}|font:${fontSize()}|hist:${historyOpened()}|del:${deleteCount()}|nav:${navStack[navIndex()]}`}
        </Text>
      </View>

      <WorkspacePageChrome
        breadcrumbs={[
          { id: "root", title: "产品规划" },
          { id: navStack[navIndex()], title: "架构设计", icon: icon() },
        ]}
        icon={icon()}
        coverUrl={coverUrl()}
        coverPosition={coverPosition()}
        isPinned={isPinned()}
        saveStatus={saveStatus()}
        updatedAt="2026-05-01T10:30:00.000Z"
        shareUri="fdb://default/page/doc-arch"
        pageWidth={pageWidth()}
        onChangePageWidth={(w) => pageWidth.set(w)}
        fontSize={fontSize()}
        onChangeFontSize={(sz) => fontSize.set(sz)}
        onOpenHistory={() => historyOpened.update((n) => n + 1)}
        canNavigateBack={navIndex() > 0}
        canNavigateForward={navIndex() < navStack.length - 1}
        onNavigateBack={() => navIndex.update((i) => Math.max(0, i - 1))}
        onNavigateForward={() => navIndex.update((i) => Math.min(navStack.length - 1, i + 1))}
        headerInsetClass="pl-12 pr-2"
        onChangeIcon={(next) => icon.set(next)}
        onChangeCover={(url, pos) => {
          coverUrl.set(url);
          if (pos !== undefined) coverPosition.set(pos);
        }}
        onTogglePin={() => isPinned.update((v) => !v)}
        onDelete={() => deleteCount.update((n) => n + 1)}
        headerSlot={
          <View class="pl-12 pr-2 pb-2" testID="harness-title-slot">
            <Text class="text-2xl font-semibold text-foreground">架构设计文档</Text>
          </View>
        }
      >
        <View class="flex-1 px-10 py-4" testID="harness-body-slot">
          <Text class="text-base text-ink-secondary">正文内容区域</Text>
        </View>
      </WorkspacePageChrome>

      <ToneToastHost />
    </View>
  );
}

mount(ChromeTestHarness);
