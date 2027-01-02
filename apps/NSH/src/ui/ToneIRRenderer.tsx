import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { DeclarativeUiAction, ExtensionSlotActionEvent, ExtensionUiSlotId } from "./extensionSlotSchema";
import { G2, MOTION } from "./motion";
import { ToneBadge } from "./ToneBadge";
import { ToneButton } from "./ToneButton";
import { ToneInput } from "./ToneInput";
import { type NshToneIRAction, type NshToneIRBlock, type NshToneIRDocument, validateNshToneIRDocument } from "./toneIrValidator";

export { type NshToneIRAction, type NshToneIRBlock, type NshToneIRDocument, type NshToneIRValidationResult, validateNshToneIRDocument } from "./toneIrValidator";

export interface ToneIRRendererProps {
  pluginId: string;
  slot: ExtensionUiSlotId;
  document: NshToneIRDocument;
  onAction?: (event: ExtensionSlotActionEvent) => void;
}

function makeEmitAction(id: string, label: string, action: NshToneIRAction | undefined, payload: Record<string, unknown>, forceApproval = false): DeclarativeUiAction {
  return {
    id, label, actionType: "emit", command: action?.emit_event ?? action?.action_uri,
    payload: { ...(action?.params ?? {}), ...payload, ...(action?.emit_event ? { emit_event: action.emit_event } : {}), ...(action?.action_uri ? { action_uri: action.action_uri } : {}), ...(action?.approval_id ? { approval_id: action.approval_id } : {}) },
    requiresApproval: forceApproval || Boolean(action?.requires_approval),
  };
}

function ThinkingStreamNode(props: { block: NshToneIRBlock }): JSX.Element {
  const status = () => String(props.block.props?.status ?? "done");
  const expanded = signal(!(typeof props.block.props?.collapsed_by_default === "boolean" ? props.block.props.collapsed_by_default : status() === "done"));
  return (
    <View testID={`toneir-thinking-${props.block.id ?? "stream"}`} style={G2} class="rounded-[12px] bg-surface border border-border p-3 gap-2">
      <Button style={MOTION.press} onPress={() => expanded.update((v) => !v)} class="flex-row items-center justify-between gap-2">
        <Text class="text-sm font-medium text-foreground flex-1 truncate">{String(props.block.props?.summary ?? props.block.title ?? "推演思路")}</Text>
        <ToneBadge label={status() === "streaming" ? "推演中" : "已推演"} tone="neutral" />
      </Button>
      <If when={expanded() && Boolean(props.block.props?.content_markdown)}><Text class="text-sm text-ink-secondary">{String(props.block.props?.content_markdown ?? "")}</Text></If>
    </View>
  );
}

