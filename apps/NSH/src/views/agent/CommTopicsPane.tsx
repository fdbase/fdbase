/**
 * CommTopicsPane — `#topic` list, topic creation dialog, `/conversations/{id}/participants`
 * dialog, and WeChat-style collapsible folded conversations section (ADR-0012 P1b).
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolveSingleDotState, singleDotColorClass } from "../../lib/agentHubTypes";
import type { CommConversationItem, ParticipantRole } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneEmpty, ToneIcon, ToneInput } from "../../ui";
import { CommAvatar, resolveConversationAvatarVariant, resolveIdentityAvatarVariant } from "./CommAvatar";
import type { CommHubStore } from "./commHubStore";
import { formatWeChatShortTime } from "./ThreadRosterRow";

export function CommTopicsList(props: { comm: CommHubStore; activeConversationId: string; query?: string; createOpen?: boolean; onCreateOpenChange?: (open: boolean) => void; onSelectTopic: (c: CommConversationItem) => void }): JSX.Element {
  const titleDraft = signal("");
  const slugDraft = signal("");
  const creating = signal(false);
  const setCreateOpen = (open: boolean) => props.onCreateOpenChange?.(open);
  const filtered = computed(() => {
    const q = (props.query ?? "").trim().toLowerCase();
    return q ? props.comm.topicConversations().filter((i) => i.title.toLowerCase().includes(q) || (i.topic_slug ?? "").toLowerCase().includes(q)) : props.comm.topicConversations();
  });

  const submitCreate = async () => {
    const clean = titleDraft().trim();
    if (!clean || creating()) return;
    creating.set(true);
    try {
      const created = await props.comm.createTopic(clean, slugDraft().trim() || undefined);
      if (created) { titleDraft.set(""); slugDraft.set(""); setCreateOpen(false); }
    } finally { creating.set(false); }
  };

  return (
    <View testID="comm-topics-list" class="flex-1 min-h-0 flex-col">
      <Scroll class="flex-1" contentClass="pb-3">
        <If when={filtered().length > 0} else={<ToneEmpty title={t("comm.topics.empty")} actionLabel={t("comm.topics.new")} onAction={() => setCreateOpen(true)} />}>
          <Each of={filtered()} key={(item) => item.id}>
            {(item) => {
              const active = () => props.activeConversationId === item().id;
              const dot = () => resolveSingleDotState({ attention_dot: item().attention_dot, needs_approval: item().needs_approval, failed: item().failed, unread: item().unread });
              const sub = () => item().last_message_preview?.trim() || (item().topic_slug ? `#${item().topic_slug}` : t("comm.row.noPreview"));
              return (
                <View testID={`comm-topic-row-${item().id}`} class={`h-[64px] w-full flex-row items-center ${active() ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
                  <Button selected={active()} onPress={() => props.onSelectTopic(item())} class="flex-1 h-full min-w-0 px-3 flex-row items-center gap-2.5">
                    <CommAvatar variant="topic" label={item().title} size="lg" />
                    <View class="flex-1 min-w-0 justify-center gap-0.5">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-base text-foreground truncate flex-1 min-w-0">{item().title}</Text>
                        <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">{formatWeChatShortTime(item().updated_at)}</Text>
                      </View>
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-sm text-ink-tertiary truncate flex-1 min-w-0">{sub()}</Text>
                        <If when={dot() !== null}><View class={`w-2 h-2 rounded-full shrink-0 ${singleDotColorClass(dot())}`} /></If>
                      </View>
                    </View>
                  </Button>
                  <Button testID={`comm-topic-members-${item().id}`} accessibilityLabel={t("comm.topics.members")} onPress={() => void props.comm.openParticipants(item().id)} class="w-7 h-7 mr-2 rounded-sm hover:bg-tint-strong items-center justify-center shrink-0">
                    <ToneIcon name="users" size={13} class="tint-ink-tertiary" />
                  </Button>
                </View>
              );
            }}
          </Each>
        </If>
      </Scroll>
      <ToneDialog open={Boolean(props.createOpen)} title={t("comm.topics.new")} testID="comm-topic-create-dialog" onClose={() => setCreateOpen(false)} footer={
        <>
          <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => setCreateOpen(false)} />
          <ToneButton variant="primary" label={t("comm.topics.new")} disabled={!titleDraft().trim() || creating()} testID="comm-topic-create-submit" onPress={() => void submitCreate()} />
        </>
      }>
        <ToneInput label={t("comm.topics.titleLabel")} value={titleDraft()} placeholder={t("comm.topics.titlePlaceholder")} autoFocus={true} testID="comm-topic-title-input" onChange={(v) => titleDraft.set(v)} onSubmit={() => void submitCreate()} />
        <ToneInput label={t("comm.topics.slugLabel")} value={slugDraft()} placeholder={t("comm.topics.slugPlaceholder")} testID="comm-topic-slug-input" onChange={(v) => slugDraft.set(v)} onSubmit={() => void submitCreate()} />
      </ToneDialog>
    </View>
  );
}

export function CommParticipantsDialog(props: { comm: CommHubStore }): JSX.Element {
  const memberIds = computed(() => new Set(props.comm.participants().map((p) => p.identity_id)));
  const candidates = computed(() => props.comm.identities().filter((i) => !memberIds().has(i.id)));

  return (
    <ToneDialog open={props.comm.participantsOpen()} title={t("comm.participants.title")} showCloseButton={true} testID="comm-participants-dialog" onClose={() => props.comm.closeParticipants()}>
      <Scroll class="max-h-[180px]" contentClass="gap-1">
        <If when={props.comm.participants().length > 0} else={<Text class="text-sm text-ink-tertiary">{t("comm.participants.empty")}</Text>}>
          <Each of={props.comm.participants()} key={(p) => p.identity_id}>
            {(p) => (
              <View testID={`comm-participant-row-${p().identity_id}`} class="px-2.5 py-1.5 rounded-sm bg-tint-field flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                  <CommAvatar variant={resolveIdentityAvatarVariant(p().identity_kind)} label={p().display_name} size="sm" />
                  <Text class="text-sm text-foreground truncate">{p().display_name}</Text>
                </View>
                <Button testID={`comm-participant-remove-${p().identity_id}`} accessibilityLabel={t("comm.participants.remove")} onPress={() => void props.comm.removeParticipant(p().identity_id)} class="px-2 py-0.5 rounded-xs hover:bg-tint-strong shrink-0">
                  <Text class="text-xs text-ink-secondary">{t("comm.participants.remove")}</Text>
                </Button>
              </View>
            )}
          </Each>
        </If>
      </Scroll>
      <If when={candidates().length > 0}>
        <View class="pt-2 border-t border-border gap-1.5">
          <Text class="text-xs text-ink-tertiary">{t("comm.participants.addPlaceholder")}</Text>
          <Scroll class="max-h-[140px]" contentClass="gap-1">
            <Each of={candidates()} key={(c) => c.id}>
              {(c) => {
                const role: ParticipantRole = c().kind === "agent" ? "agent" : "member";
                return (
                  <View class="px-2 py-1.5 rounded-sm hover:bg-tint-field flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <CommAvatar variant={resolveIdentityAvatarVariant(c().kind)} label={c().display_name} size="sm" />
                      <Text class="text-sm text-foreground truncate">{c().display_name}</Text>
                    </View>
                    <Button testID={`comm-participant-add-${c().id}`} onPress={() => void props.comm.addParticipant(c().id, role)} class="px-2 py-0.5 rounded-xs bg-tint-field hover:bg-tint-strong shrink-0">
                      <Text class="text-xs text-foreground">{t("comm.participants.add")}</Text>
                    </Button>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </If>
    </ToneDialog>
  );
}

export function CommFoldedSection(props: { comm: CommHubStore; activeConversationId: string; onSelectConversation: (c: CommConversationItem) => void }): JSX.Element {
  const latest = computed(() => props.comm.foldedConversations()[0] ?? null);
  const preview = () => { const f = latest(); return !f ? t("comm.folded.title") : f.last_message_preview?.trim() ? `${f.title}: ${f.last_message_preview.trim()}` : f.title; };
  return (
    <If when={props.comm.foldedConversations().length > 0}>
      <View testID="comm-folded-section" class="w-full">
        <Button testID="comm-folded-section-toggle" onPress={() => props.comm.toggleFoldedExpanded()} class="h-[64px] w-full px-3 hover:bg-tint-field flex-row items-center gap-2.5">
          <View class="w-10 h-10 rounded-sm bg-tint-field items-center justify-center shrink-0"><ToneIcon name="archive" size={17} class="tint-ink-secondary" /></View>
          <View class="flex-1 min-w-0 justify-center gap-0.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-foreground truncate flex-1 min-w-0">{t("comm.folded.title")}</Text>
              <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">{formatWeChatShortTime(latest()?.updated_at)}</Text>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm text-ink-tertiary truncate flex-1 min-w-0">{preview()}</Text>
              <ToneIcon name={props.comm.foldedExpanded() ? "chevron-down" : "chevron-right"} size={12} class="tint-ink-tertiary shrink-0" />
            </View>
          </View>
        </Button>
        <If when={props.comm.foldedExpanded()}>
          <View testID="comm-folded-list" class="bg-tint-group">
            <Each of={props.comm.foldedConversations()} key={(c) => c.id}>
              {(c) => (
                <View testID={`comm-folded-row-${c().id}`} class={`h-[56px] pl-6 pr-3 flex-row items-center justify-between gap-2 ${props.activeConversationId === c().id ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
                  <Button onPress={() => props.onSelectConversation(c())} class="flex-1 h-full min-w-0 flex-row items-center gap-2.5">
                    <CommAvatar variant={resolveConversationAvatarVariant(c())} label={c().title} size="md" />
                    <Text class="text-sm text-ink-secondary truncate flex-1">{c().title}</Text>
                  </Button>
                  <Button testID={`comm-folded-unfold-${c().id}`} accessibilityLabel={t("comm.folded.unfold")} onPress={() => void props.comm.toggleFoldConversation(c().id)} class="px-2 py-1 rounded-xs hover:bg-tint-strong shrink-0">
                    <Text class="text-xs text-ink-tertiary">{t("comm.folded.unfold")}</Text>
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}
