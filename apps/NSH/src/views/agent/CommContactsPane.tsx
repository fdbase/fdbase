/**
 * CommContactsPane — Holographic contacts sidebar & detail panel (ADR-0012 P1b):
 * `internal` / `external` / `agent` directory (zero bracketed text tags),
 * channel bindings CRUD, contact merge, `ai_profile_json` config & 1-click chat.
 */
import { computed, type JSX, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CommConversationItem, CommIdentityKind, CommIdentityView, CommProtocol } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import type { BotItem } from "../../lib/types";
import { ToneButton, ToneDialog, ToneEmpty, ToneIcon, ToneInput } from "../../ui";
import { CommAvatar, type CommAvatarVariant, CommChannelGlyph, resolveIdentityAvatarVariant } from "./CommAvatar";
import type { CommHubStore } from "./commHubStore";

export type CommDirectoryGroupKey = "ai" | "groups" | "internal" | "external";
export interface CommDirectoryEntry {
  key: string; group: CommDirectoryGroupKey; displayName: string; bio: string;
  avatarVariant: CommAvatarVariant; source: "supervisor" | "bot" | "identity" | "group";
  identity?: CommIdentityView; bot?: BotItem; conversation?: CommConversationItem;
}
export interface CommDirectorySection {
  group: CommDirectoryGroupKey;
  labelKey: "comm.contacts.groupAi" | "comm.contacts.groupGroups" | "comm.contacts.groupInternal" | "comm.contacts.groupExternal";
  items: CommDirectoryEntry[];
}

export function buildCommDirectorySections(args: {
  identities: CommIdentityView[]; bots: BotItem[]; groups: CommConversationItem[];
  query: string; supervisorName: string; supervisorBio: string;
}): CommDirectorySection[] {
  const q = args.query.trim().toLowerCase();
  const byBot = new Map(args.identities.filter((i) => i.bot_id).map((i) => [i.bot_id!, i]));
  const used = new Set<string>();
  const aiItems: CommDirectoryEntry[] = [{ key: "supervisor", group: "ai", displayName: args.supervisorName, bio: args.supervisorBio, avatarVariant: "agent", source: "supervisor" }];
  for (const bot of args.bots) {
    const linked = byBot.get(bot.id);
    if (linked) used.add(linked.id);
    aiItems.push({ key: linked ? `identity:${linked.id}` : `bot:${bot.id}`, group: "ai", displayName: linked?.display_name || bot.name, bio: [bot.role, bot.model].filter((s) => Boolean(s?.trim())).join(" · ") || linked?.bio || "", avatarVariant: "agent", source: linked ? "identity" : "bot", identity: linked, bot });
  }
  for (const i of args.identities) if (i.kind === "agent" && !used.has(i.id)) aiItems.push({ key: `identity:${i.id}`, group: "ai", displayName: i.display_name, bio: i.bio, avatarVariant: "agent", source: "identity", identity: i });
  const groupItems: CommDirectoryEntry[] = args.groups.map((c) => ({ key: `group:${c.id}`, group: "groups", displayName: c.title, bio: c.last_message_preview ?? "", avatarVariant: "group", source: "group", conversation: c }));
  const mapKind = (k: "internal" | "external"): CommDirectoryEntry[] => args.identities.filter((i) => i.kind === k).map((i) => ({ key: `identity:${i.id}`, group: k, displayName: i.display_name, bio: i.bio, avatarVariant: resolveIdentityAvatarVariant(i.kind), source: "identity", identity: i }));
  const match = (e: CommDirectoryEntry) => !q || e.displayName.toLowerCase().includes(q) || e.bio.toLowerCase().includes(q) || Boolean(e.bot?.slug?.toLowerCase().includes(q)) || Boolean(e.identity?.channel_bindings.some((b) => b.external_handle.toLowerCase().includes(q)));
  return ([
    { group: "ai", labelKey: "comm.contacts.groupAi", items: aiItems.filter(match) },
    { group: "groups", labelKey: "comm.contacts.groupGroups", items: groupItems.filter(match) },
    { group: "internal", labelKey: "comm.contacts.groupInternal", items: mapKind("internal").filter(match) },
    { group: "external", labelKey: "comm.contacts.groupExternal", items: mapKind("external").filter(match) },
  ] as CommDirectorySection[]).filter((s) => s.items.length > 0);
}

