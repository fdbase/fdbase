/**
 * TrustSettingsPane — Trusted local folders (`cap-std`) with in-place trust-level switching,
 * default execution permission mode (`Plan`/`Ask`/`Guarded`/`Auto` with `ToneDialog` confirm
 * for `Auto`), and persistent workspace tool/command whitelist rules (ZC-12).
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, toastUndo } from "../../lib/store";
import type {
  ExecutionPermissionMode,
  FolderTrustLevel,
  PermissionRuleKind,
  TrustedFolder,
  WorkspacePermissionRule,
} from "../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { SettingsRowIconBadge } from "./SettingsPrimitives";
import {
  SETTINGS_PERMISSION_MODE_ASSETS,
  type SettingsOptionCardItem,
  SettingsOptionCards,
} from "./SettingsVisualCards";

const FORBIDDEN_SHELL_CHAIN_RE = /(&&|\|\||[;|`<>]|\$\(|\n|\r)/;
const FORBIDDEN_DANGEROUS_CMD_RE =
  /(^|\s)(rm\s+-rf\s+\/|sudo\b|mkfs\b|dd\s+if=|chmod\s+-R\s+777\s+\/|shutdown\b|reboot\b)/i;

/** Validates a workspace permission rule pattern before sending to `edge-core`. */
export function validatePermissionRulePattern(
  kind: PermissionRuleKind,
  rawPattern: string,
): string | null {
  const pattern = rawPattern.trim();
  if (!pattern) return t("settings.permissions.rulePatternPlaceholder");
  if (pattern === "*" || pattern === "**") {
    return t("settings.permissions.ruleRejected");
  }
  if (kind === "shell_prefix") {
    if (FORBIDDEN_SHELL_CHAIN_RE.test(pattern) || FORBIDDEN_DANGEROUS_CMD_RE.test(pattern)) {
      return t("settings.permissions.ruleRejected");
    }
  }
  return null;
}

function ruleKindLabel(kind: PermissionRuleKind): string {
  switch (kind) {
    case "tool":
      return t("settings.permissions.ruleKind.tool");
    case "shell_prefix":
      return t("settings.permissions.ruleKind.shell_prefix");
    case "mcp_tool":
      return t("settings.permissions.ruleKind.mcp_tool");
  }
}

