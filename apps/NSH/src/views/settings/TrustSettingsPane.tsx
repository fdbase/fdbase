/**
 * TrustSettingsPane — Clean Codync grouped rows for trusted local folders (`cap-std`)
 * with native macOS `FileDialog.openFolder()` picker and Undo toast on revoke.
 */
import { type JSX, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, toastUndo } from "../../lib/store";
import type { FolderTrustLevel, TrustedFolder } from "../../lib/types";
import {
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";

function trustLevelLabel(level: FolderTrustLevel): string {
  if (level === "read_only") return t("settings.trust.level.read_only");
  if (level === "standard") return t("settings.trust.level.standard");
  if (level === "full_agent") return t("settings.trust.level.full_agent");
  return level;
}

export function TrustSettingsPane(): JSX.Element {
  const folders = signal<TrustedFolder[]>([]);
  const folderPath = signal("");
  const folderLevel = signal<FolderTrustLevel>("standard");
  const granting = signal(false);
  const revokeTarget = signal<TrustedFolder | null>(null);

  const loadFolders = async () => {
    const list = await nativeBridge.trustList().catch(() => [] as TrustedFolder[]);
    folders.set(list);
  };

  void loadFolders();

  const handlePickFolder = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (picked) {
        folderPath.set(picked);
      }
    } catch {
      // ignore cancelled or headless unavailable dialog
    }
  };

  const handleGrant = async () => {
    const cleanPath = folderPath().trim();
    if (!cleanPath) return;
    granting.set(true);
    try {
      const granted = await nativeBridge.trustGrant(cleanPath, folderLevel());
      animateAgentLayout(160);
      folders.update((list) => [...list.filter((f) => f.path !== granted.path), granted]);
      folderPath.set("");
    } catch (err) {
      pushToast({
        title: t("settings.trust.grantFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      granting.set(false);
    }
  };

  const handleRevokeConfirmed = async () => {
    const target = revokeTarget();
    revokeTarget.set(null);
    if (!target) return;
    await nativeBridge.trustRevoke(target.path);
    animateAgentLayout(160);
    folders.update((list) => list.filter((f) => f.path !== target.path));
    toastUndo(t("settings.trust.revokedToast", { name: target.label ?? target.path }), () => {
      void nativeBridge
        .trustGrant(target.path, target.level, target.label ?? undefined)
        .then((restored) => {
          animateAgentLayout(160);
          folders.update((list) => [...list, restored]);
        });
    });
  };

  const levelOptions = (): readonly ToneSegmentedItem<FolderTrustLevel>[] => [
    { value: "read_only", label: t("settings.trust.level.read_only") },
    { value: "standard", label: t("settings.trust.level.standard") },
    { value: "full_agent", label: t("settings.trust.level.full_agent") },
  ];

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.trust.title")}</Text>

      <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
        <View class="flex-row items-end gap-2">
          <ToneInput
            label={t("settings.trust.dirPath")}
            value={folderPath()}
            placeholder="/Users/you/project"
            testID="trust-folder-path-input"
            class="flex-1"
            onChange={(v) => folderPath.set(v)}
            onSubmit={() => void handleGrant()}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("settings.trust.chooseDir")}
            onPress={() => void handlePickFolder()}
          />
        </View>

        <View class="flex-row items-center justify-between gap-2">
          <ToneSegmented
            items={levelOptions()}
            value={folderLevel}
            accessibilityLabel={t("settings.trust.levelA11y")}
            onChange={(level) => folderLevel.set(level)}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("settings.trust.addGrant")}
            busy={granting()}
            testID="trust-grant-btn"
            onPress={() => void handleGrant()}
          />
        </View>
      </View>

      <If
        when={folders().length > 0}
        else={<ToneEmpty title={t("settings.trust.empty")} />}
      >
        <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
          <Each of={folders()} key={(f) => f.path}>
            {(folder, idx) => (
              <View
                class={`min-h-[48px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() < folders().length - 1 ? "border-b border-border" : ""}`}
              >
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-sm font-medium text-foreground truncate">
                    {folder().label || folder().path}
                  </Text>
                  <If when={Boolean(folder().label)}>
                    <Text class="text-xs font-mono text-ink-tertiary truncate">
                      {folder().path}
                    </Text>
                  </If>
                </View>
                <View class="flex-row items-center gap-1.5 shrink-0">
                  <ToneBadge
                    label={trustLevelLabel(folder().level)}
                    tone={folder().level === "full_agent" ? "warning" : "neutral"}
                  />
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("settings.trust.finder")}
                    testID={`trust-reveal-${folder().path}`}
                    onPress={() => void nativeBridge.revealInFinder(folder().path)}
                  />
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("settings.trust.revoke")}
                    testID={`trust-revoke-${folder().path}`}
                    onPress={() => revokeTarget.set(folder())}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      <ToneDialog
        open={Boolean(revokeTarget())}
        role="alertdialog"
        title={t("settings.trust.revokeTitle")}
        description={t("settings.trust.revokeDesc", { path: revokeTarget()?.path ?? "" })}
        onClose={() => revokeTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => revokeTarget.set(null)} />
            <ToneButton
              variant="danger"
              label={t("settings.trust.confirmRevoke")}
              onPress={() => void handleRevokeConfirmed()}
            />
          </>
        }
      />
    </View>
  );
}