const resolveSelectedEntry = (sections: CommDirectorySection[], key: string | null, id: string | null): CommDirectoryEntry | null => {
  const flat = sections.flatMap((s) => s.items);
  return (key ? flat.find((e) => e.key === key) : null) ?? (id ? flat.find((e) => e.identity?.id === id) : null) ?? flat.find((e) => Boolean(e.identity)) ?? flat[0] ?? null;
};

const KIND_KEYS = {
  all: "comm.contacts.filterAll",
  internal: "comm.contacts.filterInternal",
  external: "comm.contacts.filterExternal",
  agent: "comm.contacts.filterAgent",
} as const;

export function CommContactsSidebar(props: { comm: CommHubStore; bots: BotItem[]; query?: string; createOpen?: boolean; onCreateOpenChange?: (open: boolean) => void }): JSX.Element {
  const newName = signal("");
  const newKind = signal<CommIdentityKind>("external");
  const newBio = signal("");
  const newHandle = signal("");
  const setCreateOpen = (open: boolean) => props.onCreateOpenChange?.(open);

  const sections = computed(() => buildCommDirectorySections({ identities: props.comm.identities(), bots: props.bots, groups: props.comm.groupConversations(), query: props.query ?? "", supervisorName: t("comm.contacts.supervisorName"), supervisorBio: t("comm.contacts.supervisorBio") }));
  const active = computed(() => resolveSelectedEntry(sections(), props.comm.selectedDirectoryKey(), props.comm.selectedIdentityId()));

  const submitCreate = async () => {
    const name = newName().trim();
    if (!name) return;
    const handle = newHandle().trim();
    const created = await props.comm.createIdentity({
      kind: newKind(), display_name: name, bio: newBio().trim(),
      channel_bindings: handle ? [{ protocol: handle.includes("@") ? "email" : "plugin_channel", external_handle: handle, is_primary: true }] : [],
    });
    if (created) { newName.set(""); newBio.set(""); newHandle.set(""); setCreateOpen(false); }
  };

  return (
    <View testID="comm-contacts-sidebar" class="flex-1 min-h-0 flex-col">
      <Scroll class="flex-1" contentClass="pb-3">
        <If when={sections().length > 0} else={<ToneEmpty title={t("comm.contacts.empty")} actionLabel={t("comm.contacts.new")} onAction={() => setCreateOpen(true)} />}>
          <Each of={sections()} key={(sec) => sec.group}>
            {(sec) => (
              <View testID={`comm-contacts-group-${sec().group}`} class="w-full">
                <Text class="px-3 pt-3 pb-1 text-xs text-ink-tertiary">{t(sec().labelKey)}</Text>
                <Each of={sec().items} key={(item) => item.key}>
                  {(item) => {
                    const selected = () => active()?.key === item().key;
                    const tid = () => item().identity ? `comm-contact-row-${item().identity!.id}` : item().bot ? `comm-contact-row-bot-${item().bot!.id}` : item().conversation ? `comm-contact-row-group-${item().conversation!.id}` : "comm-contact-row-supervisor";
                    return (
                      <Button testID={tid()} selected={selected()} onPress={() => { props.comm.selectedDirectoryKey.set(item().key); if (item().identity) props.comm.selectedIdentityId.set(item().identity!.id); }} class={`h-[56px] w-full px-3 flex-row items-center gap-2.5 ${selected() ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
                        <CommAvatar variant={item().avatarVariant} label={item().displayName} size="md" testID={item().identity ? `comm-contact-avatar-${item().identity!.id}` : undefined} />
                        <View class="flex-1 min-w-0">
                          <Text class="text-base text-foreground truncate">{item().displayName}</Text>
                          <If when={Boolean(item().bio)}><Text class="text-xs text-ink-tertiary truncate">{item().bio}</Text></If>
                        </View>
                        <If when={Boolean(item().identity?.channel_bindings.length)}>
                          <View class="flex-row items-center gap-1 shrink-0">
                            <Each of={item().identity!.channel_bindings.slice(0, 2)} key={(b) => b.id}>{(b) => <CommChannelGlyph protocol={b().protocol} adapterId={b().adapter_id} />}</Each>
                          </View>
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </Scroll>
      <ToneDialog open={Boolean(props.createOpen)} title={t("comm.contacts.new")} testID="comm-contact-create-dialog" onClose={() => setCreateOpen(false)} footer={
        <>
          <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => setCreateOpen(false)} />
          <ToneButton variant="primary" label={t("comm.contacts.new")} disabled={!newName().trim()} testID="comm-contact-create-submit" onPress={() => void submitCreate()} />
        </>
      }>
        <View class="flex-row items-center gap-1.5">
          {(["internal", "external", "agent"] as const).map((k) => (
            <Button testID={`comm-contact-kind-${k}`} selected={newKind() === k} onPress={() => newKind.set(k)} class={`px-2.5 py-1 rounded-sm ${newKind() === k ? "bg-tint-strong" : "bg-tint-field"}`}>
              <Text class="text-sm text-foreground">{t(KIND_KEYS[k])}</Text>
            </Button>
          ))}
        </View>
        <ToneInput label={t("comm.contacts.nameLabel")} value={newName()} autoFocus={true} testID="comm-contact-name-input" onChange={(v) => newName.set(v)} />
        <ToneInput label={t("comm.contacts.bioLabel")} value={newBio()} testID="comm-contact-bio-input" onChange={(v) => newBio.set(v)} />
        <ToneInput label={t("comm.contacts.bindingsTitle")} value={newHandle()} placeholder={t("comm.contacts.handlePlaceholder")} testID="comm-contact-handle-input" onChange={(v) => newHandle.set(v)} />
      </ToneDialog>
    </View>
  );
}

export function CommContactDetailPane(props: { comm: CommHubStore; bots: BotItem[]; onOpenSupervisor: () => void; onStartChatWithBot: (bot: BotItem) => void; onOpenGroup: (conv: CommConversationItem) => void }): JSX.Element {
  const sections = computed(() => buildCommDirectorySections({ identities: props.comm.identities(), bots: props.bots, groups: props.comm.groupConversations(), query: "", supervisorName: t("comm.contacts.supervisorName"), supervisorBio: t("comm.contacts.supervisorBio") }));
  const entry = computed(() => resolveSelectedEntry(sections(), props.comm.selectedDirectoryKey(), props.comm.selectedIdentityId()));
  const selectedId = computed(() => entry()?.identity ?? null);
  const nameDraft = linkedSignal(() => selectedId()?.display_name ?? "");
  const bioDraft = linkedSignal(() => selectedId()?.bio ?? "");
  const aiToneDraft = linkedSignal(() => {
    const p = selectedId()?.ai_profile_json;
    return typeof p?.tone === "string" ? p.tone : typeof p?.instructions === "string" ? p.instructions : "";
  });
  const bindingProtocol = signal<CommProtocol>("email");
  const bindingAdapter = signal("email");
  const bindingHandle = signal("");
  const mergeTargetOpen = signal(false);

  const mergeCandidates = computed<CommIdentityView[]>(() => {
    const cur = selectedId();
    return cur ? props.comm.identities().filter((i) => i.id !== cur.id) : [];
  });

  const saveProfile = async () => {
    const cur = selectedId();
    if (!cur || !nameDraft().trim()) return;
    await props.comm.updateIdentity(cur.id, { display_name: nameDraft().trim(), bio: bioDraft().trim(), ai_profile_json: { ...(cur.ai_profile_json ?? {}), tone: aiToneDraft().trim() } });
  };

  const submitBinding = async () => {
    const cur = selectedId();
    if (!cur || !bindingHandle().trim()) return;
    await props.comm.addBinding(cur.id, { protocol: bindingProtocol(), adapter_id: bindingAdapter().trim() || bindingProtocol(), external_handle: bindingHandle().trim() });
    bindingHandle.set("");
  };

  const startChat = () => {
    const cur = entry();
    if (!cur) return;
    if (cur.source === "supervisor") { props.comm.setSubTab("messages"); props.onOpenSupervisor(); return; }
    if (cur.bot) { props.comm.setSubTab("messages"); props.onStartChatWithBot(cur.bot); return; }
    if (cur.conversation) { props.comm.setSubTab("messages"); props.onOpenGroup(cur.conversation); return; }
    if (cur.identity) void props.comm.startChatWithIdentity(cur.identity);
  };

  return (
    <View testID="comm-contact-detail" class="flex-1 min-w-0 bg-background">
      <If when={Boolean(entry())} else={<ToneEmpty title={t("comm.contacts.selectPrompt")} />}>
        <Scroll class="flex-1" contentClass="px-8 py-12 items-center">
          <View class="w-full max-w-[460px] gap-6">
            <View class="flex-row items-center gap-4 pb-5 border-b border-border">
              <CommAvatar variant={entry()!.avatarVariant} label={entry()!.displayName} size="xl" testID="comm-contact-detail-avatar" />
              <View class="flex-1 min-w-0 gap-1">
                <Text testID="comm-contact-detail-name" class="text-xl font-medium text-foreground truncate">{entry()!.displayName}</Text>
                <If when={Boolean(entry()!.bio)}><Text class="text-sm text-ink-secondary">{entry()!.bio}</Text></If>
                <If when={Boolean(entry()!.bot?.slug)}><Text class="text-xs font-mono text-ink-tertiary">{`@${entry()!.bot!.slug}`}</Text></If>
              </View>
            </View>
            <If when={!selectedId() && entry()!.source === "bot" && Boolean(entry()!.bot)}>
              <View class="p-4 rounded-lg bg-surface gap-2">
                <If when={Boolean(entry()!.bot!.role?.trim())}><View class="flex-row justify-between gap-4"><Text class="text-sm text-ink-tertiary">{t("comm.contacts.roleLabel")}</Text><Text class="text-sm text-foreground flex-1 text-right">{entry()!.bot!.role}</Text></View></If>
                <If when={Boolean(entry()!.bot!.model?.trim())}><View class="flex-row justify-between gap-4"><Text class="text-sm text-ink-tertiary">{t("comm.contacts.modelLabel")}</Text><Text class="text-sm font-mono text-ink-secondary">{entry()!.bot!.model}</Text></View></If>
              </View>
            </If>
            <If when={entry()!.source === "group" && Boolean(entry()!.conversation)}>
              <View class="p-4 rounded-lg bg-surface gap-3">
                <Text class="text-sm text-ink-secondary">{t("comm.group.cardDesc")}</Text>
                <View class="flex-row justify-end"><ToneButton variant="secondary" size="sm" label={t("comm.participants.title")} testID="comm-contact-group-members-btn" onPress={() => void props.comm.openParticipants(entry()!.conversation!.id)} /></View>
              </View>
            </If>
            <If when={Boolean(selectedId())}>
          <View class="p-4 rounded-lg bg-surface gap-3">
            <Text class="text-base font-medium text-foreground">{t("comm.contacts.aiProfileTitle")}</Text>
            <ToneInput label={t("comm.contacts.nameLabel")} value={nameDraft()} testID="comm-contact-edit-name" onChange={(v) => nameDraft.set(v)} />
            <ToneInput label={t("comm.contacts.bioLabel")} value={bioDraft()} testID="comm-contact-edit-bio" onChange={(v) => bioDraft.set(v)} />
            <ToneInput label={t("comm.contacts.aiToneLabel")} value={aiToneDraft()} placeholder={t("comm.contacts.aiTonePlaceholder")} testID="comm-contact-edit-ai-tone" onChange={(v) => aiToneDraft.set(v)} />
            <View class="flex-row items-center justify-end gap-2">
              <If when={mergeCandidates().length > 0}>
                <ToneButton variant="ghost" size="sm" label={t("comm.contacts.mergeTitle")} testID="comm-contact-merge-open" onPress={() => mergeTargetOpen.set(true)} />
              </If>
              <ToneButton variant="secondary" size="sm" label={t("comm.contacts.save")} testID="comm-contact-save-btn" onPress={() => void saveProfile()} />
            </View>
          </View>
          <View class="p-4 rounded-lg bg-surface gap-3">
            <Text class="text-base font-medium text-foreground">{t("comm.contacts.bindingsTitle")}</Text>
            <If when={selectedId()!.channel_bindings.length > 0} else={<Text class="text-sm text-ink-tertiary">{t("comm.contacts.bindingsEmpty")}</Text>}>
              <View class="gap-1.5">
                <Each of={selectedId()!.channel_bindings} key={(b) => b.id}>
                  {(b) => (
                    <View testID={`comm-binding-row-${b().id}`} class="px-3 py-2 rounded-sm bg-tint-field flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <CommChannelGlyph protocol={b().protocol} adapterId={b().adapter_id} />
                        <Text class="text-sm text-foreground truncate">{b().external_handle}</Text>
                        <Text class="text-xs text-ink-tertiary">{b().adapter_id}</Text>
                      </View>
                      <Button testID={`comm-binding-remove-${b().id}`} onPress={() => void props.comm.removeBinding(selectedId()!.id, b().id)} class="w-6 h-6 rounded-sm hover:bg-tint-strong items-center justify-center">
                        <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <View class="flex-row items-center gap-1.5">
              {(["email", "plugin_channel", "native"] as const).map((proto) => (
                <Button testID={`comm-binding-proto-${proto}`} selected={bindingProtocol() === proto} onPress={() => { bindingProtocol.set(proto); bindingAdapter.set(proto); }} class={`px-2 py-1 rounded-xs ${bindingProtocol() === proto ? "bg-tint-strong" : "bg-tint-field"}`}>
                  <Text class="text-xs text-foreground">{proto}</Text>
                </Button>
              ))}
            </View>
            <View class="flex-row items-center gap-2">
              <ToneInput value={bindingHandle()} placeholder={t("comm.contacts.handlePlaceholder")} testID="comm-binding-handle-input" class="flex-1" onChange={(v) => bindingHandle.set(v)} onSubmit={() => void submitBinding()} />
              <ToneButton variant="secondary" size="sm" label={t("comm.contacts.addBinding")} disabled={!bindingHandle().trim()} testID="comm-binding-add-btn" onPress={() => void submitBinding()} />
            </View>
          </View>
            </If>
            <View class="pt-2 items-center">
              <ToneButton variant="primary" label={t("comm.contacts.startChat")} testID="comm-contact-start-chat-btn" class="w-[180px]" onPress={startChat} />
            </View>
          </View>
        </Scroll>
      </If>
      <ToneDialog open={mergeTargetOpen()} title={t("comm.contacts.mergeTitle")} description={t("comm.contacts.mergeDesc")} testID="comm-contact-merge-dialog" onClose={() => mergeTargetOpen.set(false)}>
        <View class="gap-1.5 max-h-[220px]">
          <Each of={mergeCandidates()} key={(cand) => cand.id}>
            {(cand) => (
              <View class="px-2.5 py-2 rounded-sm bg-tint-field flex-row items-center justify-between gap-2">
                <Text class="text-sm text-foreground truncate">{cand().display_name}</Text>
                <ToneButton variant="secondary" size="sm" label={t("comm.contacts.mergeAction")} testID={`comm-contact-merge-pick-${cand().id}`} onPress={() => {
                  const target = selectedId();
                  if (!target) return;
                  void props.comm.mergeIdentity(target.id, cand().id).then(() => mergeTargetOpen.set(false));
                }} />
              </View>
            )}
          </Each>
        </View>
      </ToneDialog>
    </View>
  );
}