function QuestionCardNode(props: { pluginId: string; slot: ExtensionUiSlotId; block: NshToneIRBlock; onAction?: (e: ExtensionSlotActionEvent) => void }): JSX.Element {
  const mode = () => String(props.block.props?.input_mode ?? "single_select");
  const options = () => (Array.isArray(props.block.props?.options) ? (props.block.props.options as Array<Record<string, unknown>>) : []);
  const scaleObj = () => (props.block.props?.scale ?? {}) as Record<string, unknown>;
  const scaleMin = () => (typeof scaleObj().min === "number" ? (scaleObj().min as number) : 1);
  const scaleMax = () => (typeof scaleObj().max === "number" ? Math.max(scaleMin() + 1, scaleObj().max as number) : 5);
  const selectedIds = signal<string[]>([]);
  const rankedIds = signal<string[]>(options().map((o, i) => String(o.id ?? `opt_${i}`)));
  const scaleVal = signal<number>(Math.round((scaleMin() + scaleMax()) / 2));
  const freeform = signal("");

  const toggle = (id: string) => mode() === "multi_select" ? selectedIds.update((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])) : selectedIds.set([id]);
  const moveRank = (idx: number, delta: -1 | 1) => rankedIds.update((p) => { const n = idx + delta; if (n < 0 || n >= p.length) return p; const c = p.slice(); [c[idx], c[n]] = [c[n], c[idx]]; return c; });
  const submit = () => {
    const m = mode();
    const payload: Record<string, unknown> = { question_id: props.block.props?.question_id, turn_id: props.block.props?.turn_id, input_mode: m };
    if (m === "single_select") payload.selected_id = selectedIds()[0] ?? null;
    else if (m === "multi_select") payload.selected_ids = selectedIds();
    else if (m === "scale") payload.scale_value = scaleVal();
    else if (m === "rank") payload.ranked_ids = rankedIds();
    if (freeform().trim().length > 0) payload.freeform = freeform().trim();
    props.onAction?.({ pluginId: props.pluginId, slot: props.slot, action: makeEmitAction(props.block.id ?? "question-submit", props.block.action?.submit_label ?? "提交回答", props.block.action, payload) });
  };
  const scaleSteps = () => Array.from({ length: scaleMax() - scaleMin() + 1 }, (_, i) => scaleMin() + i);

  return (
    <View testID={`toneir-question-${props.block.id ?? "card"}`} style={G2} class="rounded-[14px] bg-surface border border-border p-3.5 gap-2.5">
      <If when={Boolean(props.block.title)}><Text class="text-base font-medium text-foreground">{props.block.title}</Text></If>
      <If when={Boolean(props.block.props?.prompt)}><Text class="text-sm text-ink-secondary">{String(props.block.props?.prompt ?? "")}</Text></If>
      <If when={mode() === "single_select" || mode() === "multi_select"}>
        <View class="gap-2">
          <Each of={options()} key={(o, i) => String(o.id ?? i)}>
            {(opt) => {
              const id = () => String(opt().id ?? "");
              return (
                <Button testID={`toneir-option-${id()}`} style={MOTION.press} onPress={() => toggle(id())}
                  class={`rounded-[10px] border p-2.5 gap-1 ${selectedIds().includes(id()) ? "bg-tint-strong border-foreground/30" : "bg-background border-border"}`}>
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-base font-medium text-foreground flex-1">{String(opt().label ?? "")}</Text>
                    <If when={Boolean(opt().recommended)}><ToneBadge label="推荐" tone="accent" /></If>
                  </View>
                  <If when={Boolean(opt().description)}><Text class="text-sm text-ink-secondary">{String(opt().description ?? "")}</Text></If>
                  <If when={Boolean(opt().tradeoff)}><Text class="text-xs text-ink-tertiary">{`权衡：${String(opt().tradeoff ?? "")}`}</Text></If>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={mode() === "scale"}>
        <View class="gap-1.5">
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={scaleSteps()} key={(s) => String(s)}>{(s) => <ToneButton size="sm" variant={scaleVal() === s() ? "primary" : "secondary"} label={String(s())} onPress={() => scaleVal.set(s())} />}</Each>
          </View>
          <View class="flex-row items-center justify-between">
            <Text class="text-xs text-ink-tertiary">{String(scaleObj().min_label ?? "")}</Text>
            <Text class="text-xs text-ink-tertiary">{String(scaleObj().max_label ?? "")}</Text>
          </View>
        </View>
      </If>
      <If when={mode() === "rank"}>
        <View class="gap-1.5">
          <Each of={rankedIds()} key={(id) => id}>
            {(id, idx) => (
              <View class="flex-row items-center justify-between gap-2 rounded-[8px] bg-background border border-border px-2.5 py-1.5">
                <Text class="text-xs font-mono text-ink-tertiary tabular-nums">{`${idx() + 1}.`}</Text>
                <Text class="text-sm text-foreground flex-1 truncate">{String(options().find((o) => String(o.id ?? "") === id())?.label ?? id())}</Text>
                <View class="flex-row items-center gap-1">
                  <ToneButton size="sm" variant="ghost" label="↑" onPress={() => moveRank(idx(), -1)} />
                  <ToneButton size="sm" variant="ghost" label="↓" onPress={() => moveRank(idx(), 1)} />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={Boolean(props.block.props?.allow_freeform) || mode() === "short_text"}>
        <ToneInput testID={`toneir-freeform-${props.block.id ?? "q"}`} value={freeform()} placeholder={mode() === "short_text" ? "请输入回答…" : "补充说明（可选）…"} onChange={(v) => freeform.set(v)} onSubmit={submit} />
      </If>
      <View class="flex-row items-center justify-between gap-2">
        <If when={Boolean(props.block.props?.allow_attachments)} else={<View />}><Text class="text-xs text-ink-tertiary">支持附带上下文附件</Text></If>
        <ToneButton testID={`toneir-submit-${props.block.id ?? "q"}`} size="sm" variant="primary" label={props.block.action?.submit_label ?? "提交回答"} onPress={submit} />
      </View>
    </View>
  );
}

export function ToneIRRenderer(props: ToneIRRendererProps): JSX.Element {
  const validation = () => validateNshToneIRDocument(props.document);
  const topBlocks = (): NshToneIRBlock[] => [...(props.document.root ? [props.document.root] : []), ...(Array.isArray(props.document.blocks) ? props.document.blocks : [])];

  const renderBlock = (block: NshToneIRBlock, keyPrefix: string): JSX.Element => {
    switch (block.type) {
      case "ThinkingStreamBlock": return <ThinkingStreamNode block={block} />;
      case "QuestionCardBlock": return <QuestionCardNode pluginId={props.pluginId} slot={props.slot} block={block} onAction={props.onAction} />;
      case "VisualContextBlock": {
        const kind = String(block.props?.context_kind ?? "quote");
        const content = String(block.props?.content ?? "");
        return (
          <View testID={`toneir-context-${block.id ?? keyPrefix}`} class="rounded-[12px] bg-background border border-border p-3 gap-1.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-medium text-foreground">{block.title ?? "参考上下文"}</Text>
              <ToneBadge label={String(block.props?.language ?? kind)} tone="neutral" />
            </View>
            <If when={kind === "table" && Boolean(block.columns?.length)}>
              <View class="gap-1"><Each of={block.rows ?? []} key={(_r, i) => `${keyPrefix}-r-${i}`}>{(row) => <Text class="text-xs font-mono text-ink-secondary tabular-nums">{row().map((c) => (c == null ? "—" : String(c))).join(" · ")}</Text>}</Each></View>
            </If>
            <If when={kind !== "table" && content.length > 0}><Text class={kind === "code" ? "text-xs font-mono text-foreground" : "text-sm text-ink-secondary"}>{content}</Text></If>
          </View>
        );
      }
      case "BranchNavigatorBlock": {
        const activeIdx = typeof block.props?.active_branch_index === "number" ? block.props.active_branch_index : 0;
        const total = typeof block.props?.total_branches === "number" ? Math.max(1, block.props.total_branches) : 1;
        const branches = Array.isArray(block.props?.branches) ? (block.props.branches as Array<Record<string, unknown>>) : [];
        return (
          <View testID={`toneir-branch-${block.id ?? keyPrefix}`} class="rounded-[12px] bg-surface border border-border p-3 gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-medium text-foreground">{`${block.title ?? "分支导航"} · ${activeIdx + 1}/${total}`}</Text>
              <If when={Boolean(block.props?.is_canonical)}><ToneBadge label="主分支" tone="neutral" /></If>
            </View>
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <Each of={branches} key={(br, i) => String(br.branch_id ?? i)}>
                {(br, idx) => (
                  <ToneButton testID={`toneir-branch-btn-${String(br().branch_id ?? idx())}`} size="sm" variant={idx() === activeIdx ? "primary" : "secondary"} label={String(br().label ?? `分支 ${idx() + 1}`)}
                    onPress={() => props.onAction?.({ pluginId: props.pluginId, slot: props.slot, action: makeEmitAction(`branch-${String(br().branch_id ?? idx())}`, String(br().label ?? "切换分支"), block.action, { branch_id: br().branch_id, turn_id: br().turn_id, branch_index: idx() }) })} />
                )}
              </Each>
            </View>
          </View>
        );
      }
      case "AppPage": case "SplitMasterDetail": case "TabsContainer": case "PropertyDrawer":
        return (<View class="gap-2.5"><If when={Boolean(block.title)}><Text class="text-base font-medium text-foreground">{block.title}</Text></If><Each of={block.children ?? []} key={(c, i) => c.id ?? `${keyPrefix}-c-${i}`}>{(child, i) => renderBlock(child(), `${keyPrefix}-${i()}`)}</Each></View>);
      case "ApprovalActionCard": {
        const approvalId = String(block.action?.approval_id ?? block.props?.approval_id ?? block.id ?? "approval");
        return (
          <View testID={`toneir-approval-${approvalId}`} style={G2} class="rounded-[12px] bg-surface border border-border p-3 gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base font-medium text-foreground">{block.title ?? "人工审批确认"}</Text>
              <If when={Boolean(block.riskLevel)}><ToneBadge label={block.riskLevel} tone="warning" /></If>
            </View>
            <If when={Boolean(block.description)}><Text class="text-sm text-ink-secondary">{block.description}</Text></If>
            <View class="flex-row items-center justify-end gap-2">
              <ToneButton testID={`toneir-approval-approve-${approvalId}`} size="sm" variant="primary" label={block.action?.submit_label ?? "批准"}
                onPress={() => props.onAction?.({ pluginId: props.pluginId, slot: props.slot, action: makeEmitAction(approvalId, block.action?.submit_label ?? "批准", block.action, { approval_id: approvalId, decision: "approve" }, true) })} />
            </View>
          </View>
        );
      }
      case "DiffReviewBlock":
        return (<View class="rounded-[12px] bg-background border border-border p-3 gap-1.5"><If when={Boolean(block.title)}><Text class="text-sm font-medium text-foreground">{block.title}</Text></If><Each of={block.items ?? []} key={(_it, i) => `${keyPrefix}-diff-${i}`}>{(it) => <Text class="text-xs text-ink-secondary">{`${String(it().label ?? "")}: ${String(it().before ?? "—")} -> ${String(it().after ?? "—")}`}</Text>}</Each></View>);
      default:
        return (<View class="rounded-[10px] bg-background border border-border p-2.5 gap-1"><If when={Boolean(block.title)}><Text class="text-sm font-medium text-foreground">{block.title}</Text></If><If when={Boolean(block.description)}><Text class="text-xs text-ink-secondary">{block.description}</Text></If></View>);
    }
  };

  return (
    <If when={validation().valid} else={<View testID="toneir-invalid-banner" class="rounded-[10px] border border-destructive/30 bg-destructive/10 p-2.5"><Text class="text-sm text-foreground">{`ToneIR 视图未通过安全校验：${validation().errorCode ?? "invalid"}`}</Text></View>}>
      <View testID={`toneir-doc-${props.pluginId}`} class="gap-2.5"><Each of={topBlocks()} key={(b, i) => b.id ?? `top-${i}`}>{(block, i) => renderBlock(block(), `top-${i()}`)}</Each></View>
    </If>
  );
}
