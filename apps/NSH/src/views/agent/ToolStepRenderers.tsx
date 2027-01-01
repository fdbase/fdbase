/**
 * ToolStepRenderers — Specialized Tone UI tool step cards (`ZC-04` & `ZC-26`).
 *
 * - `ToolStatusIndicator`: 30Hz monochrome `refresh-cw` while running (paused on `!windowActive()`),
 *   live completion `150ms` micro-scale (`isLive` gated) to `check` / `alert-circle`.
 * - `ReadToolStepCard`: single-line row with `<FileTypeIcon>` + `onInspectFile`.
 * - `EditToolStepCard`: `<FileTypeIcon>` + `+A -D` `tabular-nums` + inline unified Diff
 *   via `<Collapsible reveal>` + jump button to `DiffInspector`.
 * - `SearchToolStepCard`: semantic search phrase + match count + collapsible preview.
 * - `ExecuteToolStepCard`: `max-h-[110px]` (~5 lines) sticky-bottom scroll area that freezes
 *   when user scrolls up `>8px`.
 * - `McpToolStepCard`: Result-First presentation, strips `mcp__server__` prefix, input args
 *   tucked in nested `<Collapsible reveal>`.
 * - `SubagentSummaryRow`: strictly single-line summary with 3-state `subagent_type` badge,
 *   NEVER inline expands child tools, opens read-only `SubagentInspectorPane`.
 * - ZERO `bg-tint-field border` stacking, ZERO `text-[11px]`, ZERO emoji, bilingual zh/en.
 */
import {
  cleanup,
  createMotion,
  effect,
  type JSX,
  reduceMotion,
  Scroll,
  type ScrollEvent,
  signal,
  Text,
  View,
} from "nsh";
import { Button, Collapsible } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs, windowActive } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneBadge, ToneCopyButton, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  createRestrainedSpinMotion,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  classifyToolStepCategory,
  formatApprovalPresentation,
  formatToolDuration,
  parseMcpToolIdentity,
  resolveSubagentType,
  type UnifiedToolStatus,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export const EXECUTE_SCROLL_FREEZE_THRESHOLD_PX = 8;

export interface ToolStepActionHandlers {
  onInspectFile?: (path: string, line?: number) => void;
  onOpenDiffInspector?: (path: string) => void;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
}

/* ── 1. ToolStatusIndicator (30Hz spin + live-only 150ms completion) ──── */

export function ToolStatusIndicator(props: {
  status: UnifiedToolStatus;
  isLive?: boolean;
  size?: number;
}): JSX.Element {
  const spin = createRestrainedSpinMotion({ duration: 900 });
  const completeMotion = createMotion();
  let prevStatus: UnifiedToolStatus = props.status;

  effect(() => {
    const s = props.status;
    if (s === "running" && windowActive() && !reduceMotion()) {
      spin.start();
    } else {
      spin.stop();
    }

    if (
      props.isLive &&
      prevStatus === "running" &&
      (s === "completed" || s === "failed") &&
      !reduceMotion()
    ) {
      void completeMotion.play({
        keyframes: { scale: [0.76, 1], opacity: [0.6, 1] },
        duration: 150,
        easing: [0.22, 1, 0.36, 1],
      });
    }
    prevStatus = s;
  });

  cleanup(() => {
    spin.stop();
  });

  const sz = () => props.size ?? 13;

  return (
    <View class="items-center justify-center shrink-0">
      <If when={props.status === "running"}>
        <View style={spin.style} class="items-center justify-center">
          <ToneIcon name="refresh-cw" size={sz()} class="tint-ink-secondary shrink-0" />
        </View>
      </If>
      <If when={props.status === "completed"}>
        <View style={props.isLive && !reduceMotion() ? completeMotion.style : undefined}>
          <ToneIcon name="check" size={sz()} class="tint-added shrink-0" />
        </View>
      </If>
      <If when={props.status === "failed"}>
        <View style={props.isLive && !reduceMotion() ? completeMotion.style : undefined}>
          <ToneIcon name="alert-circle" size={sz()} class="tint-destructive shrink-0" />
        </View>
      </If>
      <If when={props.status === "pending_approval"}>
        <ToneIcon name="clock" size={sz()} class="tint-attention shrink-0" />
      </If>
    </View>
  );
}

/* ── Helpers for extracting semantic fields from UnifiedToolStep ──────── */

