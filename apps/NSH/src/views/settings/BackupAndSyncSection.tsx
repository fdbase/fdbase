/**
 * BackupAndSyncSection — Portable PG17 + blobs AES-256-GCM encrypted backup,
 * integrity verification, cross-machine restore, and controlled remote sync
 * to a self-hosted `fdbased` instance (ROADMAP §7 P2-2).
 */
import { type JSX, signal, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import type {
  BackupSummary,
  BackupVerifyResult,
  RemoteBackupSyncResult,
  RestoreSummary,
} from "../../lib/types";
import {
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";

export type BackupTab = "backup" | "restore" | "sync";

export const MIN_BACKUP_PASSPHRASE_LEN = 8;

function isLoopbackHttpUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.startsWith("http://127.0.0.1") ||
    lower.startsWith("http://localhost") ||
    lower.startsWith("http://[::1]")
  );
}

export function validateBackupCreateForm(
  outputPath: string,
  passphrase: string,
  confirmPassphrase: string,
  isEn: boolean,
): string | null {
  if (!outputPath.trim()) {
    return isEn ? "Output archive path is required." : "请填写加密备份归档输出路径。";
  }
  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LEN) {
    return isEn
      ? `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LEN} characters.`
      : `备份口令长度不能少于 ${MIN_BACKUP_PASSPHRASE_LEN} 位。`;
  }
  if (passphrase !== confirmPassphrase) {
    return isEn ? "Passphrases do not match." : "两次输入的备份口令不一致。";
  }
  return null;
}

export function validateBackupRestoreForm(
  archivePath: string,
  passphrase: string,
  isEn: boolean,
): string | null {
  if (!archivePath.trim()) {
    return isEn ? "Backup archive path is required." : "请填写待校验或恢复的归档文件路径。";
  }
  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LEN) {
    return isEn
      ? `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LEN} characters.`
      : `解密口令长度不能少于 ${MIN_BACKUP_PASSPHRASE_LEN} 位。`;
  }
  return null;
}

