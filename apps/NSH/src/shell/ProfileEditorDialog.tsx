/**
 * ProfileEditorDialog — Local desktop identity customization dialog.
 * Allows customizing display name, status note, avatar image (via native Picker),
 * and Tone Ink avatar swatch with live xl preview and one-click reset.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../lib/i18n";
import {
  pickLocalAvatarDataUrl,
  profileEditorOpen,
  profileOverrideKey,
  userProfileOverrides,
} from "../lib/profile";
import {
  activeServerId,
  currentUser,
  hasCustomCurrentProfile,
  pushToast,
  resetCurrentUserProfile,
  updateCurrentUserProfile,
} from "../lib/store";
import {
  AVATAR_TONE_SWATCHES,
  type AvatarTone,
  MOTION,
  ToneAvatar,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneTooltip,
} from "../ui";

interface ToneOptionSpec {
  tone: AvatarTone;
  labelKey: MessageKey;
  bg?: string;
}

const TONE_LABEL_KEYS: Record<AvatarTone, MessageKey> = {
  auto: "account.toneAuto",
  ink: "account.toneInk",
  slate: "account.toneSlate",
  cobalt: "account.toneCobalt",
  sage: "account.toneSage",
  amber: "account.toneAmber",
  plum: "account.tonePlum",
};

const TONE_OPTIONS: readonly ToneOptionSpec[] = [
  { tone: "auto", labelKey: TONE_LABEL_KEYS.auto },
  ...AVATAR_TONE_SWATCHES.map((swatch) => ({
    tone: swatch.tone as AvatarTone,
    labelKey: TONE_LABEL_KEYS[swatch.tone],
    bg: swatch.bg,
  })),
];

export function ProfileEditorDialog(): JSX.Element {
  const draftName = signal("");
  const draftStatusNote = signal("");
  const draftTone = signal<AvatarTone>("auto");
  const draftAvatarUrl = signal<string | null>(null);
  const pickingPhoto = signal(false);
  const saving = signal(false);

  let wasOpen = false;
  effect(() => {
    const isOpen = profileEditorOpen();
    if (isOpen && !wasOpen) {
      const user = currentUser();
      const override = userProfileOverrides()[profileOverrideKey(activeServerId(), user.id)];
      draftName.set(override?.displayName ?? "");
      draftStatusNote.set(override?.statusNote ?? user.status_note ?? "");
      draftTone.set(override?.avatarTone ?? user.avatar_tone ?? "auto");
      draftAvatarUrl.set(
        override?.avatarDataUrl !== undefined
          ? override.avatarDataUrl
          : (user.avatar_url ?? null),
      );
      pickingPhoto.set(false);
      saving.set(false);
    }
    wasOpen = isOpen;
  });

  const previewName = () => draftName().trim() || currentUser().name;
  const avatarSeed = () => currentUser().id || currentUser().email || currentUser().name;

  const handleChoosePhoto = async () => {
    if (pickingPhoto()) return;
    pickingPhoto.set(true);
    try {
      const res = await pickLocalAvatarDataUrl();
      if (res.ok) {
        draftAvatarUrl.set(res.dataUrl);
      } else if (res.reason === "too_large") {
        pushToast({ title: t("account.photoTooLarge"), severity: "warning" });
      } else if (res.reason === "error" || res.reason === "unsupported") {
        pushToast({
          title: t("account.photoPickFailed"),
          description: res.message,
          severity: "danger",
        });
      }
    } finally {
      pickingPhoto.set(false);
    }
  };

  const handleSave = async () => {
    if (saving()) return;
    saving.set(true);
    try {
      await updateCurrentUserProfile({
        displayName: draftName(),
        statusNote: draftStatusNote(),
        avatarTone: draftTone(),
        avatarDataUrl: draftAvatarUrl(),
      });
      profileEditorOpen.set(false);
      pushToast({ title: t("account.profileSaved"), severity: "success" });
    } finally {
      saving.set(false);
    }
  };

  const handleReset = async () => {
    if (saving()) return;
    saving.set(true);
    try {
      await resetCurrentUserProfile();
      profileEditorOpen.set(false);
      pushToast({ title: t("account.profileReset"), severity: "neutral" });
    } finally {
      saving.set(false);
    }
  };

  return (
    <ToneDialog
      open={profileEditorOpen()}
      title={t("account.profileTitle")}
      description={t("account.profileDesc")}
      widthClass="w-[420px]"
      testID="profile-editor-dialog"
      onClose={() => profileEditorOpen.set(false)}
      footer={
        <View class="flex-1 flex-row items-center justify-between gap-2">
          <View class="flex-row items-center">
            <If when={hasCustomCurrentProfile()}>
              <ToneButton
                variant="ghost"
                label={t("account.resetDefault")}
                testID="profile-reset-btn"
                disabled={saving()}
                onPress={() => void handleReset()}
              />
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              disabled={saving()}
              onPress={() => profileEditorOpen.set(false)}
            />
            <ToneButton
              variant="primary"
              label={t("account.saveProfile")}
              testID="profile-save-btn"
              busy={saving()}
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      }
    >
      {/* Centered Live Avatar Preview + Photo Actions */}
      <View class="items-center gap-3 py-1">
        <ToneAvatar
          size="xl"
          name={previewName()}
          seed={avatarSeed()}
          src={draftAvatarUrl()}
          tone={draftTone()}
          testID="profile-avatar-preview"
        />

        <View class="flex-row items-center gap-2">
          <ToneButton
            variant="secondary"
            size="sm"
            busy={pickingPhoto()}
            label={t("account.choosePhoto")}
            testID="profile-choose-photo"
            onPress={() => void handleChoosePhoto()}
          >
            <ToneIcon name="image" size={14} class="tint-ink-secondary" />
          </ToneButton>

          <If when={Boolean(draftAvatarUrl())}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("account.removePhoto")}
              testID="profile-remove-photo"
              onPress={() => draftAvatarUrl.set(null)}
            />
          </If>
        </View>
      </View>

      {/* Restrained 7-Tone Swatch Selector */}
      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-secondary">{t("account.avatarTone")}</Text>
        <View class="flex-row items-center gap-2">
          <Each of={TONE_OPTIONS} key={(item) => item.tone}>
            {(item) => {
              const isSelected = () => draftTone() === item().tone;
              const isAuto = () => item().tone === "auto";
              return (
                <Button
                  selected={isSelected()}
                  accessibilityLabel={t(item().labelKey)}
                  tooltip={<ToneTooltip label={t(item().labelKey)} placement="top" />}
                  testID={`profile-tone-${item().tone}`}
                  style={MOTION.press}
                  onPress={() => draftTone.set(item().tone)}
                  class={`h-7 w-7 rounded-full items-center justify-center active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                    isSelected()
                      ? "border-2 border-foreground"
                      : "border border-transparent hover:border-outline"
                  }`}
                >
                  <View
                    style={isAuto() ? undefined : { backgroundColor: item().bg }}
                    class={`h-5 w-5 rounded-full items-center justify-center ${
                      isAuto() ? "bg-tint-strong border border-outline" : ""
                    }`}
                  >
                    <If when={isSelected()}>
                      <ToneIcon
                        name="check"
                        size={11}
                        class={isAuto() ? "tint-foreground" : "tint-destructive-foreground"}
                      />
                    </If>
                  </View>
                </Button>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Display Name & Status Note */}
      <ToneInput
        label={t("account.displayName")}
        placeholder={t("account.displayNamePlaceholder")}
        value={draftName()}
        testID="profile-name-input"
        onChange={(v) => draftName.set(v)}
        onSubmit={() => void handleSave()}
      />

      <ToneInput
        label={t("account.statusNote")}
        placeholder={t("account.statusNotePlaceholder")}
        value={draftStatusNote()}
        testID="profile-status-input"
        onChange={(v) => draftStatusNote.set(v)}
        onSubmit={() => void handleSave()}
      />
    </ToneDialog>
  );
}
