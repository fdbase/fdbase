/**
 * CommContactsPane — Holographic contacts sidebar & detail panel (ADR-0012 P1b):
 * `internal` / `external` / `agent` directory (zero bracketed text tags),
 * channel bindings CRUD, contact merge, `ai_profile_json` config & 1-click chat.
 */
import { computed, type JSX, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CommIdentityKind, CommIdentityView, CommProtocol } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneEmpty, ToneIcon, ToneInput } from "../../ui";
import { CommAvatar, CommChannelGlyph, resolveIdentityAvatarVariant } from "./CommAvatar";
import type { CommHubStore } from "./commHubStore";

type ContactFilter = "all" | CommIdentityKind;
const KIND_KEYS = {
  all: "comm.contacts.filterAll",
  internal: "comm.contacts.filterInternal",
  external: "comm.contacts.filterExternal",
  agent: "comm.contacts.filterAgent",
} as const;

export function CommContactsSidebar(props: { comm: CommHubStore }): JSX.Element {
  const query = signal("");
  const kindFilter = signal<ContactFilter>("all");
  const createOpen = signal(false);
  const newName = signal("");
  const newKind = signal<CommIdentityKind>("external");
  const newBio = signal("");
  const newHandle = signal("");

  const filtered = computed(() => {
    const q = query().trim().toLowerCase();
    const kf = kindFilter();
    return props.comm.identities().filter((item) => {
      if (kf !== "all" && item.kind !== kf) return false;
      if (!q) return true;
      return item.display_name.toLowerCase().includes(q) || item.bio.toLowerCase().includes(q)
        || item.channel_bindings.some((b) => b.external_handle.toLowerCase().includes(q));
    });
  });

  const submitCreate = async () => {
    const name = newName().trim();
    if (!name) return;
    const handle = newHandle().trim();
    const created = await props.comm.createIdentity({
      kind: newKind(), display_name: name, bio: newBio().trim(),
      channel_bindings: handle ? [{ protocol: handle.includes("@") ? "email" : "plugin_channel", external_handle: handle, is_primary: true }] : [],
    });
    if (created) { newName.set(""); newBio.set(""); newHandle.set(""); createOpen.set(false); }
  };

  return (
    <View testID="comm-contacts-sidebar" class="flex-1 min-h-0 flex-col">
      <View class="px-3 pb-2 gap-1.5 shrink-0">
        <View class="flex-row items-center gap-1.5">
          <ToneInput value={query()} placeholder={t("comm.contacts.search")} testID="comm-contacts-search" class="flex-1" onChange={(v) => query.set(v)} />
          <Button testID="comm-contact-new-btn" accessibilityLabel={t("comm.contacts.new")} onPress={() => createOpen.set(true)} class="w-8 h-8 rounded-sm bg-tint-field hover:bg-tint-strong items-center justify-center shrink-0">
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </Button>
        </View>
        <View class="flex-row items-center gap-1">
          {(["all", "internal", "external", "agent"] as const).map((k) => (
            <Button testID={`comm-contacts-filter-${k}`} selected={kindFilter() === k} onPress={() => kindFilter.set(k)} class={`px-2 py-0.5 rounded-full ${kindFilter() === k ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
              <Text class="text-xs text-foreground">{t(KIND_KEYS[k])}</Text>
            </Button>
          ))}
        </View>
      </View>
      <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
        <If when={filtered().length > 0} else={<ToneEmpty title={t("comm.contacts.empty")} actionLabel={t("comm.contacts.new")} onAction={() => createOpen.set(true)} />}>
          <Each of={filtered()} key={(item) => item.id}>
            {(item) => {
              const selected = () => props.comm.selectedIdentity()?.id === item().id;
              return (
                <Button testID={`comm-contact-row-${item().id}`} selected={selected()} onPress={() => props.comm.selectedIdentityId.set(item().id)} class={`w-full px-2.5 py-2 rounded-sm flex-row items-center gap-2 ${selected() ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
                  <CommAvatar variant={resolveIdentityAvatarVariant(item().kind)} label={item().display_name} size="sm" testID={`comm-contact-avatar-${item().id}`} />
                  <View class="flex-1 min-w-0">
                    <Text class="text-base text-foreground truncate">{item().display_name}</Text>
                    <If when={Boolean(item().bio)}><Text class="text-xs text-ink-tertiary truncate">{item().bio}</Text></If>
                  </View>
                  <View class="flex-row items-center gap-1 shrink-0">
                    <Each of={item().channel_bindings.slice(0, 2)} key={(b) => b.id}>
                      {(b) => <CommChannelGlyph protocol={b().protocol} adapterId={b().adapter_id} />}
                    </Each>
                  </View>
                </Button>
              );
            }}
          </Each>
        </If>
      </Scroll>
      <ToneDialog open={createOpen()} title={t("comm.contacts.new")} testID="comm-contact-create-dialog" onClose={() => createOpen.set(false)} footer={
        <>
          <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => createOpen.set(false)} />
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

export function CommContactDetailPane(props: { comm: CommHubStore }): JSX.Element {
  const nameDraft = linkedSignal(() => props.comm.selectedIdentity()?.display_name ?? "");
  const bioDraft = linkedSignal(() => props.comm.selectedIdentity()?.bio ?? "");
  const aiToneDraft = linkedSignal(() => {
    const p = props.comm.selectedIdentity()?.ai_profile_json;
    return typeof p?.tone === "string" ? p.tone : typeof p?.instructions === "string" ? p.instructions : "";
  });
  const bindingProtocol = signal<CommProtocol>("email");
  const bindingAdapter = signal("email");
  const bindingHandle = signal("");
  const mergeTargetOpen = signal(false);

  const mergeCandidates = computed<CommIdentityView[]>(() => {
    const cur = props.comm.selectedIdentity();
    return cur ? props.comm.identities().filter((i) => i.id !== cur.id) : [];
  });

  const saveProfile = async () => {
    const cur = props.comm.selectedIdentity();
    if (!cur || !nameDraft().trim()) return;
    await props.comm.updateIdentity(cur.id, { display_name: nameDraft().trim(), bio: bioDraft().trim(), ai_profile_json: { ...(cur.ai_profile_json ?? {}), tone: aiToneDraft().trim() } });
  };

  const submitBinding = async () => {
    const cur = props.comm.selectedIdentity();
    if (!cur || !bindingHandle().trim()) return;
    await props.comm.addBinding(cur.id, { protocol: bindingProtocol(), adapter_id: bindingAdapter().trim() || bindingProtocol(), external_handle: bindingHandle().trim() });
    bindingHandle.set("");
  };

  return (
    <View testID="comm-contact-detail" class="flex-1 min-w-0 bg-background">
      <If when={Boolean(props.comm.selectedIdentity())} else={<ToneEmpty title={t("comm.contacts.selectPrompt")} />}>
        <Scroll class="flex-1" contentClass="p-6 max-w-[680px] gap-5">
          <View class="flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-3 flex-1 min-w-0">
              <CommAvatar variant={resolveIdentityAvatarVariant(props.comm.selectedIdentity()!.kind)} label={props.comm.selectedIdentity()!.display_name} size="lg" testID="comm-contact-detail-avatar" />
              <View class="flex-1 min-w-0">
                <Text class="text-xl font-medium text-foreground truncate">{props.comm.selectedIdentity()!.display_name}</Text>
                <If when={Boolean(props.comm.selectedIdentity()!.bio)}><Text class="text-sm text-ink-secondary truncate">{props.comm.selectedIdentity()!.bio}</Text></If>
              </View>
            </View>
            <ToneButton variant="primary" label={t("comm.contacts.startChat")} testID="comm-contact-start-chat-btn" onPress={() => void props.comm.startChatWithIdentity(props.comm.selectedIdentity()!)} />
          </View>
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
            <If when={props.comm.selectedIdentity()!.channel_bindings.length > 0} else={<Text class="text-sm text-ink-tertiary">{t("comm.contacts.bindingsEmpty")}</Text>}>
              <View class="gap-1.5">
                <Each of={props.comm.selectedIdentity()!.channel_bindings} key={(b) => b.id}>
                  {(b) => (
                    <View testID={`comm-binding-row-${b().id}`} class="px-3 py-2 rounded-sm bg-tint-field flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <CommChannelGlyph protocol={b().protocol} adapterId={b().adapter_id} />
                        <Text class="text-sm text-foreground truncate">{b().external_handle}</Text>
                        <Text class="text-xs text-ink-tertiary">{b().adapter_id}</Text>
                      </View>
                      <Button testID={`comm-binding-remove-${b().id}`} onPress={() => void props.comm.removeBinding(props.comm.selectedIdentity()!.id, b().id)} class="w-6 h-6 rounded-sm hover:bg-tint-strong items-center justify-center">
                        <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <View class="flex-row items-center gap-1.5">
              {(["email", "plugin_channel", "native"] as const).map((proto) => (
                <Button testID={`comm-binding-proto-${proto}`} selected={bindingProtocol() === proto} onPress={() => { bindingProtocol.set(proto); bindingAdapter.set(proto === "plugin_channel" ? "wechat" : proto); }} class={`px-2 py-1 rounded-xs ${bindingProtocol() === proto ? "bg-tint-strong" : "bg-tint-field"}`}>
                  <Text class="text-xs text-foreground">{proto}</Text>
                </Button>
              ))}
            </View>
            <View class="flex-row items-center gap-2">
              <ToneInput value={bindingHandle()} placeholder={t("comm.contacts.handlePlaceholder")} testID="comm-binding-handle-input" class="flex-1" onChange={(v) => bindingHandle.set(v)} onSubmit={() => void submitBinding()} />
              <ToneButton variant="secondary" size="sm" label={t("comm.contacts.addBinding")} disabled={!bindingHandle().trim()} testID="comm-binding-add-btn" onPress={() => void submitBinding()} />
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
                  const target = props.comm.selectedIdentity();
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