export function validateRemoteSyncForm(
  archivePath: string,
  serverUrl: string,
  isEn: boolean,
): string | null {
  if (!archivePath.trim()) {
    return isEn ? "Backup archive path is required." : "请填写待同步的加密归档路径。";
  }
  const cleanUrl = serverUrl.trim();
  if (!cleanUrl) {
    return isEn ? "Remote fdbased instance URL is required." : "请填写目标远端 fdbased 实例 URL。";
  }
  if (cleanUrl.startsWith("https://") || isLoopbackHttpUrl(cleanUrl)) {
    return null;
  }
  if (cleanUrl.startsWith("http://")) {
    return isEn
      ? "Remote sync requires HTTPS for non-loopback servers."
      : "安全护栏：非本机回环地址必须使用 HTTPS 执行远端同步。";
  }
  return isEn
    ? "Enter a valid https:// (or loopback http://) URL."
    : "请输入有效的 https://（或本机回环 http://）实例地址。";
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function shortHash(sha?: string | null): string {
  const s = (sha ?? "").trim();
  return s.length > 14 ? `${s.slice(0, 12)}…` : s || "—";
}

export function BackupAndSyncSection(): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const activeTab = signal<BackupTab>("backup");

  // Backup create fields (independent per-field signals per NSH #7538)
  const outputPath = signal("~/Backups/fdbase-portable.fdbbackup");
  const backupPassphrase = signal("");
  const backupPassphraseConfirm = signal("");
  const creatingBackup = signal(false);
  const createError = signal<string | null>(null);
  const lastBackup = signal<BackupSummary | null>(null);

  // Restore & verify fields
  const restoreArchivePath = signal("");
  const restorePassphrase = signal("");
  const restoreTargetDir = signal("");
  const verifyingBackup = signal(false);
  const restoringBackup = signal(false);
  const restoreError = signal<string | null>(null);
  const verifyResult = signal<BackupVerifyResult | null>(null);
  const restoreResult = signal<RestoreSummary | null>(null);
  const confirmRestoreOpen = signal(false);

  // Remote controlled sync fields
  const syncArchivePath = signal("");
  const syncRemoteUrl = signal("");
  const syncBearerToken = signal("");
  const syncingRemote = signal(false);
  const syncError = signal<string | null>(null);
  const syncResult = signal<RemoteBackupSyncResult | null>(null);

  const tabItems = (): readonly ToneSegmentedItem<BackupTab>[] => [
    {
      value: "backup",
      label: isEn() ? "Encrypted Backup" : "加密备份",
      testID: "backup-tab-backup",
    },
    {
      value: "restore",
      label: isEn() ? "Verify & Restore" : "校验与恢复",
      testID: "backup-tab-restore",
    },
    {
      value: "sync",
      label: isEn() ? "Remote Sync" : "远端同步",
      testID: "backup-tab-sync",
    },
  ];

  const handleCreateBackup = async () => {
    const err = validateBackupCreateForm(
      outputPath(),
      backupPassphrase(),
      backupPassphraseConfirm(),
      isEn(),
    );
    if (err) {
      createError.set(err);
      return;
    }
    creatingBackup.set(true);
    createError.set(null);
    try {
      const summary = await nativeBridge.backupCreate({
        outputPath: outputPath().trim(),
        passphrase: backupPassphrase(),
      });
      animateAgentLayout(160);
      lastBackup.set(summary);
      backupPassphrase.set("");
      backupPassphraseConfirm.set("");
      if (!restoreArchivePath().trim()) restoreArchivePath.set(summary.archivePath);
      if (!syncArchivePath().trim()) syncArchivePath.set(summary.archivePath);
      pushToast({
        title: isEn() ? "Encrypted backup created" : "已生成 AES-256-GCM 加密备份",
        severity: "success",
      });
    } catch (e) {
      createError.set(e instanceof Error ? e.message : String(e));
    } finally {
      creatingBackup.set(false);
    }
  };

  const handleVerifyBackup = async () => {
    const err = validateBackupRestoreForm(restoreArchivePath(), restorePassphrase(), isEn());
    if (err) {
      restoreError.set(err);
      return;
    }
    verifyingBackup.set(true);
    restoreError.set(null);
    verifyResult.set(null);
    try {
      const res = await nativeBridge.backupVerify({
        archivePath: restoreArchivePath().trim(),
        passphrase: restorePassphrase(),
      });
      animateAgentLayout(160);
      verifyResult.set(res);
      pushToast({
        title: isEn() ? "Archive integrity verified" : "归档完整性校验通过",
        severity: "success",
      });
    } catch (e) {
      restoreError.set(e instanceof Error ? e.message : String(e));
    } finally {
      verifyingBackup.set(false);
    }
  };

  const handleRequestRestore = () => {
    const err = validateBackupRestoreForm(restoreArchivePath(), restorePassphrase(), isEn());
    if (err) {
      restoreError.set(err);
      return;
    }
    restoreError.set(null);
    confirmRestoreOpen.set(true);
  };

  const handleConfirmRestore = async () => {
    confirmRestoreOpen.set(false);
    restoringBackup.set(true);
    restoreError.set(null);
    try {
      const summary = await nativeBridge.backupRestore({
        archivePath: restoreArchivePath().trim(),
        passphrase: restorePassphrase(),
        targetDataDir: restoreTargetDir().trim() || undefined,
      });
      animateAgentLayout(160);
      restoreResult.set(summary);
      restorePassphrase.set("");
      pushToast({
        title: isEn() ? "Backup restored successfully" : "跨机数据恢复完成",
        severity: "success",
      });
    } catch (e) {
      restoreError.set(e instanceof Error ? e.message : String(e));
    } finally {
      restoringBackup.set(false);
    }
  };

  const handleSyncRemote = async () => {
    const err = validateRemoteSyncForm(syncArchivePath(), syncRemoteUrl(), isEn());
    if (err) {
      syncError.set(err);
      return;
    }
    syncingRemote.set(true);
    syncError.set(null);
    syncResult.set(null);
    try {
      const res = await nativeBridge.backupSyncRemote({
        archivePath: syncArchivePath().trim(),
        serverUrl: syncRemoteUrl().trim().replace(/\/$/, ""),
        bearerToken: syncBearerToken().trim() || undefined,
      });
      animateAgentLayout(160);
      syncResult.set(res);
      syncBearerToken.set("");
      pushToast({
        title: isEn() ? "Encrypted backup synced to remote server" : "加密归档已受控同步至远端实例",
        severity: "success",
      });
    } catch (e) {
      syncError.set(e instanceof Error ? e.message : String(e));
    } finally {
      syncingRemote.set(false);
    }
  };

  return (
    <View testID="backup-sync-section" class="gap-2.5">
      <View class="flex-row items-center justify-between gap-2 px-1">
        <View class="gap-0.5">
          <Text class="text-sm font-semibold text-foreground">
            {isEn() ? "Local PG17 Encrypted Backup & Remote Sync" : "本地 PG17 加密备份与远端受控同步"}
          </Text>
          <Text class="text-xs text-ink-tertiary">
            {isEn()
              ? "AES-256-GCM + Argon2id encrypted archives for portable PG17 dumps and blobs."
              : "基于 Argon2id + AES-256-GCM 打包本机 PG17 与 blobs，支持跨机恢复与远端加密同步。"}
          </Text>
        </View>
        <ToneBadge label="AES-256-GCM" tone="accent" />
      </View>

      <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3.5">
        <View class="flex-row items-center justify-between">
          <ToneSegmented
            items={tabItems()}
            value={activeTab}
            accessibilityLabel={isEn() ? "Backup operations" : "备份与同步操作"}
            onChange={(next) => {
              animateAgentLayout(150);
              activeTab.set(next);
            }}
          />
        </View>

        {/* Tab 1: Create Encrypted Backup */}
        <If when={activeTab() === "backup"}>
          <View testID="backup-create-panel" class="gap-3">
            <ToneInput
              label={isEn() ? "Archive Output Path" : "归档输出路径"}
              value={outputPath()}
              placeholder="~/Backups/fdbase-portable.fdbbackup"
              testID="backup-output-path-input"
              onChange={(v) => outputPath.set(v)}
            />
            <View class="flex-row gap-2">
              <ToneInput
                label={isEn() ? "Backup Passphrase (8+ chars)" : "加密口令（至少 8 位）"}
                value={backupPassphrase()}
                masked={true}
                placeholder={isEn() ? "Enter strong passphrase" : "输入高强度加密口令"}
                testID="backup-passphrase-input"
                class="flex-1"
                onChange={(v) => backupPassphrase.set(v)}
              />
              <ToneInput
                label={isEn() ? "Confirm Passphrase" : "确认口令"}
                value={backupPassphraseConfirm()}
                masked={true}
                placeholder={isEn() ? "Re-enter passphrase" : "再次输入口令"}
                testID="backup-passphrase-confirm-input"
                class="flex-1"
                onChange={(v) => backupPassphraseConfirm.set(v)}
              />
            </View>
            <If when={Boolean(createError())}>
              <Text testID="backup-create-error" class="text-xs text-destructive">
                {createError() ?? ""}
              </Text>
            </If>
            <View class="flex-row items-center justify-end">
              <ToneButton
                variant="primary"
                size="sm"
                label={isEn() ? "Create Encrypted Archive" : "一键生成加密备份"}
                busy={creatingBackup()}
                testID="backup-create-btn"
                onPress={() => void handleCreateBackup()}
              />
            </View>

            <If when={lastBackup()}>
              {(bk) => (
                <View
                  testID="backup-create-result"
                  style={G2}
                  class="rounded-[12px] bg-background border border-border p-3 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-foreground">
                      {`${isEn() ? "Backup ID" : "备份编号"}: ${bk().backupId}`}
                    </Text>
                    <ToneBadge
                      label={bk().pgDumpIncluded ? "PG17 + Blobs" : "Blobs"}
                      tone="success"
                    />
                  </View>
                  <Text class="text-xs font-mono text-ink-secondary truncate">
                    {bk().archivePath}
                  </Text>
                  <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
                    {`${formatByteSize(bk().archiveSizeBytes)} · ${bk().blobCount} blobs · SHA-256 ${shortHash(bk().archiveSha256)}`}
                  </Text>
                </View>
              )}
            </If>
          </View>
        </If>

        {/* Tab 2: Verify & Cross-Machine Restore */}
        <If when={activeTab() === "restore"}>
          <View testID="backup-restore-panel" class="gap-3">
            <ToneInput
              label={isEn() ? "Archive File Path (.fdbbackup)" : "加密归档文件路径 (.fdbbackup)"}
              value={restoreArchivePath()}
              placeholder="/Users/.../fdbase-portable.fdbbackup"
              testID="restore-archive-path-input"
              onChange={(v) => restoreArchivePath.set(v)}
            />
            <View class="flex-row gap-2">
              <ToneInput
                label={isEn() ? "Archive Passphrase" : "解密口令"}
                value={restorePassphrase()}
                masked={true}
                placeholder={isEn() ? "Enter backup passphrase" : "输入归档解密口令"}
                testID="restore-passphrase-input"
                class="flex-1"
                onChange={(v) => restorePassphrase.set(v)}
              />
              <ToneInput
                label={isEn() ? "Target Data Dir (optional)" : "目标数据目录（可选）"}
                value={restoreTargetDir()}
                placeholder={isEn() ? "Default local PG17 data dir" : "默认恢复至本机 PG17 目录"}
                testID="restore-target-dir-input"
                class="flex-1"
                onChange={(v) => restoreTargetDir.set(v)}
              />
            </View>
            <If when={Boolean(restoreError())}>
              <Text testID="backup-restore-error" class="text-xs text-destructive">
                {restoreError() ?? ""}
              </Text>
            </If>
            <View class="flex-row items-center justify-end gap-2">
              <ToneButton
                variant="secondary"
                size="sm"
                label={isEn() ? "Verify Integrity" : "校验完整性"}
                busy={verifyingBackup()}
                disabled={restoringBackup()}
                testID="backup-verify-btn"
                onPress={() => void handleVerifyBackup()}
              />
              <ToneButton
                variant="primary"
                size="sm"
                label={isEn() ? "Restore Archive" : "一键跨机恢复"}
                busy={restoringBackup()}
                disabled={verifyingBackup()}
                testID="backup-restore-btn"
                onPress={handleRequestRestore}
              />
            </View>

            <If when={verifyResult()}>
              {(ver) => (
                <View
                  testID="backup-verify-result"
                  style={G2}
                  class="rounded-[12px] bg-background border border-border p-3 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-foreground">
                      {`${ver().backupId} · ${ver().engine.toUpperCase()}`}
                    </Text>
                    <ToneBadge
                      label={ver().valid ? (isEn() ? "AEAD Valid" : "校验通过") : (isEn() ? "Invalid" : "校验失败")}
                      tone={ver().valid ? "success" : "danger"}
                    />
                  </View>
                  <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
                    {`${ver().verifiedFiles} files · ${ver().blobCount} blobs · SHA-256 ${shortHash(ver().archiveSha256)}`}
                  </Text>
                </View>
              )}
            </If>

            <If when={restoreResult()}>
              {(rest) => (
                <View
                  testID="backup-restore-result"
                  style={G2}
                  class="rounded-[12px] bg-background border border-border p-3 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-foreground">
                      {isEn() ? `Restored ${rest().backupId}` : `已恢复 ${rest().backupId}`}
                    </Text>
                    <ToneBadge
                      label={rest().pgRestoreExecuted ? "pg_restore OK" : "Files Restored"}
                      tone="success"
                    />
                  </View>
                  <Text class="text-xs font-mono text-ink-secondary truncate">
                    {rest().targetDataDir}
                  </Text>
                  <Text class="text-xs text-ink-tertiary tabular-nums">
                    {`${rest().restoredBlobs} blobs · ${formatByteSize(rest().restoredBytes)}`}
                  </Text>
                </View>
              )}
            </If>
          </View>
        </If>

        {/* Tab 3: Controlled Remote Sync */}
        <If when={activeTab() === "sync"}>
          <View testID="backup-sync-panel" class="gap-3">
            <ToneInput
              label={isEn() ? "Encrypted Archive Path" : "加密归档路径"}
              value={syncArchivePath()}
              placeholder="/Users/.../fdbase-portable.fdbbackup"
              testID="sync-archive-path-input"
              onChange={(v) => syncArchivePath.set(v)}
            />
            <View class="flex-row gap-2">
              <ToneInput
                label={isEn() ? "Self-Hosted fdbased URL" : "目标远端 fdbased 实例 URL"}
                value={syncRemoteUrl()}
                placeholder="https://fdbase.example.com"
                testID="sync-remote-url-input"
                class="flex-1"
                onChange={(v) => syncRemoteUrl.set(v)}
              />
              <ToneInput
                label={isEn() ? "API Token (optional)" : "访问令牌（可选）"}
                value={syncBearerToken()}
                masked={true}
                placeholder="fdb_..."
                testID="sync-bearer-token-input"
                class="flex-1"
                onChange={(v) => syncBearerToken.set(v)}
              />
            </View>
            <If when={Boolean(syncError())}>
              <Text testID="backup-sync-error" class="text-xs text-destructive">
                {syncError() ?? ""}
              </Text>
            </If>
            <View class="flex-row items-center justify-end">
              <ToneButton
                variant="primary"
                size="sm"
                label={isEn() ? "Sync to Remote Instance" : "执行远端受控同步"}
                busy={syncingRemote()}
                testID="backup-sync-btn"
                onPress={() => void handleSyncRemote()}
              />
            </View>

            <If when={syncResult()}>
              {(res) => (
                <View
                  testID="backup-sync-result"
                  style={G2}
                  class="rounded-[12px] bg-background border border-border p-3 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-foreground">
                      {`${res().backupId} → ${res().serverUrl}`}
                    </Text>
                    <ToneBadge
                      label={res().synced ? (isEn() ? "Synced" : "同步成功") : "Failed"}
                      tone={res().synced ? "success" : "danger"}
                    />
                  </View>
                  <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
                    {`${formatByteSize(res().bytesUploaded)} · HTTP ${res().remoteStatus}${res().remoteRef ? ` · ref ${res().remoteRef}` : ""}`}
                  </Text>
                </View>
              )}
            </If>
          </View>
        </If>
      </View>

      <ToneDialog
        open={confirmRestoreOpen()}
        role="alertdialog"
        testID="backup-restore-confirm-dialog"
        title={isEn() ? "Confirm Cross-Machine Restore" : "确认执行跨机数据恢复"}
        description={
          isEn()
            ? "Restoring will overwrite local blobs and stage the PG17 dump in the target data directory. Continue?"
            : "恢复操作将把加密归档中的 PG17 转储与 blobs 写入目标数据目录，请确认已完成完整性校验。"
        }
        onClose={() => confirmRestoreOpen.set(false)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={isEn() ? "Cancel" : "取消"}
              onPress={() => confirmRestoreOpen.set(false)}
            />
            <ToneButton
              variant="primary"
              label={isEn() ? "Confirm Restore" : "确认恢复"}
              testID="backup-restore-confirm-btn"
              onPress={() => void handleConfirmRestore()}
            />
          </>
        }
      />
    </View>
  );
}