export function TrustSettingsPane(): JSX.Element {
  // Trusted folders
  const folders = signal<TrustedFolder[]>([]);
  const folderPath = signal("");
  const folderLevel = signal<FolderTrustLevel>("standard");
  const granting = signal(false);
  const updatingPath = signal<string | null>(null);
  const revokeTarget = signal<TrustedFolder | null>(null);

  // Default execution permission mode (ZC-12)
  const permissionMode = signal<ExecutionPermissionMode>("guarded");
  const confirmAutoOpen = signal(false);

  // Workspace permission whitelist rules (ZC-12)
  const rules = signal<WorkspacePermissionRule[]>([]);
  const ruleWorkspace = signal("");
  const ruleKind = signal<PermissionRuleKind>("shell_prefix");
  const rulePattern = signal("");
  const ruleNote = signal("");
  const ruleError = signal<string | null>(null);
  const addingRule = signal(false);

  const loadAll = async () => {
    const [folderList, ruleList, prefs] = await Promise.all([
      nativeBridge.trustList().catch(() => [] as TrustedFolder[]),
      nativeBridge.permissionRulesList().catch(() => [] as WorkspacePermissionRule[]),
      nativeBridge.appStateGet().catch(() => null),
    ]);
    folders.set(folderList);
    rules.set(ruleList);
    if (!ruleWorkspace() && folderList.length > 0) {
      ruleWorkspace.set(folderList[0].path);
    } else if (!ruleWorkspace() && prefs?.lastRepoRoot) {
      ruleWorkspace.set(prefs.lastRepoRoot);
    }
    const savedMode = prefs?.extra?.defaultPermissionMode;
    if (
      savedMode === "plan" ||
      savedMode === "ask" ||
      savedMode === "guarded" ||
      savedMode === "auto"
    ) {
      permissionMode.set(savedMode);
    }
  };

  void loadAll();

  const handlePickFolder = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (picked) {
        folderPath.set(picked);
      }
    } catch {
      // cancelled or headless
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
      if (!ruleWorkspace()) ruleWorkspace.set(granted.path);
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

  /** In-place trust level update without revoking/re-adding the folder (ZC-12). */
  const handleChangeFolderLevel = async (folder: TrustedFolder, nextLevel: FolderTrustLevel) => {
    if (folder.level === nextLevel) return;
    updatingPath.set(folder.path);
    const prevFolders = folders();
    folders.update((list) =>
      list.map((f) => (f.path === folder.path ? { ...f, level: nextLevel } : f)),
    );
    try {
      const updated = await nativeBridge.trustGrant(
        folder.path,
        nextLevel,
        folder.label ?? undefined,
      );
      folders.update((list) => list.map((f) => (f.path === updated.path ? updated : f)));
    } catch (err) {
      folders.set(prevFolders);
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

  const persistPermissionMode = async (nextMode: ExecutionPermissionMode) => {
    permissionMode.set(nextMode);
    try {
      const prefs = await nativeBridge.appStateGet().catch(() => null);
      await nativeBridge.appStatePatch({
        extra: { ...(prefs?.extra ?? {}), defaultPermissionMode: nextMode },
      });
    } catch {
      // keep reactive state
    }
  };

  const handlePermissionModeSelect = (nextMode: ExecutionPermissionMode) => {
    if (nextMode === permissionMode()) return;
    if (nextMode === "auto") {
      confirmAutoOpen.set(true);
      return;
    }
    void persistPermissionMode(nextMode);
  };

  const handleAddRule = async () => {
    const ws = ruleWorkspace().trim();
    if (!ws) {
      ruleError.set(t("settings.trust.dirPath"));
      return;
    }
    const validationErr = validatePermissionRulePattern(ruleKind(), rulePattern());
    if (validationErr) {
      ruleError.set(validationErr);
      pushToast({
        title: t("settings.permissions.ruleRejected"),
        description: validationErr,
        severity: "warning",
      });
      return;
    }
    ruleError.set(null);
    addingRule.set(true);
    try {
      const created = await nativeBridge.permissionRulesAdd({
        workspacePath: ws,
        kind: ruleKind(),
        pattern: rulePattern().trim(),
        note: ruleNote().trim() || null,
      });
      animateAgentLayout(160);
      rules.update((list) => [...list.filter((r) => r.id !== created.id), created]);
      rulePattern.set("");
      ruleNote.set("");
      pushToast({ title: t("settings.permissions.ruleAdded"), severity: "success" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ruleError.set(msg);
      pushToast({
        title: t("settings.permissions.ruleRejected"),
        description: msg,
        severity: "danger",
      });
    } finally {
      addingRule.set(false);
    }
  };

  const handleRemoveRule = async (rule: WorkspacePermissionRule) => {
    try {
      await nativeBridge.permissionRulesRemove(rule.id);
      animateAgentLayout(160);
      rules.update((list) => list.filter((r) => r.id !== rule.id));
      toastUndo(t("settings.permissions.ruleRemoved"), () => {
        void nativeBridge
          .permissionRulesAdd({
            workspacePath: rule.workspacePath,
            kind: rule.kind,
            pattern: rule.pattern,
            note: rule.note ?? null,
          })
          .then((restored) => {
            animateAgentLayout(160);
            rules.update((list) => [...list, restored]);
          });
      });
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const levelOptions = (): readonly ToneSegmentedItem<FolderTrustLevel>[] => [
    { value: "read_only", label: t("settings.trust.level.read_only") },
    { value: "standard", label: t("settings.trust.level.standard") },
    { value: "full_agent", label: t("settings.trust.level.full_agent") },
  ];

  const levelCardOptions = (): readonly SettingsOptionCardItem<FolderTrustLevel>[] => [
    { value: "read_only", title: t("settings.trust.level.read_only"), icon: "eye", testID: "trust-level-opt-read_only" },
    { value: "standard", title: t("settings.trust.level.standard"), icon: "shield", testID: "trust-level-opt-standard" },
    { value: "full_agent", title: t("settings.trust.level.full_agent"), icon: "zap", testID: "trust-level-opt-full_agent" },
  ];

  const permissionModeOptions = (): readonly SettingsOptionCardItem<ExecutionPermissionMode>[] => [
    { value: "plan", title: t("settings.permissions.mode.plan"), image: SETTINGS_PERMISSION_MODE_ASSETS.plan, imageVariant: "badge", testID: "trust-permission-mode-plan" },
    { value: "ask", title: t("settings.permissions.mode.ask"), image: SETTINGS_PERMISSION_MODE_ASSETS.ask, imageVariant: "badge", testID: "trust-permission-mode-ask" },
    { value: "guarded", title: t("settings.permissions.mode.guarded"), image: SETTINGS_PERMISSION_MODE_ASSETS.guarded, imageVariant: "badge", testID: "trust-permission-mode-guarded" },
    { value: "auto", title: t("settings.permissions.mode.auto"), image: SETTINGS_PERMISSION_MODE_ASSETS.auto, imageVariant: "badge", testID: "trust-permission-mode-auto" },
  ];

  const ruleKindOptions = (): readonly ToneSegmentedItem<PermissionRuleKind>[] => [
    { value: "shell_prefix", label: t("settings.permissions.ruleKind.shell_prefix") },
    { value: "tool", label: t("settings.permissions.ruleKind.tool") },
    { value: "mcp_tool", label: t("settings.permissions.ruleKind.mcp_tool") },
  ];

  const activeWorkspaceRules = computed(() => {
    const ws = ruleWorkspace().trim();
    if (!ws) return rules();
    return rules().filter((r) => r.workspacePath === ws);
  });

  return (
    <View testID="trust-settings-pane" class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.trust.title")}</Text>

      {/* Grant Trusted Folder Card */}
      <View style={G2} class="rounded-xl bg-surface p-4 gap-3">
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

        <SettingsOptionCards
          items={levelCardOptions()}
          value={folderLevel}
          compact={true}
          accessibilityLabel={t("settings.trust.levelA11y")}
          testID="trust-folder-level-cards"
          onChange={(level) => folderLevel.set(level)}
        />
        <View class="flex-row items-center justify-end">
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

      {/* Trusted Folders List (with in-place level switcher) */}
      <If when={folders().length > 0} else={<ToneEmpty title={t("settings.trust.empty")} />}>
        <View style={G2} class="rounded-xl bg-surface overflow-hidden">
          <Each of={folders()} key={(f) => f.path}>
            {(folder, idx) => (
              <View
                class={`min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-3 flex-wrap ${idx() < folders().length - 1 ? "border-b border-border" : ""}`}
              >
                <View class="flex-1 min-w-[180px] gap-0.5">
                  <Text class="text-base font-medium text-foreground truncate">
                    {folder().label || folder().path}
                  </Text>
                  <If when={Boolean(folder().label)}>
                    <Text class="text-sm font-mono text-ink-tertiary truncate">
                      {folder().path}
                    </Text>
                  </If>
                </View>
                <View class="flex-row items-center gap-1.5 shrink-0 flex-wrap">
                  <ToneSegmented
                    items={levelOptions()}
                    value={() => folder().level}
                    size="sm"
                    accessibilityLabel={t("settings.trust.levelA11y")}
                    testID={`trust-level-switch-${folder().path}`}
                    class="w-[216px]"
                    onChange={(nextLevel) => void handleChangeFolderLevel(folder(), nextLevel)}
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
                    disabled={updatingPath() === folder().path}
                    testID={`trust-revoke-${folder().path}`}
                    onPress={() => revokeTarget.set(folder())}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Default Execution Permission Mode (ZC-12) */}
      <View testID="trust-permission-mode-card" style={G2} class="rounded-xl bg-surface p-4 gap-3">
        <View class="flex-row items-center gap-2.5">
          <SettingsRowIconBadge name="shield" />
          <Text class="text-base font-semibold text-foreground">
            {t("settings.permissions.modeLabel")}
          </Text>
        </View>
        <SettingsOptionCards
          items={permissionModeOptions()}
          value={permissionMode}
          accessibilityLabel={t("settings.permissions.modeLabel")}
          testID="trust-permission-mode-segmented"
          onChange={handlePermissionModeSelect}
        />
      </View>

      {/* Workspace Persistent Permission Whitelist Rules (ZC-12) */}
      <View testID="trust-permission-rules-section" class="gap-2.5">
        <Text class="text-lg font-semibold text-foreground px-1">
          {t("settings.permissions.rulesTitle")}
        </Text>

        <View style={G2} class="rounded-xl bg-surface p-4 gap-3">
          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.trust.dirPath")}
              value={ruleWorkspace()}
              placeholder="/Users/you/project"
              testID="perm-rule-workspace-input"
              class="flex-1"
              onChange={(v) => ruleWorkspace.set(v)}
            />
          </View>

          <ToneSegmented
            items={ruleKindOptions()}
            value={ruleKind}
            size="sm"
            testID="perm-rule-kind-segmented"
            onChange={(k) => {
              ruleKind.set(k);
              if (ruleError()) ruleError.set(null);
            }}
          />

          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.permissions.rulePatternLabel")}
              value={rulePattern()}
              placeholder={t("settings.permissions.rulePatternPlaceholder")}
              error={ruleError()}
              testID="perm-rule-pattern-input"
              class="flex-1"
              onChange={(v) => {
                rulePattern.set(v);
                if (ruleError()) ruleError.set(null);
              }}
              onSubmit={() => void handleAddRule()}
            />
            <ToneInput
              label={t("settings.permissions.ruleNoteLabel")}
              value={ruleNote()}
              placeholder={t("settings.permissions.ruleNotePlaceholder")}
              testID="perm-rule-note-input"
              class="flex-1"
              onChange={(v) => ruleNote.set(v)}
              onSubmit={() => void handleAddRule()}
            />
          </View>

          <View class="flex-row justify-end">
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.permissions.addRule")}
              busy={addingRule()}
              testID="perm-rule-add-btn"
              onPress={() => void handleAddRule()}
            />
          </View>
        </View>

        <If
          when={activeWorkspaceRules().length > 0}
          else={<ToneEmpty title={t("settings.permissions.ruleEmpty")} />}
        >
          <View style={G2} class="rounded-xl bg-surface overflow-hidden">
            <Each of={activeWorkspaceRules()} key={(r) => r.id}>
              {(rule, idx) => (
                <View
                  testID={`perm-rule-row-${rule().id}`}
                  class={`min-h-[48px] px-4 py-2.5 flex-row items-center justify-between gap-3 ${idx() < activeWorkspaceRules().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2 flex-wrap">
                      <ToneBadge label={ruleKindLabel(rule().kind)} tone="neutral" />
                      <Text class="text-base font-mono font-medium text-foreground">
                        {rule().pattern}
                      </Text>
                    </View>
                    <Text class="text-sm text-ink-tertiary truncate">
                      {rule().note
                        ? `${rule().note} · ${rule().workspacePath}`
                        : rule().workspacePath}
                    </Text>
                  </View>
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("settings.permissions.removeRule")}
                    testID={`perm-rule-remove-${rule().id}`}
                    onPress={() => void handleRemoveRule(rule())}
                  />
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* Auto Mode High-Risk Confirmation Dialog (ZC-12) */}
      <ToneDialog
        open={confirmAutoOpen()}
        role="alertdialog"
        title={t("settings.permissions.mode.auto")}
        description={t("settings.permissions.mode.autoDesc")}
        testID="trust-auto-confirm-dialog"
        onClose={() => confirmAutoOpen.set(false)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => confirmAutoOpen.set(false)}
            />
            <ToneButton
              variant="danger"
              label={t("common.confirm")}
              testID="trust-auto-confirm-btn"
              onPress={() => {
                confirmAutoOpen.set(false);
                void persistPermissionMode("auto");
              }}
            />
          </>
        }
      />

      {/* Revoke Folder Confirmation Dialog */}
      <ToneDialog
        open={Boolean(revokeTarget())}
        role="alertdialog"
        title={t("settings.trust.revokeTitle")}
        description={t("settings.trust.revokeDesc", { path: revokeTarget()?.path ?? "" })}
        onClose={() => revokeTarget.set(null)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => revokeTarget.set(null)}
            />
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