function parseArgsJson(raw?: string): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function resolveStepFilePath(step: UnifiedToolStep): string | null {
  if (step.filePath && step.filePath.trim()) return step.filePath.trim();
  const obj = parseArgsJson(step.args);
  if (obj) {
    for (const key of ["file_path", "filePath", "path", "target_file", "Path"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  const summary = (step.summary ?? "").trim();
  const pathMatch = /((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)/.exec(summary);
  return pathMatch ? pathMatch[1] : null;
}

function resolveStepLineNumber(step: UnifiedToolStep): number | undefined {
  const obj = parseArgsJson(step.args);
  if (obj) {
    for (const key of ["start_line", "startLine", "line", "StartLine"]) {
      const v = obj[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
    }
  }
  return undefined;
}

function resolveSearchQuery(step: UnifiedToolStep): { query: string; scope: string | null } {
  const obj = parseArgsJson(step.args);
  const query =
    (obj &&
      typeof (obj.query ?? obj.pattern ?? obj.q ?? obj.regex) === "string" &&
      String(obj.query ?? obj.pattern ?? obj.q ?? obj.regex).trim()) ||
    step.summary?.trim() ||
    step.name;
  const scope =
    obj && typeof (obj.path ?? obj.dir ?? obj.directory ?? obj.scope) === "string"
      ? String(obj.path ?? obj.dir ?? obj.directory ?? obj.scope).trim() || null
      : null;
  return { query, scope };
}

function resolveDiffCounts(step: UnifiedToolStep): { added: number; deleted: number; patch: string } {
  const patch = step.diffPatch ?? (step.output && /^(diff --git|@@ |\+[^+]|-[^-])/m.test(step.output) ? step.output : "");
  let added = typeof step.addedLines === "number" ? step.addedLines : 0;
  let deleted = typeof step.deletedLines === "number" ? step.deletedLines : 0;
  if (added === 0 && deleted === 0 && patch) {
    for (const line of patch.split(/\r?\n/)) {
      if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
    }
  }
  return { added, deleted, patch };
}

function resolveCommandText(step: UnifiedToolStep): string {
  if (step.command && step.command.trim()) return step.command.trim();
  const obj = parseArgsJson(step.args);
  if (obj) {
    for (const key of ["command", "cmd", "CommandLine", "script"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return step.summary?.trim() || step.name;
}

function basenameOf(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : filePath;
}

function isReadTool(step: UnifiedToolStep): boolean {
  return /\b(read|read_file|view|cat|open)\b/i.test(step.name) && !/\b(search|grep|glob|find)\b/i.test(step.name);
}

function isSearchTool(step: UnifiedToolStep): boolean {
  return /\b(search|grep|glob|find|list|ls|recall|query)\b/i.test(step.name);
}

/* ── 2. ReadToolStepCard (strictly single-line + FileTypeIcon + inspect) ─ */

export function ReadToolStepCard(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  onInspectFile?: (path: string, line?: number) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const filePath = () => resolveStepFilePath(props.step);
  const lineNum = () => resolveStepLineNumber(props.step);
  const duration = () => formatToolDuration(props.step.durationMs);
  const label = () => {
    const p = filePath();
    if (!p) return props.step.summary?.trim() || props.step.name;
    const base = basenameOf(p);
    return props.step.lineRange
      ? `${base}:${props.step.lineRange}`
      : lineNum()
        ? `${base}:${lineNum()}`
        : base;
  };
  const clickable = () => Boolean(filePath() && props.onInspectFile);

  return (
    <Button
      testID={props.testIDPrefix ? `${props.testIDPrefix}-read-${props.step.id}` : undefined}
      disabled={!clickable()}
      accessibilityLabel={label()}
      style={resolveMotionStyle(AGENT_MOTION.hover)}
      onPress={() => {
        const p = filePath();
        if (p && props.onInspectFile) props.onInspectFile(p, lineNum());
      }}
      class="w-full h-7 px-2.5 rounded-md bg-surface hover:bg-tint-field flex-row items-center justify-between gap-2 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={12} />
        <If
          when={Boolean(filePath())}
          else={<ToneIcon name="file-text" size={13} class="tint-ink-secondary shrink-0" />}
        >
          <FileTypeIcon name={filePath() ?? ""} size={14} />
        </If>
        <Text class="text-xs font-medium text-foreground truncate flex-1 min-w-0">
          {label()}
        </Text>
        <If when={Boolean(filePath() && filePath() !== label())}>
          <Text class="text-xs text-ink-tertiary truncate shrink">{filePath() ?? ""}</Text>
        </If>
      </View>

      <View class="flex-row items-center gap-1.5 shrink-0">
        <If when={Boolean(duration())}>
          <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
        </If>
        <If when={clickable()}>
          <Text class="text-xs text-cobalt">{isEn() ? "Open" : "查看"}</Text>
        </If>
      </View>
    </Button>
  );
}

/* ── 3. EditToolStepCard (+A -D tabular-nums + inline unified Diff + jump) ─ */

export function EditToolStepCard(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  defaultExpanded?: boolean;
  onInspectFile?: (path: string, line?: number) => void;
  onOpenDiffInspector?: (path: string) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded) || props.step.status === "failed");
  const isEn = () => resolvedLocale() === "en";
  const filePath = () => resolveStepFilePath(props.step);
  const diffInfo = () => resolveDiffCounts(props.step);
  const duration = () => formatToolDuration(props.step.durationMs);
  const hasBody = () => Boolean(diffInfo().patch || props.step.error || props.step.output);

  const patchLines = () =>
    diffInfo()
      .patch.split(/\r?\n/)
      .slice(0, 80);

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded() && hasBody()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={props.testIDPrefix ? `${props.testIDPrefix}-edit-${props.step.id}` : undefined}
      style={G2}
      class={`w-full rounded-lg px-3 py-2 gap-1.5 ${
        props.step.status === "failed" ? "bg-destructive/8" : "bg-surface"
      }`}
      content={
        <View class="gap-2 pt-1">
          <If when={Boolean(props.step.error)}>
            <View style={G2} class="rounded-md bg-destructive/12 px-2.5 py-2">
              <Text class="text-xs font-mono text-destructive">{props.step.error ?? ""}</Text>
            </View>
          </If>

          <If when={Boolean(diffInfo().patch)}>
            <Scroll class="max-h-[180px] rounded-md bg-code-bg px-2.5 py-2">
              <View class="gap-0.5">
                <Each of={patchLines()} key={(_, idx) => `dl-${idx}`}>
                  {(line) => {
                    const text = line();
                    const isAdd = text.startsWith("+") && !text.startsWith("+++");
                    const isDel = text.startsWith("-") && !text.startsWith("---");
                    const isHunk = text.startsWith("@@");
                    return (
                      <Text
                        style={{
                          fontSize: typographyPrefs().codeFontSize,
                          fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                        }}
                        class={`text-xs font-mono ${
                          isAdd
                            ? "text-added bg-added/10"
                            : isDel
                              ? "text-destructive bg-destructive/10"
                              : isHunk
                                ? "text-cobalt"
                                : "text-ink-secondary"
                        }`}
                      >
                        {text || " "}
                      </Text>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>

          <If when={!diffInfo().patch && Boolean(props.step.output) && !props.step.error}>
            <View style={G2} class="rounded-md bg-code-bg px-2.5 py-2">
              <Text class="text-xs font-mono text-foreground">{props.step.output ?? ""}</Text>
            </View>
          </If>
        </View>
      }
    >
      <View class="w-full flex-row items-center justify-between gap-2">
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-edit-${props.step.id}-toggle` : undefined}
          accessibilityState={{ expanded: expanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={() => {
            if (hasBody()) expanded.update((v) => !v);
          }}
          class="flex-row items-center gap-2 flex-1 min-w-0"
        >
          <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={13} />
          <If
            when={Boolean(filePath())}
            else={<ToneIcon name="pencil" size={13} class="tint-ink-secondary shrink-0" />}
          >
            <FileTypeIcon name={filePath() ?? ""} size={14} />
          </If>
          <Text class="text-xs font-medium text-foreground truncate flex-1 min-w-0">
            {filePath() ? basenameOf(filePath()!) : props.step.summary?.trim() || props.step.name}
          </Text>
          <If when={diffInfo().added > 0 || diffInfo().deleted > 0}>
            <View class="flex-row items-center gap-1 shrink-0">
              <If when={diffInfo().added > 0}>
                <Text class="text-xs font-mono font-medium text-added tabular-nums">
                  +{diffInfo().added}
                </Text>
              </If>
              <If when={diffInfo().deleted > 0}>
                <Text class="text-xs font-mono font-medium text-destructive tabular-nums">
                  -{diffInfo().deleted}
                </Text>
              </If>
            </View>
          </If>
        </Button>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(duration())}>
            <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
          </If>
          <If when={Boolean(filePath() && props.onOpenDiffInspector)}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-edit-${props.step.id}-diff-jump` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => {
                const p = filePath();
                if (p) props.onOpenDiffInspector?.(p);
              }}
              class="px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Text class="text-xs text-cobalt">{isEn() ? "Diff" : "差异"}</Text>
              <ToneIcon name="external-link" size={11} class="tint-cobalt shrink-0" />
            </Button>
          </If>
          <If when={hasBody()}>
            <Button
              accessibilityLabel={isEn() ? "Toggle diff details" : "展开或收起差异详情"}
              onPress={() => expanded.update((v) => !v)}
              class="p-0.5"
            >
              <View style={chevronStyle()}>
                <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
              </View>
            </Button>
          </If>
        </View>
      </View>
    </Collapsible>
  );
}

/* ── 4. SearchToolStepCard (semantic search phrase) ───────────────────── */

export function SearchToolStepCard(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded) || props.step.status === "failed");
  const isEn = () => resolvedLocale() === "en";
  const info = () => resolveSearchQuery(props.step);
  const duration = () => formatToolDuration(props.step.durationMs);
  const hasOutput = () => Boolean(props.step.output || props.step.error);

  const semanticPhrase = () => {
    const { query, scope } = info();
    if (isEn()) {
      return scope ? `Searched "${query}" in ${scope}` : `Searched "${query}"`;
    }
    return scope ? `在 ${scope} 中搜索「${query}」` : `搜索「${query}」`;
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded() && hasOutput()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={props.testIDPrefix ? `${props.testIDPrefix}-search-${props.step.id}` : undefined}
      style={G2}
      class="w-full rounded-lg bg-surface px-3 py-1.5 gap-1.5"
      content={
        <View class="pt-1">
          <If when={Boolean(props.step.error)}>
            <View style={G2} class="rounded-md bg-destructive/12 px-2.5 py-2">
              <Text class="text-xs font-mono text-destructive">{props.step.error ?? ""}</Text>
            </View>
          </If>
          <If when={!props.step.error && Boolean(props.step.output)}>
            <Scroll class="max-h-[140px] rounded-md bg-code-bg px-2.5 py-2">
              <Text
                style={{
                  fontSize: typographyPrefs().codeFontSize,
                  fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                }}
                class="text-xs font-mono text-ink-secondary"
              >
                {props.step.output ?? ""}
              </Text>
            </Scroll>
          </If>
        </View>
      }
    >
      <Button
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => {
          if (hasOutput()) expanded.update((v) => !v);
        }}
        class="w-full flex-row items-center justify-between gap-2"
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={12} />
          <ToneIcon name="search" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-foreground truncate flex-1 min-w-0">
            {semanticPhrase()}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(duration())}>
            <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
          </If>
          <If when={hasOutput()}>
            <View style={chevronStyle()}>
              <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
            </View>
          </If>
        </View>
      </Button>
    </Collapsible>
  );
}

/* ── 5. ExecuteToolStepCard (max-h-[110px] sticky bottom, freeze >8px) ── */

export function ExecuteToolStepCard(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(
    props.defaultExpanded !== undefined
      ? Boolean(props.defaultExpanded)
      : props.step.status === "running" || props.step.status === "failed",
  );
  const scrollFrozen = signal(false);
  const isEn = () => resolvedLocale() === "en";
  const command = () => resolveCommandText(props.step);
  const duration = () => formatToolDuration(props.step.durationMs);
  const outputText = () => props.step.error || props.step.output || "";
  const hasOutput = () => outputText().trim().length > 0;

  const handleScroll = (e: ScrollEvent) => {
    const distanceFromBottom = Math.max(
      0,
      e.contentSize.height - e.size.height - e.offset.y,
    );
    scrollFrozen.set(distanceFromBottom > EXECUTE_SCROLL_FREEZE_THRESHOLD_PX);
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded() && hasOutput()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={props.testIDPrefix ? `${props.testIDPrefix}-exec-${props.step.id}` : undefined}
      style={G2}
      class={`w-full rounded-lg px-3 py-2 gap-1.5 ${
        props.step.status === "failed" ? "bg-destructive/8" : "bg-surface"
      }`}
      content={
        <View class="gap-1.5 pt-1">
          <View style={G2} class="rounded-md bg-code-bg px-2.5 py-2 gap-1">
            <Scroll
              testID={props.testIDPrefix ? `${props.testIDPrefix}-exec-${props.step.id}-scroll` : undefined}
              scrollEventThrottle={32}
              onScroll={handleScroll}
              class="max-h-[110px]"
            >
              <Text
                style={{
                  fontSize: typographyPrefs().codeFontSize,
                  fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                }}
                class={`text-xs font-mono leading-relaxed ${
                  props.step.error ? "text-destructive" : "text-foreground"
                }`}
              >
                {outputText()}
              </Text>
            </Scroll>
            <If when={scrollFrozen() && props.step.status === "running"}>
              <View class="flex-row items-center justify-between pt-1 border-t border-border">
                <Text class="text-xs text-ink-tertiary">
                  {isEn() ? "Auto-scroll paused" : "已暂停自动滚底"}
                </Text>
                <Button
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={() => scrollFrozen.set(false)}
                  class="px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong"
                >
                  <Text class="text-xs text-foreground">
                    {isEn() ? "Follow" : "恢复跟随"}
                  </Text>
                </Button>
              </View>
            </If>
          </View>
        </View>
      }
    >
      <View class="w-full flex-row items-center justify-between gap-2">
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-exec-${props.step.id}-toggle` : undefined}
          accessibilityState={{ expanded: expanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={() => {
            if (hasOutput()) expanded.update((v) => !v);
          }}
          class="flex-row items-center gap-2 flex-1 min-w-0"
        >
          <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={13} />
          <ToneIcon name="terminal" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs font-mono font-medium text-foreground truncate flex-1 min-w-0">
            {command()}
          </Text>
        </Button>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={typeof props.step.exitCode === "number"}>
            <ToneBadge
              label={`exit ${props.step.exitCode}`}
              tone={props.step.exitCode === 0 ? "neutral" : "danger"}
            />
          </If>
          <If when={Boolean(duration())}>
            <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
          </If>
          <If when={hasOutput()}>
            <ToneCopyButton
              text={() => outputText()}
              size="icon"
              tooltip={isEn() ? "Copy output" : "复制输出"}
            />
            <Button
              accessibilityLabel={isEn() ? "Toggle command output" : "展开或收起命令输出"}
              onPress={() => expanded.update((v) => !v)}
              class="p-0.5"
            >
              <View style={chevronStyle()}>
                <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
              </View>
            </Button>
          </If>
        </View>
      </View>
    </Collapsible>
  );
}

/* ── 6. McpToolStepCard (Result-First, collapsible args, strips mcp__) ── */

export function McpToolStepCard(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded) || props.step.status === "failed");
  const argsExpanded = signal(false);
  const isEn = () => resolvedLocale() === "en";
  const identity = () => parseMcpToolIdentity(props.step.name);
  const serverName = () => props.step.mcpServer ?? identity().server ?? "MCP";
  const toolLabel = () => props.step.mcpTool ?? identity().tool;
  const duration = () => formatToolDuration(props.step.durationMs);
  const hasDetail = () => Boolean(props.step.output || props.step.error || props.step.args);

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded() && hasDetail()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={props.testIDPrefix ? `${props.testIDPrefix}-mcp-${props.step.id}` : undefined}
      style={G2}
      class={`w-full rounded-lg px-3 py-2 gap-1.5 ${
        props.step.status === "failed" ? "bg-destructive/8" : "bg-surface"
      }`}
      content={
        <View class="gap-2 pt-1">
          {/* Result-First: Error or Output rendered before input arguments */}
          <If when={Boolean(props.step.error)}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-destructive">{t("agent.tools.error")}</Text>
              <View style={G2} class="rounded-md bg-destructive/12 px-2.5 py-2">
                <Text class="text-xs font-mono text-destructive">{props.step.error ?? ""}</Text>
              </View>
            </View>
          </If>

          <If when={!props.step.error && Boolean(props.step.output)}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-ink-tertiary">{t("agent.tools.output")}</Text>
              <Scroll class="max-h-[160px] rounded-md bg-code-bg px-2.5 py-2">
                <Text
                  style={{
                    fontSize: typographyPrefs().codeFontSize,
                    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                  }}
                  class="text-xs font-mono text-foreground"
                >
                  {props.step.output ?? ""}
                </Text>
              </Scroll>
            </View>
          </If>

          <If when={Boolean(props.step.args)}>
            <Collapsible
              open={argsExpanded()}
              reveal
              revealSpring={COLLAPSIBLE_REVEAL_SPRING}
              class="gap-1"
              content={
                <View style={G2} class="rounded-md bg-code-bg px-2.5 py-2">
                  <Text
                    style={{
                      fontSize: typographyPrefs().codeFontSize,
                      fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                    }}
                    class="text-xs font-mono text-ink-secondary"
                  >
                    {props.step.args ?? ""}
                  </Text>
                </View>
              }
            >
              <Button
                style={resolveMotionStyle(AGENT_MOTION.hover)}
                onPress={() => argsExpanded.update((v) => !v)}
                class="self-start px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
              >
                <Text class="text-xs text-ink-secondary">
                  {argsExpanded()
                    ? isEn()
                      ? "Hide input arguments"
                      : "收起输入参数"
                    : isEn()
                      ? "Show input arguments"
                      : "查看输入参数"}
                </Text>
                <ToneIcon
                  name={argsExpanded() ? "chevron-down" : "chevron-right"}
                  size={12}
                  class="tint-ink-tertiary shrink-0"
                />
              </Button>
            </Collapsible>
          </If>
        </View>
      }
    >
      <Button
        testID={props.testIDPrefix ? `${props.testIDPrefix}-mcp-${props.step.id}-toggle` : undefined}
        accessibilityState={{ expanded: expanded() }}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => {
          if (hasDetail()) expanded.update((v) => !v);
        }}
        class="w-full flex-row items-center justify-between gap-2"
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={13} />
          <ToneBadge label={serverName()} tone="neutral" />
          <Text class="text-xs font-medium text-foreground truncate flex-1 min-w-0">
            {toolLabel()}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(duration())}>
            <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
          </If>
          <If when={hasDetail()}>
            <View style={chevronStyle()}>
              <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
            </View>
          </If>
        </View>
      </Button>
    </Collapsible>
  );
}

/* ── 7. SubagentSummaryRow (single-line ONLY, never inline expands) ───── */

export function SubagentSummaryRow(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const resolved = () => resolveSubagentType(props.step.subagentType, resolvedLocale());
  const childCount = () => (props.step.childSteps ?? []).length;
  const duration = () => formatToolDuration(props.step.durationMs);
  const headline = () =>
    props.step.summary?.trim() ||
    props.step.subagentPrompt?.trim() ||
    props.step.name;

  const badgeTone = (): "accent" | "neutral" =>
    resolved().state === "known" ? "accent" : "neutral";

  const stepsMeta = () => {
    const n = childCount();
    if (n <= 0) return "";
    return isEn()
      ? `${n} ${n === 1 ? "step" : "steps"}`
      : `${n} 步`;
  };

  return (
    <Button
      testID={props.testIDPrefix ? `${props.testIDPrefix}-subagent-${props.step.id}` : undefined}
      accessibilityLabel={headline()}
      style={resolveMotionStyle(AGENT_MOTION.hover)}
      onPress={() => props.onInspectSubagent?.(props.step)}
      class="w-full h-8 px-3 rounded-lg bg-surface hover:bg-tint-field flex-row items-center justify-between gap-2 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={13} />
        <ToneBadge label={resolved().label} tone={badgeTone()} />
        <Text class="text-xs font-medium text-foreground truncate flex-1 min-w-0">
          {headline()}
        </Text>
      </View>

      <View class="flex-row items-center gap-2 shrink-0">
        <If when={Boolean(stepsMeta())}>
          <Text class="text-xs text-ink-tertiary tabular-nums">{stepsMeta()}</Text>
        </If>
        <If when={Boolean(duration())}>
          <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
        </If>
        <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
      </View>
    </Button>
  );
}

/* ── 8. GenericFallbackToolCard & Dispatcher ──────────────────────────── */

function GenericToolStepCard(props: {
  step: UnifiedToolStep;
  isLive?: boolean;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded) || props.step.status === "failed");
  const duration = () => formatToolDuration(props.step.durationMs);
  const canExpand = () => Boolean(props.step.args || props.step.output || props.step.error);
  const headline = () => {
    const raw = props.step.summary?.trim() || props.step.name;
    if (/^Execute\s+tool:/i.test(raw) || /\bin\s+space\s+[0-9a-f-]{36}/i.test(raw)) {
      return formatApprovalPresentation({
        title: raw,
        toolName: props.step.name,
        locale: resolvedLocale(),
      }).title;
    }
    return raw;
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded() && canExpand()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}` : undefined}
      style={G2}
      class={`w-full rounded-lg px-3 py-2 gap-1.5 ${
        props.step.status === "failed" ? "bg-destructive/8" : "bg-surface"
      }`}
      content={
        <View
          testID={
            props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}-details` : undefined
          }
          class="gap-2 pt-1"
        >
          <If when={Boolean(props.step.error)}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-destructive">{t("agent.tools.error")}</Text>
              <View
                testID={
                  props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}-error` : undefined
                }
                style={G2}
                class="rounded-md bg-destructive/12 px-2.5 py-2"
              >
                <Text class="text-xs font-mono text-destructive">{props.step.error ?? ""}</Text>
              </View>
            </View>
          </If>

          <If when={Boolean(props.step.output) && !props.step.error}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-ink-tertiary">{t("agent.tools.output")}</Text>
              <Scroll class="max-h-[160px] rounded-md bg-code-bg px-2.5 py-2">
                <Text
                  style={{
                    fontSize: typographyPrefs().codeFontSize,
                    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                  }}
                  class="text-xs font-mono text-foreground"
                >
                  {props.step.output ?? ""}
                </Text>
              </Scroll>
            </View>
          </If>

          <If when={Boolean(props.step.args)}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-ink-tertiary">{t("agent.tools.args")}</Text>
              <View style={G2} class="rounded-md bg-code-bg px-2.5 py-2">
                <Text
                  style={{
                    fontSize: typographyPrefs().codeFontSize,
                    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                  }}
                  class="text-xs font-mono text-ink-secondary"
                >
                  {props.step.args ?? ""}
                </Text>
              </View>
            </View>
          </If>
        </View>
      }
    >
      <Button
        testID={
          props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}-toggle` : undefined
        }
        accessibilityState={{ expanded: expanded() }}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => {
          if (canExpand()) expanded.update((v) => !v);
        }}
        class="w-full flex-row items-center justify-between gap-2"
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToolStatusIndicator status={props.step.status} isLive={props.isLive} size={13} />
          <Text class="text-xs font-medium text-foreground truncate flex-1 min-w-0">
            {headline()}
          </Text>
          <If when={Boolean(props.step.name && props.step.name !== headline())}>
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">{props.step.name}</Text>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(duration())}>
            <Text class="text-xs text-ink-tertiary tabular-nums">{duration()}</Text>
          </If>
          <If when={canExpand()}>
            <View style={chevronStyle()}>
              <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
            </View>
          </If>
        </View>
      </Button>
    </Collapsible>
  );
}

export interface ToolStepRendererProps extends ToolStepActionHandlers {
  step: UnifiedToolStep;
  isLive?: boolean;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}

/** Dispatches a single `UnifiedToolStep` to its specialized ZC-04 / ZC-26 renderer. */
export function ToolStepRenderer(props: ToolStepRendererProps): JSX.Element {
  const category = () => classifyToolStepCategory(props.step);

  return (
    <View class="w-full">
      <If when={category() === "subagent"}>
        <SubagentSummaryRow
          step={props.step}
          isLive={props.isLive}
          onInspectSubagent={props.onInspectSubagent}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() === "mcp"}>
        <McpToolStepCard
          step={props.step}
          isLive={props.isLive}
          defaultExpanded={props.defaultExpanded}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() === "change"}>
        <EditToolStepCard
          step={props.step}
          isLive={props.isLive}
          defaultExpanded={props.defaultExpanded}
          onInspectFile={props.onInspectFile}
          onOpenDiffInspector={props.onOpenDiffInspector}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() === "run"}>
        <ExecuteToolStepCard
          step={props.step}
          isLive={props.isLive}
          defaultExpanded={props.defaultExpanded}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() === "explore" && isReadTool(props.step)}>
        <ReadToolStepCard
          step={props.step}
          isLive={props.isLive}
          onInspectFile={props.onInspectFile}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() === "explore" && !isReadTool(props.step) && isSearchTool(props.step)}>
        <SearchToolStepCard
          step={props.step}
          isLive={props.isLive}
          defaultExpanded={props.defaultExpanded}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If
        when={
          category() === "other" ||
          (category() === "explore" && !isReadTool(props.step) && !isSearchTool(props.step))
        }
      >
        <GenericToolStepCard
          step={props.step}
          isLive={props.isLive}
          defaultExpanded={props.defaultExpanded}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
    </View>
  );
}
