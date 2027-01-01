/**
 * TerminalPane — Native GPUI `<Terminal>` wired directly to real zero-IPC `fdbase-native` PTY.
 * - Auto-spawns immediately for trusted workspaces (or selected worktree cwd).
 * - Supports "Send to Terminal" from code blocks (`pendingTerminalInsert`) writing into PTY
 *   WITHOUT appending `\r` so commands are NEVER auto-executed (ZC-03).
 * - Cleans up PTY sessions cleanly on unmount.
 */
import { cleanup, colorScheme, effect, type JSX, signal, Text, View } from "nsh";
import { Button, Terminal, type TerminalPalette, type TerminalRef } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, subscribeEdgeEvent, typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily, resolveTerminalLineHeight } from "../../lib/typography";
import { ToneEmpty } from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export interface TerminalPaneProps {
  store: AgentWorkbenchStore;
}

const ZCODE_DARK_TERMINAL_PALETTE: TerminalPalette = {
  background: "#0E0E0E",
  foreground: "#F5F5F5",
  ansi: [
    "#363636",
    "#FF5C5C",
    "#46BF72",
    "#FF8A30",
    "#4099FF",
    "#7B5CE5",
    "#42C8C8",
    "#ADADAD",
    "#747474",
    "#FF9999",
    "#87D9A4",
    "#FFB26B",
    "#80BEFF",
    "#A888F2",
    "#8EE5E5",
    "#F8F8F8",
  ],
};

const ZCODE_LIGHT_TERMINAL_PALETTE: TerminalPalette = {
  background: "#F5F5F5",
  foreground: "#171717",
  ansi: [
    "#5C5C5C",
    "#C92A2A",
    "#166B32",
    "#E07B00",
    "#0066DD",
    "#9E77ED",
    "#0AA7A7",
    "#ADADAD",
    "#666666",
    "#C92A2A",
    "#166B32",
    "#E07B00",
    "#0066DD",
    "#9E77ED",
    "#0AA7A7",
    "#0D0D0D",
  ],
};

function isFolderUntrustedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /FOLDER_UNTRUSTED|untrusted/i.test(msg);
}

