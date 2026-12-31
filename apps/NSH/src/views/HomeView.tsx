/**
 * HomeView — Calm, minimal workspace entry aligned with Codync & Tone UI.
 * Displays ONLY real workspace items (recent documents, tables, conversations) + 1 primary CTA.
 * Height-stable loading skeleton (zero layout shift), tactile hover/press states, direct item jump.
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import {
  activeSpace,
  activeSpaceId,
  dataRefreshTick,
  navigate,
  newItemRequest,
  pushToast,
} from "../lib/store";
import type { ConversationItem, KbNode, TableSchema } from "../lib/types";
import { animateLayout, G2, MOTION, ToneButton, ToneDialog, ToneEmpty, ToneIcon, ToneInput } from "../ui";
import { formatShortDateTime } from "./workspace/workspaceData";

export function HomeView(): JSX.Element {
  const docs = signal<KbNode[]>([]);
  const tables = signal<TableSchema[]>([]);
  const conversations = signal<ConversationItem[]>([]);
  const loading = signal<boolean>(true);
  const loadError = signal<string | null>(null);

  // Per-field controlled signals (#7538)
  const createOpen = signal<boolean>(false);
  const draftPageTitle = signal<string>("");
  const creating = signal<boolean>(false);
  const createError = signal<string | null>(null);

  const loadWorkspace = async (spaceId: string) => {
    loading.set(true);
    loadError.set(null);
    try {
      const [docsRes, tablesRes, convsRes] = await Promise.allSettled([
        apiClient.listKbDocuments(spaceId),
        apiClient.listTables(spaceId),
        apiClient.listConversations(spaceId),
      ]);
      animateLayout(160);
      const errors: string[] = [];
      if (docsRes.status === "fulfilled") {
        docs.set(docsRes.value);
      } else {
        docs.set([]);
        errors.push(
          docsRes.reason instanceof Error ? docsRes.reason.message : String(docsRes.reason),
        );
      }
      if (tablesRes.status === "fulfilled") {
        tables.set(tablesRes.value.tables ?? []);
      } else {
        tables.set([]);
        errors.push(
          tablesRes.reason instanceof Error ? tablesRes.reason.message : String(tablesRes.reason),
        );
      }
      if (convsRes.status === "fulfilled") {
        conversations.set(convsRes.value.conversations ?? []);
      } else {
        conversations.set([]);
        errors.push(
          convsRes.reason instanceof Error ? convsRes.reason.message : String(convsRes.reason),
        );
      }
      if (errors.length > 0) {
        loadError.set(errors[0] || t("home.loadFailed"));
      }
    } catch (err) {
      loadError.set(err instanceof Error ? err.message : t("home.loadFailed"));
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadWorkspace(spaceId));
  });

  const openCreateDialog = () => {
    draftPageTitle.set("");
    createError.set(null);
    createOpen.set(true);
  };

  // Observe global contextual ⌘N signal when on Home
  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "home") {
        void Promise.resolve().then(() => openCreateDialog());
      }
    }
  });

  const recentDocs = computed<KbNode[]>(() =>
    [...docs()]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 8),
  );

  const recentTables = computed<TableSchema[]>(() =>
    [...tables()]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 5),
  );

  const recentConversations = computed<ConversationItem[]>(() =>
    [...conversations()]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 5),
  );

  const openNode = (node: KbNode) => {
    if (node.kind === "file") {
      navigate("files", { fileId: node.id });
    } else {
      navigate("pages", { pageId: node.id });
    }
  };

  const handleCreatePage = async () => {
    const title = draftPageTitle().trim();
    if (!title) {
      createError.set(t("home.enterTitle"));
      return;
    }
    creating.set(true);
    createError.set(null);
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title,
        kind: "page",
        content_markdown: "",
      });
      animateLayout(160);
      docs.update((list) => [created, ...list]);
      createOpen.set(false);
      draftPageTitle.set("");
      navigate("pages", { pageId: created.id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("home.createDocFailed");
      createError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creating.set(false);
    }
  };

  return (
    <View class="flex-1 bg-background" testID="home-view">
      <Scroll class="flex-1" contentClass="px-8 py-8 gap-8 max-w-[780px] w-full self-center">
        {/* Single-row Header: Space title + 1 primary CTA */}
        <View class="flex-row items-center justify-between gap-4">
          <Text class="text-2xl font-semibold text-foreground" testID="home-space-title">
            {activeSpace().name}
          </Text>
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("home.newChat")}
              variant="ghost"
              size="md"
              testID="home-quick-agent"
              onPress={() => navigate("agent")}
            />
            <ToneButton
              label={t("home.newDoc")}
              variant="primary"
              size="md"
              testID="home-create-page-btn"
              onPress={openCreateDialog}
            />
          </View>
        </View>

        <If when={Boolean(loadError())}>
          <View
            style={G2}
            class="rounded-[14px] bg-surface px-4 py-3 flex-row items-center justify-between"
          >
            <Text class="text-sm text-destructive">{loadError() ?? ""}</Text>
            <ToneButton
              label={t("common.retry")}
              variant="ghost"
              size="sm"
              onPress={() => void loadWorkspace(activeSpaceId())}
            />
          </View>
        </If>

        {/* Recent Documents */}
        <View class="gap-2">
          <View class="flex-row items-center justify-between px-1">
            <Text class="text-xs font-medium text-ink-tertiary">{t("home.recentDocs")}</Text>
            <If when={recentDocs().length > 0}>
              <ToneButton
                label={t("common.all")}
                variant="ghost"
                size="sm"
                testID="home-open-pages"
                onPress={() => navigate("pages")}
              />
            </If>
          </View>

          <If
            when={!loading() || recentDocs().length > 0}
            else={
              <View style={G2} class="rounded-[16px] bg-surface p-1.5 gap-1">
                <View style={G2} class="h-[40px] rounded-[10px] bg-tint-group" />
                <View style={G2} class="h-[40px] rounded-[10px] bg-tint-group" />
                <View style={G2} class="h-[40px] rounded-[10px] bg-tint-group" />
              </View>
            }
          >
            <If
              when={recentDocs().length > 0}
              else={
                <ToneEmpty
                  title={t("home.noDocs")}
                  actionLabel={t("home.newDoc")}
                  onAction={openCreateDialog}
                />
              }
            >
              <View style={G2} class="rounded-[16px] bg-surface p-1.5 gap-0.5">
                <Each of={recentDocs()} key={(doc) => doc.id}>
                  {(doc) => (
                    <Button
                      testID={`home-recent-${doc().id}`}
                      accessibilityLabel={t("home.openDocA11y", { title: doc().title })}
                      style={MOTION.press}
                      class="flex-row items-center justify-between gap-3 px-3 py-2.5 rounded-[10px] hover:bg-tint-field active:bg-tint-strong active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => openNode(doc())}
                    >
                      <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                        <ToneIcon
                          name={doc().kind === "file" ? "folder" : "file-text"}
                          size={15}
                        />
                        <Text class="text-sm text-foreground truncate flex-1">
                          {doc().title}
                        </Text>
                      </View>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {formatShortDateTime(doc().updated_at)}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </If>
        </View>

        {/* Data Tables (only shown when real tables exist) */}
        <If when={recentTables().length > 0}>
          <View class="gap-2">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-medium text-ink-tertiary">{t("home.tables")}</Text>
              <ToneButton
                label={t("common.all")}
                variant="ghost"
                size="sm"
                testID="home-open-tables"
                onPress={() => navigate("tables")}
              />
            </View>
            <View style={G2} class="rounded-[16px] bg-surface p-1.5 gap-0.5">
              <Each of={recentTables()} key={(tb) => tb.id}>
                {(tbl) => (
                  <Button
                    testID={`home-table-${tbl().id}`}
                    accessibilityLabel={t("home.openTableA11y", { name: tbl().name })}
                    style={MOTION.press}
                    class="flex-row items-center justify-between gap-3 px-3 py-2.5 rounded-[10px] hover:bg-tint-field active:bg-tint-strong active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={() => navigate("tables", { tableId: tbl().id })}
                  >
                    <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                      <ToneIcon name="table-2" size={15} />
                      <Text class="text-sm text-foreground truncate flex-1">
                        {tbl().name}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {formatShortDateTime(tbl().updated_at)}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* Recent Conversations (only shown when real conversations exist) */}
        <If when={recentConversations().length > 0}>
          <View class="gap-2">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-medium text-ink-tertiary">{t("home.recentChats")}</Text>
              <ToneButton
                label={t("common.all")}
                variant="ghost"
                size="sm"
                testID="home-open-agent"
                onPress={() => navigate("agent")}
              />
            </View>
            <View style={G2} class="rounded-[16px] bg-surface p-1.5 gap-0.5">
              <Each of={recentConversations()} key={(c) => c.id}>
                {(conv) => (
                  <Button
                    testID={`home-conv-${conv().id}`}
                    accessibilityLabel={t("home.openChatA11y", { title: conv().title })}
                    style={MOTION.press}
                    class="flex-row items-center justify-between gap-3 px-3 py-2.5 rounded-[10px] hover:bg-tint-field active:bg-tint-strong active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={() => navigate("agent", { conversationId: conv().id })}
                  >
                    <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                      <ToneIcon name="message-square" size={15} />
                      <Text class="text-sm text-foreground truncate flex-1">
                        {conv().title}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {formatShortDateTime(conv().updated_at)}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>

      {/* Quick Create Page Dialog */}
      <ToneDialog
        open={createOpen()}
        title={t("home.newDoc")}
        testID="home-create-page-dialog"
        onClose={() => createOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => createOpen.set(false)} />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creating()}
              testID="home-confirm-create-page"
              onPress={() => void handleCreatePage()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("home.titleLabel")}
          value={draftPageTitle()}
          placeholder={t("home.titlePlaceholder")}
          error={createError()}
          autoFocus={true}
          testID="home-create-page-input"
          onChange={(v) => {
            draftPageTitle.set(v);
            if (createError()) createError.set(null);
          }}
          onSubmit={() => void handleCreatePage()}
        />
      </ToneDialog>
    </View>
  );
}
