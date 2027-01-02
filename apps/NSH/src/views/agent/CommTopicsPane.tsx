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

export function CommTopicsList(props: { comm: CommHubStore; activeConversationId: string; onSelectTopic: (c: CommConversationItem) => void }): JSX.Element {
  const createOpen = signal(false);
  const titleDraft = signal("");
  const slugDraft = signal("");
  const creating = signal(false);

  const submitCreate = async () => {
    const clean = titleDraft().trim();
    if (!clean || creating()) return;
    creating.set(true);
    try {
      const created = await props.comm.createTopic(clean, slugDraft().trim() || undefined);
      if (created) { titleDraft.set(""); slugDraft.set(""); createOpen.set(false); }
    } finally { creating.set(false); }
  };

  return (
    <View testID="comm-topics-list" class="flex-1 min-h-0 flex-col">
      <View class="px-3 pb-2 flex-row items-center justify-between gap-2 shrink-0">
        <Text class="text-xs text-ink-tertiary tabular-nums">{`${props.comm.topicConversations().length}`}</Text>
        <Button testID="comm-topic-new-btn" onPress={() => createOpen.set(true)} class="h-7 px-2.5 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1">
          <ToneIcon name="plus" size={12} class="tint-foreground shrink-0" />
          <Text class="text-xs text-foreground">{t("comm.topics.new")}</Text>
        </Button>
      </View>
      <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
        <If when={props.comm.topicConversations().length > 0} else={<ToneEmpty title={t("comm.topics.empty")} actionLabel={t("comm.topics.new")} onAction={() => createOpen.set(true)} />}>
          <Each of={props.comm.topicConversations()} key={(item) => item.id}>
            {(item) => {
              const active = () => props.activeConversationId === item().id;
              const dot = () => resolveSingleDotState({ attention_dot: item().attention_dot, needs_approval: item().needs_approval, failed: item().failed, unread: item().unread });
              return (
                <View testID={`comm-topic-row-${item().id}`} class={`rounded-sm flex-row items-center ${active() ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
                  <Button selected={active()} onPress={() => props.onSelectTopic(item())} class="flex-1 min-w-0 px-2.5 py-2 flex-row items-center gap-2">
                    <CommAvatar variant="topic" label={item().title} size="sm" />
                    <View class="flex-1 min-w-0">
                      <Text class="text-base text-foreground truncate">{item().title}</Text>
                      <If when={Boolean(item().topic_slug)}>
                        <Text class="text-xs text-ink-tertiary truncate">{`#${item().topic_slug}`}</Text>
                      </If>
                    </View>
                    <If when={dot() !== null}>
                      <View class={`w-2 h-2 rounded-full shrink-0 ${singleDotColorClass(dot())}`} />
                    </If>
                  </Button>
                  <Button testID={`comm-topic-members-${item().id}`} accessibilityLabel={t("comm.topics.members")} onPress={() => void props.comm.openParticipants(item().id)} class="w-7 h-7 mr-1 rounded-sm hover:bg-tint-strong items-center justify-center shrink-0">
                    <ToneIcon name="users" size={13} class="tint-ink-secondary" />
                  </Button>
                </View>
              );
            }}
          </Each>
        </If>
      </Scroll>
      <ToneDialog open={createOpen()} title={t("comm.topics.new")} testID="comm-topic-create-dialog" onClose={() => createOpen.set(false)} footer={
        <>
          <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => createOpen.set(false)} />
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
  return (
    <If when={props.comm.foldedConversations().length > 0}>
      <View testID="comm-folded-section" class="mt-2 pt-1.5 border-t border-border gap-0.5">
        <Button testID="comm-folded-section-toggle" onPress={() => props.comm.toggleFoldedExpanded()} class="w-full px-2.5 py-2 rounded-sm hover:bg-tint-field flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <ToneIcon name="archive" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-ink-secondary truncate">{t("comm.folded.title")}</Text>
          </View>
          <View class="flex-row items-center gap-1 shrink-0">
            <Text class="text-xs text-ink-tertiary tabular-nums">{`${props.comm.foldedConversations().length}`}</Text>
            <ToneIcon name={props.comm.foldedExpanded() ? "chevron-down" : "chevron-right"} size={12} class="tint-ink-tertiary" />
          </View>
        </Button>
        <If when={props.comm.foldedExpanded()}>
          <View testID="comm-folded-list" class="pl-2 gap-0.5">
            <Each of={props.comm.foldedConversations()} key={(c) => c.id}>
              {(c) => (
                <View testID={`comm-folded-row-${c().id}`} class={`rounded-sm flex-row items-center justify-between gap-1 ${props.activeConversationId === c().id ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
                  <Button onPress={() => props.onSelectConversation(c())} class="flex-1 min-w-0 px-2 py-1.5 flex-row items-center gap-2">
                    <CommAvatar variant={resolveConversationAvatarVariant(c())} label={c().title} size="sm" />
                    <Text class="text-sm text-ink-secondary truncate flex-1">{c().title}</Text>
                  </Button>
                  <Button testID={`comm-folded-unfold-${c().id}`} accessibilityLabel={t("comm.folded.unfold")} onPress={() => void props.comm.toggleFoldConversation(c().id)} class="px-1.5 py-0.5 mr-1 rounded-xs hover:bg-tint-strong shrink-0">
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
