/**
 * CommListTopBar — Fixed 52px WeChat list header: `[ 🔍 Search ]` + `28x28 [ + ]` menu
 * (新建沟通 / 创建群聊 / 新建话题 / 添加联系人) with group creation dialog.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CommSubTab } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneIcon, type ToneIconName, ToneInput, TonePopover, TonePopoverContent, ToneTooltip } from "../../ui";
import { CommAvatar, resolveIdentityAvatarVariant } from "./CommAvatar";
import type { CommHubStore } from "./commHubStore";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export interface CommListTopBarProps {
  mode: CommSubTab; comm: CommHubStore; query: string; autoFocusSearch?: boolean;
  onQueryChange: (val: string) => void; onQueryCommitted: (val: string) => void; onClearQuery: () => void;
  onNewChat: () => void; onNewTopic: () => void; onAddContact: () => void;
}

export function CommListTopBar(props: CommListTopBarProps): JSX.Element {
  const menuOpen = signal(false); const groupOpen = signal(false); const busy = signal(false);
  const groupTitle = signal(""); const groupMembers = signal<string[]>([]);
  const toggleMember = (id: string) => groupMembers.update((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const submitGroup = async () => {
    if (!groupTitle().trim() || busy()) return;
    busy.set(true);
    try { if (await props.comm.createGroup(groupTitle().trim(), groupMembers())) { groupTitle.set(""); groupMembers.set([]); groupOpen.set(false); } }
    finally { busy.set(false); }
  };

  const actions: { testID: string; icon: ToneIconName; label: () => string; run: () => void }[] = [
    { testID: "comm-plus-new-chat", icon: "message-square", label: () => t("comm.plus.newChat"), run: props.onNewChat },
    { testID: "comm-plus-new-group", icon: "users", label: () => t("comm.group.create"), run: () => { if (props.comm.identities().length === 0) void props.comm.loadIdentities(); groupOpen.set(true); } },
    { testID: "comm-plus-new-topic", icon: "hash", label: () => t("comm.topics.new"), run: props.onNewTopic },
    { testID: "comm-plus-add-contact", icon: "plus", label: () => t("comm.contacts.new"), run: props.onAddContact },
  ];
  const searchTestID = () => (props.mode === "contacts" ? "comm-contacts-search" : props.mode === "topics" ? "comm-topics-search" : "agent-thread-search");

  return (
    <View testID="comm-list-top-bar" class="h-[52px] px-3 border-b border-border flex-row items-center gap-2 shrink-0">
      <ToneInput
        value={props.query} placeholder={props.mode === "contacts" ? t("comm.contacts.search") : t("comm.search.placeholder")}
        autoFocus={props.autoFocusSearch} accessibilityLabel={t("comm.search.placeholder")} testID={searchTestID()} class="flex-1 min-w-0"
        prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary shrink-0" />}
        suffix={props.query.length > 0 ? <Button testID="comm-search-clear-btn" accessibilityLabel={t("common.clear")} onPress={props.onClearQuery} class="w-5 h-5 rounded-full hover:bg-tint-strong items-center justify-center shrink-0"><ToneIcon name="x" size={11} class="tint-ink-tertiary" /></Button> : undefined}
        onChange={props.onQueryChange} onCommittedChange={props.onQueryCommitted}
      />
      <TonePopover
        open={menuOpen()} placement="bottom" align="end" offset={6} accessibilityLabel={t("comm.plus.a11y")}
        onOpenChange={({ open }) => menuOpen.set(open)}
        trigger={
          <Button testID="comm-plus-menu-trigger" accessibilityLabel={t("comm.plus.a11y")} tooltip={<ToneTooltip label={t("comm.plus.a11y")} placement="bottom" />} style={resolveMotionStyle(AGENT_MOTION.press)} class="w-7 h-7 rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.96] items-center justify-center shrink-0">
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </Button>
        }
      >
        <TonePopoverContent testID="comm-plus-menu" class="w-[168px] gap-0.5">
          {actions.map((a) => (
            <Button testID={a.testID} style={resolveMotionStyle(AGENT_MOTION.hover)} onPress={() => { menuOpen.set(false); a.run(); }} class="px-2.5 py-2 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center gap-2">
              <ToneIcon name={a.icon} size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-sm text-foreground">{a.label()}</Text>
            </Button>
          ))}
        </TonePopoverContent>
      </TonePopover>
      <ToneDialog open={groupOpen()} title={t("comm.group.create")} testID="comm-group-create-dialog" onClose={() => groupOpen.set(false)} footer={
        <>
          <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => groupOpen.set(false)} />
          <ToneButton variant="primary" label={t("comm.group.create")} disabled={!groupTitle().trim() || busy()} testID="comm-group-create-submit" onPress={() => void submitGroup()} />
        </>
      }>
        <ToneInput label={t("comm.contacts.nameLabel")} value={groupTitle()} placeholder={t("comm.group.namePlaceholder")} autoFocus={true} testID="comm-group-name-input" onChange={(v) => groupTitle.set(v)} onSubmit={() => void submitGroup()} />
        <View class="gap-1.5">
          <Text class="text-xs text-ink-tertiary">{t("comm.group.pickMembers")}</Text>
          <Scroll class="max-h-[160px]" contentClass="gap-1">
            <If when={props.comm.identities().length > 0} else={<Text class="text-sm text-ink-tertiary">{t("comm.contacts.empty")}</Text>}>
              <Each of={props.comm.identities()} key={(item) => item.id}>
                {(item) => {
                  const checked = () => groupMembers().includes(item().id);
                  return (
                    <Button testID={`comm-group-member-${item().id}`} selected={checked()} onPress={() => toggleMember(item().id)} class={`px-2.5 py-2 rounded-sm flex-row items-center justify-between gap-2 ${checked() ? "bg-tint-strong" : "bg-tint-field hover:bg-tint-strong"}`}>
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <CommAvatar variant={resolveIdentityAvatarVariant(item().kind)} label={item().display_name} size="sm" />
                        <Text class="text-sm text-foreground truncate">{item().display_name}</Text>
                      </View>
                      <If when={checked()}><ToneIcon name="check" size={13} class="tint-foreground shrink-0" /></If>
                    </Button>
                  );
                }}
              </Each>
            </If>
          </Scroll>
        </View>
      </ToneDialog>
    </View>
  );
}