export function TerminalPane(props: TerminalPaneProps): JSX.Element {
  const sessionId = signal<string | null>(null);
  const running = signal<boolean>(false);
  const needsTrustFolder = signal<boolean>(false);
  const activeCwd = signal<string>("");
  const cols = signal(80);
  const rows = signal(24);
  let termRef: TerminalRef | null = null;
  let lastSpawnedCwd = "";
  let lastInsertedSeq = 0;
  let disposed = false;
  let spawnSeq = 0;

  const stopOutputSub = subscribeEdgeEvent("pty.output", (ev) => {
    const sid = String(ev.payload.sessionId ?? ev.payload.session_id ?? "");
    if (!sid || sid !== sessionId()) return;
    const chunk = String(ev.payload.data ?? ev.payload.chunk ?? "");
    if (chunk && termRef) {
      termRef.write(chunk);
    }
  });

  const stopExitSub = subscribeEdgeEvent("pty.exit", (ev) => {
    const sid = String(ev.payload.sessionId ?? ev.payload.session_id ?? "");
    if (!sid || sid !== sessionId()) return;
    running.set(false);
    termRef?.write(`\r\n[${t("agent.terminal.shellExited")}]\r\n`);
  });

  const spawnSession = async (explicitCwd?: string) => {
    if (disposed) return;
    const seq = ++spawnSeq;
    const prev = sessionId();
    if (prev) {
      await nativeBridge.ptyClose(prev).catch(() => undefined);
      sessionId.set(null);
    }
    if (disposed || seq !== spawnSeq) return;

    let cwd = (explicitCwd ?? props.store.terminalCwd() ?? props.store.repoRoot()).trim();
    if (!cwd || cwd === ".") {
      const trusted = await nativeBridge.trustList().catch(() => []);
      if (disposed || seq !== spawnSeq) return;
      if (trusted.length > 0) {
        cwd = trusted[0].path;
        props.store.repoRoot.set(cwd);
        props.store.terminalCwd.set(cwd);
      } else {
        running.set(false);
        needsTrustFolder.set(true);
        return;
      }
    }

    try {
      const res = await nativeBridge.ptySpawn({
        cwd,
        cols: cols(),
        rows: rows(),
      });
      if (disposed || seq !== spawnSeq) {
        void nativeBridge.ptyClose(res.sessionId).catch(() => undefined);
        return;
      }
      lastSpawnedCwd = cwd;
      activeCwd.set(cwd);
      needsTrustFolder.set(false);
      sessionId.set(res.sessionId);
      running.set(true);
      termRef?.reset();
      termRef?.focus();
    } catch (err) {
      running.set(false);
      if (isFolderUntrustedError(err)) {
        needsTrustFolder.set(true);
        return;
      }
      pushToast({
        title: t("agent.terminal.startFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const pickAndTrustFolder = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (!picked) return;
      await nativeBridge.trustGrant(picked, "standard");
      props.store.repoRoot.set(picked);
      props.store.terminalCwd.set(picked);
      needsTrustFolder.set(false);
      await spawnSession(picked);
    } catch (err) {
      pushToast({
        title: t("agent.terminal.trustFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  // Auto-spawn on mount and respawn cleanly when user switches terminal to a worktree
  effect(() => {
    const desired = (props.store.terminalCwd() || props.store.repoRoot()).trim();
    queueMicrotask(() => {
      if (!sessionId() && !needsTrustFolder()) {
        void spawnSession(desired || undefined);
      } else if (desired && desired !== lastSpawnedCwd) {
        void spawnSession(desired);
      }
    });
  });

  // Note: NSH native `<Terminal>` binds `"escape"` with `for_focus: true, when: Always`
  // exclusively while the terminal has keyboard focus, forwarding `\x1b` via `onData`
  // without leaking to outer drawers/sheets/dialogs, while leaving `Escape` free for
  // CommandPalette, QuickCapture, and Chat Composer whenever the terminal is unfocused.

  // ZC-03: Deliver code-block "Insert to Terminal" payload without trailing `\r`
  effect(() => {
    const pending = props.store.pendingTerminalInsert();
    const sid = sessionId();
    if (!pending || !sid || pending.seq === lastInsertedSeq) return;
    lastInsertedSeq = pending.seq;
    const safeCmd = pending.command.replace(/[\r\n]+$/, "");
    if (safeCmd) {
      void nativeBridge.ptyWrite(sid, safeCmd).catch(() => undefined);
      termRef?.focus();
    }
  });
  cleanup(() => {
    disposed = true;
    spawnSeq += 1;
    stopOutputSub();
    stopExitSub();
    const sid = sessionId();
    if (sid) {
      void nativeBridge.ptyClose(sid).catch(() => undefined);
    }
  });

  return (
    <View class="flex-1 bg-code-bg flex-col min-h-0">
      <If
        when={!needsTrustFolder()}
        else={
          <View testID="terminal-trust-empty" class="flex-1 bg-background">
            <ToneEmpty
              title={t("agent.terminal.pickDirPrompt")}
              actionLabel={t("agent.diff.pickDir")}
              onAction={() => void pickAndTrustFolder()}
            />
          </View>
        }
      >
        <View class="px-3 py-1.5 bg-surface border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <View
              class={`w-2 h-2 rounded-full ${running() ? "bg-added" : "bg-ink-tertiary"}`}
            />
            <Text class="text-xs font-mono text-ink-secondary truncate">
              {activeCwd() || props.store.repoRoot().trim() || t("agent.terminal.localShell")}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <Button
              testID="pty-clear-btn"
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => {
                termRef?.reset();
                termRef?.focus();
              }}
              class="px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.97]"
            >
              <Text class="text-xs text-foreground">{t("agent.terminal.clear")}</Text>
            </Button>
            <Button
              testID="pty-spawn-btn"
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => void spawnSession(activeCwd() || undefined)}
              class="px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.97]"
            >
              <Text class="text-xs text-foreground">{t("agent.terminal.restart")}</Text>
            </Button>
          </View>
        </View>

        <Terminal
          ref={(node) => {
            termRef = node;
          }}
          palette={
            colorScheme() === "dark" ? ZCODE_DARK_TERMINAL_PALETTE : ZCODE_LIGHT_TERMINAL_PALETTE
          }
          scrollback={5000}
          fontFamily={resolveMonoFontFamily(typographyPrefs().monoFamily)}
          fontSize={typographyPrefs().terminalFontSize}
          lineHeight={resolveTerminalLineHeight(typographyPrefs())}
          cursorBlink={true}
          sendComposing={false}
          accessibilityLabel={t("agent.inspector.terminal")}
          class="flex-1 p-2"
          onData={({ data }) => {
            const sid = sessionId();
            if (sid && running()) {
              void nativeBridge.ptyWrite(sid, data).catch(() => undefined);
            }
          }}
          onResize={({ cols: nextCols, rows: nextRows }) => {
            cols.set(nextCols);
            rows.set(nextRows);
            const sid = sessionId();
            if (sid) {
              void nativeBridge.ptyResize(sid, nextCols, nextRows).catch(() => undefined);
            }
          }}
        />
      </If>
    </View>
  );
}
