import { mount, Scroll, signal, Text, View } from "nsh";
import { configureApiClient } from "../../lib/api";
import { setNativeBridgeForTest } from "../../lib/native";
import {
  activeServer,
  authToken,
  bootState,
  dispatchEdgeEvent,
} from "../../lib/store";
import type { DesktopUpdaterStatus } from "../../lib/types";
import { ServerOnboardingView } from "../../shell/ServerOnboardingView";
import { ToneButton } from "../../ui";
import { BackupAndSyncSection } from "./BackupAndSyncSection";
import { UpdaterSection } from "./UpdaterSection";

const LOOPBACK_ORIGIN = ["http://", "127.0.0.1:8787"].join("");
const OLLAMA_ORIGIN = ["http://", "127.0.0.1:11434"].join("");
const REMOTE_TEST_ORIGIN = ["https://", "remote.fdbase.test"].join("");

function Harness() {
  const activePanel = signal<"onboarding" | "updater" | "backup">("onboarding");
  const updaterFailDownload = signal(false);
  const updaterUnconfigured = signal(false);
  const updaterNotPublished = signal(false);
  const completedCount = signal(0);
  const importedLog = signal<string[]>([]);
  const backupLog = signal<string>("idle");

  bootState.set("onboarding");

  configureApiClient({
    getOrigin: () => activeServer()?.origin ?? LOOPBACK_ORIGIN,
    getToken: () => authToken() ?? "tok_test_p2",
  });

  const updaterState = signal<DesktopUpdaterStatus>({
    phase: "idle",
    currentVersion: "1.0.0",
    latestVersion: null,
    updateAvailable: false,
    channel: "stable",
    notesMd: "",
    publishedAt: null,
    artifactUrl: null,
    expectedSha256: null,
    downloadedPath: null,
    verifiedSha256: null,
    lastCheckedAt: null,
    error: null,
    sourceUrl: null,
    serverVersion: null,
    serverUpdateAvailable: false,
    message: null,
    defaultSourceUrl: "https://fdbase.com/releases/desktop-manifest.json",
    customManifestUrl: null,
    customManifestPublicKey: null,
    effectiveSourceUrl: "https://fdbase.com/releases/desktop-manifest.json",
    hasPublicKey: false,
  });

  setNativeBridgeForTest({
    localAiProbe: async () => [
      {
        id: "ollama-local",
        sourceTool: "ollama",
        name: "Ollama (Local)",
        kind: "ollama",
        baseUrl: OLLAMA_ORIGIN,
        defaultModel: "qwen2.5-coder:7b",
        models: ["qwen2.5-coder:7b", "llama3.2:latest"],
        hasApiKey: false,
        sourceHint: "ollama:loopback",
      },
      {
        id: "claude-code",
        sourceTool: "claude_code",
        name: "Claude Code",
        kind: "anthropic",
        baseUrl: `${REMOTE_TEST_ORIGIN}/anthropic`,
        defaultModel: "claude-sonnet-4-20250514",
        models: ["claude-sonnet-4-20250514"],
        hasApiKey: true,
        sourceHint: "~/.claude/settings.json",
      },
      {
        id: "codex-cli",
        sourceTool: "codex",
        name: "OpenAI Codex",
        kind: "openai",
        baseUrl: `${REMOTE_TEST_ORIGIN}/openai/v1`,
        defaultModel: "o4-mini",
        models: ["o4-mini"],
        hasApiKey: true,
        sourceHint: "~/.codex",
      },
      {
        id: "zcode",
        sourceTool: "z_code",
        name: "ZCode",
        kind: "openai_compatible",
        baseUrl: `${REMOTE_TEST_ORIGIN}/zcode/v1`,
        defaultModel: "deepseek-r1",
        models: ["deepseek-r1", "qwen-max"],
        hasApiKey: true,
        sourceHint: "~/.zcode/config.json",
      },
    ],
    localAiImportProvider: async (req) => {
      importedLog.update((list) => [...list, req.candidateId]);
      return {
        candidateId: req.candidateId,
        imported: true,
        providerId: `prov-${req.candidateId}`,
        name: req.candidateId,
        kind: "anthropic",
        baseUrl: `${REMOTE_TEST_ORIGIN}/anthropic`,
        defaultModel: "claude-sonnet-4-20250514",
        models: ["claude-sonnet-4-20250514"],
        hasApiKey: true,
      };
    },
    updaterStatus: async () => updaterState(),
    updaterConfigSet: async (req) => {
      const defUrl = "https://fdbase.com/releases/desktop-manifest.json";
      const customUrl = req.resetToDefault ? null : (req.manifestUrl?.trim() || null);
      const customKey = req.resetToDefault ? null : (req.manifestPublicKey?.trim() || null);
      const next: DesktopUpdaterStatus = {
        ...updaterState(),
        phase: "idle",
        latestVersion: null,
        updateAvailable: false,
        error: null,
        message: null,
        defaultSourceUrl: defUrl,
        customManifestUrl: customUrl,
        customManifestPublicKey: customKey,
        effectiveSourceUrl: customUrl ?? defUrl,
        hasPublicKey: Boolean(customKey),
      };
      updaterState.set(next);
      return next;
    },
    updaterCheck: async () => {
      if (updaterNotPublished()) {
        const notPub: DesktopUpdaterStatus = {
          ...updaterState(),
          phase: "not_published",
          latestVersion: null,
          updateAvailable: false,
          notesMd: "",
          publishedAt: null,
          artifactUrl: null,
          expectedSha256: null,
          downloadedPath: null,
          verifiedSha256: null,
          lastCheckedAt: "2027-01-02T03:40:07.823783+00:00",
          error: null,
          sourceUrl: "https://fdbase.com/releases/desktop-manifest.json",
          serverVersion: "1.0.0",
          serverUpdateAvailable: false,
          message: "Desktop release channel is not published yet",
        };
        updaterState.set(notPub);
        return notPub;
      }
      if (updaterUnconfigured()) {
        const unconf: DesktopUpdaterStatus = {
          ...updaterState(),
          phase: "unconfigured",
          latestVersion: null,
          updateAvailable: false,
          notesMd: "",
          publishedAt: null,
          artifactUrl: null,
          expectedSha256: null,
          downloadedPath: null,
          verifiedSha256: null,
          lastCheckedAt: "2027-01-02T03:40:07.823783+00:00",
          error: null,
          sourceUrl: null,
          serverVersion: "1.0.0",
          serverUpdateAvailable: false,
          message: null,
        };
        updaterState.set(unconf);
        return unconf;
      }
      const next: DesktopUpdaterStatus = {
        ...updaterState(),
        phase: "available",
        latestVersion: "1.1.0",
        updateAvailable: true,
        notesMd: "Faster portable PG17 and AES-256-GCM encrypted backup support.",
        publishedAt: "2027-01-01T00:00:00.123456+00:00",
        artifactUrl: `${REMOTE_TEST_ORIGIN}/downloads/FDBase-v1.1.0-darwin-arm64.tar.gz`,
        expectedSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        downloadedPath: null,
        verifiedSha256: null,
        lastCheckedAt: "2027-01-02T03:40:07.823783+00:00",
        error: null,
        sourceUrl: `${REMOTE_TEST_ORIGIN}/releases/desktop-manifest.json`,
        serverVersion: "1.0.0",
        serverUpdateAvailable: false,
        message: null,
      };
      updaterState.set(next);
      return next;
    },
    updaterDownloadAndVerify: async () => {
      if (updaterFailDownload()) {
        throw new Error("Ed25519 signature or SHA-256 mismatch");
      }
      const next: DesktopUpdaterStatus = {
        ...updaterState(),
        phase: "ready_to_restart",
        downloadedPath: "/tmp/updates/1.1.0/update.tar.gz",
        verifiedSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        error: null,
      };
      updaterState.set(next);
      return next;
    },
    updaterTriggerRestart: async () => ({
      scheduled: true,
      dryRun: false,
      targetVersion: "1.1.0",
      artifactPath: "/tmp/updates/1.1.0/update.tar.gz",
      verifiedSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      handoffMarkerPath: "/tmp/pending-update.json",
    }),
    backupCreate: async (req) => {
      backupLog.set(`created:${req.outputPath}`);
      return {
        backupId: "bk-test-001",
        archivePath: req.outputPath,
        archiveSizeBytes: 204800,
        archiveSha256: "1234567890abcdef1234567890abcdef",
        createdAt: "2027-01-01T10:30:00Z",
        pgDumpIncluded: true,
        blobCount: 12,
        blobTotalBytes: 180000,
      };
    },
    backupVerify: async (req) => {
      backupLog.set(`verified:${req.archivePath}`);
      return {
        valid: true,
        backupId: "bk-test-001",
        createdAt: "2027-01-01T10:30:00Z",
        engine: "pg17",
        pgDumpIncluded: true,
        blobCount: 12,
        blobTotalBytes: 180000,
        verifiedFiles: 13,
        archiveSha256: "1234567890abcdef1234567890abcdef",
      };
    },
    backupRestore: async (req) => {
      backupLog.set(`restored:${req.archivePath}`);
      return {
        backupId: "bk-test-001",
        targetDataDir: req.targetDataDir || "/Users/test/.fdbase/data",
        restoredBlobs: 12,
        restoredBytes: 180000,
        pgDumpRestoredPath: "/Users/test/.fdbase/data/db/pg17.dump",
        pgRestoreExecuted: true,
      };
    },
    backupSyncRemote: async (req) => {
      backupLog.set(`synced:${req.serverUrl}`);
      return {
        synced: true,
        serverUrl: req.serverUrl || REMOTE_TEST_ORIGIN,
        backupId: "bk-test-001",
        archiveSha256: "1234567890abcdef1234567890abcdef",
        bytesUploaded: 204800,
        remoteStatus: 200,
        remoteRef: "remote-bk-888",
      };
    },
  });

  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row items-center gap-2">
        <ToneButton
          size="sm"
          variant="secondary"
          label="Onboarding"
          testID="harness-tab-onboarding"
          onPress={() => activePanel.set("onboarding")}
        />
        <ToneButton
          size="sm"
          variant="secondary"
          label="Updater"
          testID="harness-tab-updater"
          onPress={() => activePanel.set("updater")}
        />
        <ToneButton
          size="sm"
          variant="secondary"
          label="Backup"
          testID="harness-tab-backup"
          onPress={() => activePanel.set("backup")}
        />
        <ToneButton
          size="sm"
          variant="ghost"
          label="ToggleFailDl"
          testID="harness-toggle-fail-dl"
          onPress={() => updaterFailDownload.update((v) => !v)}
        />
        <ToneButton
          size="sm"
          variant="ghost"
          label="ToggleUnconfigured"
          testID="harness-toggle-unconfigured"
          onPress={() => updaterUnconfigured.update((v) => !v)}
        />
        <ToneButton
          size="sm"
          variant="ghost"
          label="ToggleNotPublished"
          testID="harness-toggle-not-published"
          onPress={() => updaterNotPublished.update((v) => !v)}
        />
        <ToneButton
          size="sm"
          variant="ghost"
          label="EmitDownloading"
          testID="harness-emit-downloading"
          onPress={() =>
            dispatchEdgeEvent({
              seq: 101,
              event_type: "updater_state",
              ts_ms: Date.now(),
              payload: { phase: "downloading", latestVersion: "1.1.0", updateAvailable: true },
            })
          }
        />
      </View>

      <Text testID="harness-status-line" class="text-xs text-ink-tertiary">
        {`done:${completedCount()}|imported:${importedLog().join(",")}|backup:${backupLog()}`}
      </Text>

      <If when={activePanel() === "onboarding"}>
        <View class="flex-1">
          <ServerOnboardingView
            initialMode="quickstart"
            onQuickStartComplete={() => completedCount.update((n) => n + 1)}
          />
        </View>
      </If>

      <If when={activePanel() === "updater"}>
        <Scroll class="flex-1">
          <UpdaterSection />
        </Scroll>
      </If>

      <If when={activePanel() === "backup"}>
        <Scroll class="flex-1">
          <BackupAndSyncSection />
        </Scroll>
      </If>
    </View>
  );
}

mount(() => <Harness />);
