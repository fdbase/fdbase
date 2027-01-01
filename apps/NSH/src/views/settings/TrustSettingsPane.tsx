/**
 * TrustSettingsPane — ZC-12 upgraded Codync grouped rows for trusted local folders (`cap-std`):
 * - In-place trust level adjustment (`read_only` / `standard` / `full_agent`)
 * - Native macOS `FileDialog.openFolder()` picker & Undo toast on revoke
 * - Persistent workspace execution whitelist rules (`permission-rules.json` · `0600`)
 *   with single-rule revoke + Undo toast
 */
import { effect, type JSX, signal, Text, View } from "nsh";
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
import {
  type PermissionWhitelistRule,
  settingsApiCompat,
} from "./settingsApiCompat";
import { st } from "./settingsI18n";
import { highlightedSettingAnchor } from "./settingsSearchIndex";

export function TrustSettingsPane(): JSX.Element {
  const folders = signal<TrustedFolder[]>([]);
  const rules = signal<PermissionWhitelistRule[]>([]);
  const folderPath = signal("");
  const folderLevel = signal<FolderTrustLevel>("standard");
  const granting = signal(false);
  const updatingPath = signal<string | null>(null);
  const revokeTarget = signal<TrustedFolder | null>(null);

  const loadAll = async () => {
    const [folderList, ruleList] = await Promise.all([
      nativeBridge.trustList().catch(() => [] as TrustedFolder[]),
      settingsApiCompat.permissionRulesList().catch(() => [] as PermissionWhitelistRule[]),
    ]);
    folders.set(folderList);
    rules.set(ruleList);
  };

  let initialized = false;
  effect(() => {
    if (initialized) return;
    initialized = true;
    void loadAll();
  });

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

  // ZC-12: In-place trust level mutation
  const handleChangeFolderLevel = async (
    folder: TrustedFolder,
    nextLevel: FolderTrustLevel,
  ) => {
    if (folder.level === nextLevel || updatingPath() === folder.path) return;
    updatingPath.set(folder.path);
    try {
      const updated = await nativeBridge.trustGrant(
        folder.path,
        nextLevel,
        folder.label ?? undefined,
      );
      folders.update((list) =>
        list.map((f) => (f.path === folder.path ? updated : f)),
      );
      pushToast({
        title: st("trust.levelUpdatedToast", {
          name: folder.label || folder.path,
        }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("settings.trust.grantFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      updatingPath.set(null);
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

  // ZC-12: Single whitelist rule revoke with Undo Toast
  const handleRevokeRule = async (rule: PermissionWhitelistRule) => {
    await settingsApiCompat.permissionRulesRevoke(rule.id);
    animateAgentLayout(160);
    rules.update((list) => list.filter((r) => r.id !== rule.id));
    toastUndo(st("trust.ruleRevokedToast", { pattern: rule.pattern }), () => {
      void settingsApiCompat.permissionRulesRestore(rule).then(() => {
        animateAgentLayout(160);
        rules.update((list) => [...list.filter((r) => r.id !== rule.id), rule]);
      });
    });
  };

  const levelOptions = (): readonly ToneSegmentedItem<FolderTrustLevel>[] => [
    { value: "read_only", label: t("settings.trust.level.read_only") },
    { value: "standard", label: t("settings.trust.level.standard") },
    { value: "full_agent", label: t("settings.trust.level.full_agent") },
  ];

  return (
    <View
      testID="trust-settings-pane"
      class={`gap-5 rounded-[14px] ${
        highlightedSettingAnchor() === "trust-settings-pane"
          ? "ring-2 ring-primary p-1"
          : ""
      }`}
    >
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
                testID={`trust-folder-row-${folder().path}`}
                class={`min-h-[56px] px-4 py-3 gap-2 ${idx() < folders().length - 1 ? "border-b border-border" : ""}`}
              >
                <View class="flex-row items-center justify-between gap-3">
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
                    <ToneSegmented
                      size="sm"
                      items={levelOptions()}
                      value={() => folder().level}
                      accessibilityLabel={st("trust.changeLevel")}
                      testID={`trust-level-seg-${folder().path}`}
                      onChange={(nextLevel) =>
                        void handleChangeFolderLevel(folder(), nextLevel)
                      }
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
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* ZC-12: Persistent Execution Permission Whitelist Rules (`0600`) */}
      <View class="gap-2" testID="trust-whitelist-section">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {st("trust.rulesSection")}
        </Text>
        <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
          <If
            when={rules().length > 0}
            else={
              <View class="px-4 py-3">
                <Text class="text-xs text-ink-secondary">{st("trust.rulesEmpty")}</Text>
              </View>
            }
          >
            <Each of={rules()} key={(r) => r.id}>
              {(rule, idx) => (
                <View
                  testID={`trust-rule-row-${rule().id}`}
                  class={`min-h-[48px] px-4 py-2.5 flex-row items-center justify-between gap-3 ${idx() < rules().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-1.5 flex-wrap">
                      <ToneBadge
                        label={
                          rule().kind === "mcp_tool"
                            ? st("trust.ruleKindMcp")
                            : st("trust.ruleKindBash")
                        }
                        tone={rule().kind === "mcp_tool" ? "accent" : "neutral"}
                      />
                      <Text class="text-xs font-mono font-medium text-foreground truncate">
                        {rule().pattern}
                      </Text>
                    </View>
                    <If when={Boolean(rule().workspace_path)}>
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {rule().workspace_path}
                      </Text>
                    </If>
                  </View>
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={st("trust.ruleRevoke")}
                    testID={`trust-rule-revoke-${rule().id}`}
                    onPress={() => void handleRevokeRule(rule())}
                  />
                </View>
              )}
            </Each>
          </If>
        </View>
      </View>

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
