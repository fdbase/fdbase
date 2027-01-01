/**
 * DiffAccordionTestHarness — Headless `nsh/test` mount harness for `DiffInspectorPane`
 * verifying empty-state purification, source filtering, vertical accordion expand/collapse,
 * and the lightweight `Commit / Stage` popover flow.
 */
import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { setNativeBridgeForTest } from "../../lib/native";
import { createAgentWorkbenchStore } from "./agentState";
import { DiffInspectorPane } from "./DiffInspectorPane";

const MULTI_FILE_PATCH = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,1 +1,3 @@
-const oldMode = "legacy";
+const nextMode = "zcode";
+export const enabled = true;
+export const mode = nextMode;
diff --git a/src/lib/util.ts b/src/lib/util.ts
index 3333333..4444444 100644
--- a/src/lib/util.ts
+++ b/src/lib/util.ts
@@ -1,1 +1,2 @@
 export const version = 1;
+export const clean = true;
`;

const STAGED_PATCH = `diff --git a/src/lib/util.ts b/src/lib/util.ts
index 3333333..5555555 100644
--- a/src/lib/util.ts
+++ b/src/lib/util.ts
@@ -1,1 +1,2 @@
 export const version = 1;
+export const stagedLine = true;
`;

function DiffAccordionTestHarness() {
  const mode = signal<"no_dir" | "clean" | "dirty">("no_dir");
  const lastLog = signal("ready");

  setNativeBridgeForTest({
    onEvent: () => () => {},
    gitStatus: async () => ({
      isGitRepo: true,
      repoRoot: "/workspace/fdbase",
      branch: "feat/sidepane",
      ahead: 1,
      behind: 0,
      dirty: mode() === "dirty",
      staged: mode() === "dirty" ? ["src/lib/util.ts"] : [],
      unstaged: mode() === "dirty" ? ["src/app.ts"] : [],
      untracked: mode() === "dirty" ? ["docs/notes.md"] : [],
    }),
    gitDiff: async (_root, opts) => {
      if (opts?.staged && opts.path === "src/lib/util.ts") {
        lastLog.set("gitDiff:staged:src/lib/util.ts");
        return {
          repoRoot: "/workspace/fdbase",
          patch: STAGED_PATCH,
          stats: { filesChanged: 1, added: 1, deleted: 0 },
        };
      }
      return {
        repoRoot: "/workspace/fdbase",
        patch: mode() === "dirty" ? MULTI_FILE_PATCH : "",
        stats: mode() === "dirty" ? { filesChanged: 2, added: 4, deleted: 1 } : { filesChanged: 0, added: 0, deleted: 0 },
      };
    },
    gitStage: async (root, paths) => {
      lastLog.set(`stage:${paths ? paths.join(",") : "all"}`);
      return { ok: true, repoRoot: root, affectedPaths: paths ?? [], all: !paths };
    },
    gitUnstage: async (root, paths) => {
      lastLog.set(`unstage:${paths ? paths.join(",") : "all"}`);
      return { ok: true, repoRoot: root, affectedPaths: paths ?? [], all: !paths };
    },
    gitCommit: async (root, message) => {
      lastLog.set(`commit:${message}`);
      return { repoRoot: root, sha: "abc1234def5678", shortSha: "abc1234", message };
    },
  });

  const store = createAgentWorkbenchStore();

  const applyMode = (next: "no_dir" | "clean" | "dirty") => {
    mode.set(next);
    if (next === "no_dir") {
      store.repoRoot.set("");
      store.gitStatus.set(null);
      store.diffPatch.set("");
      store.diffStats.set({ added: 0, deleted: 0 });
      store.turnCheckpoints.set({});
      return;
    }
    if (next === "clean") {
      store.repoRoot.set("/workspace/fdbase");
      store.gitStatus.set({
        isGitRepo: true,
        repoRoot: "/workspace/fdbase",
        branch: "feat/sidepane",
        ahead: 0,
        behind: 0,
        dirty: false,
        staged: [],
        unstaged: [],
        untracked: [],
      });
      store.diffPatch.set("");
      store.diffStats.set({ added: 0, deleted: 0 });
      store.turnCheckpoints.set({});
      return;
    }
    store.repoRoot.set("/workspace/fdbase");
    store.gitStatus.set({
      isGitRepo: true,
      repoRoot: "/workspace/fdbase",
      branch: "feat/sidepane",
      ahead: 1,
      behind: 0,
      dirty: true,
      staged: ["src/lib/util.ts"],
      unstaged: ["src/app.ts"],
      untracked: ["docs/notes.md"],
    });
    store.diffPatch.set(MULTI_FILE_PATCH);
    store.diffStats.set({ added: 4, deleted: 1 });
    store.turnCheckpoints.set({
      "turn-1": {
        checkpointId: "cp-1",
        files: [{ path: "src/app.ts", added: 3, deleted: 1 }],
      },
    });
  };

  return (
    <View testID="diff-accordion-harness" class="flex-1 bg-background flex-col p-3 gap-2">
      <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2 shrink-0">
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="mode-no-dir"
            onPress={() => applyMode("no_dir")}
            class="px-2 py-1 rounded-md bg-tint-field"
          >
            <Text class="text-xs text-foreground">NoDir</Text>
          </Button>
          <Button
            testID="mode-clean"
            onPress={() => applyMode("clean")}
            class="px-2 py-1 rounded-md bg-tint-field"
          >
            <Text class="text-xs text-foreground">Clean</Text>
          </Button>
          <Button
            testID="mode-dirty"
            onPress={() => applyMode("dirty")}
            class="px-2 py-1 rounded-md bg-tint-field"
          >
            <Text class="text-xs text-foreground">Dirty</Text>
          </Button>
        </View>
        <Text testID="harness-log" class="text-xs font-mono text-ink-secondary">
          {`log:${lastLog()}`}
        </Text>
      </View>

      <View class="flex-1 min-h-0">
        <DiffInspectorPane store={store} />
      </View>
    </View>
  );
}

mount(DiffAccordionTestHarness);
