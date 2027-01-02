import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkflowDefinitionSummary,
  WorkflowStepSpec,
} from '../../api/workflows';
import { UPDATER_LIFECYCLE_EVENT_TYPES } from '../../api/types';
import { installMiniDom, type MiniNode } from '../../test/miniDom';
import {
  EVENT_TYPE_DESCRIPTIONS,
  EVENT_TYPE_LABELS,
  EVENT_TYPE_OPTIONS,
  UPDATER_WORKFLOW_EVENT_OPTIONS,
} from './workflowConstants';
import {
  buildDagLayers,
  buildWebhookCurl,
  buildWebhookUrl,
  createEmptyBuilderDraft,
  formatDuration,
  parseJsonStrict,
  summarizeWhen,
} from './workflowHelpers';
import { WORKFLOW_STARTER_TEMPLATES } from './workflowTemplates';
import { validateBuilderDraft } from './workflowValidation';
import { WorkflowTriggerConfigEditor } from './WorkflowTriggerConfigEditor';
import { WorkflowTriggerSummaryStrip } from './WorkflowTriggerSummaryStrip';

describe('Workflows domain helpers & validation', () => {
  it('computes topological DAG layers for diamond parallel branches', () => {
    const steps: WorkflowStepSpec[] = [
      {
        step_key: 'calc',
        name: '计算',
        kind: 'compute',
        depends_on: [],
        requires_approval: false,
        config_json: { operation: 'multiply', lhs: 2, rhs: 3 },
      },
      {
        step_key: 'check',
        name: '判断',
        kind: 'condition',
        depends_on: ['calc'],
        requires_approval: false,
        config_json: { field: 'steps.calc.result', gt: 5 },
      },
      {
        step_key: 'branch_a',
        name: '高额通知',
        kind: 'notify',
        depends_on: ['check'],
        requires_approval: false,
        when: { step: 'check', branch: 'true' },
        config_json: { channel: 'in_app', message: 'high' },
      },
      {
        step_key: 'branch_b',
        name: '常规归档',
        kind: 'compute',
        depends_on: ['check'],
        requires_approval: false,
        when: { step: 'check', branch: 'false' },
        config_json: { operation: 'template', template: 'ok' },
      },
      {
        step_key: 'join',
        name: '汇总',
        kind: 'notify',
        depends_on: ['branch_a', 'branch_b'],
        requires_approval: false,
        continue_on_error: true,
        config_json: { channel: 'in_app', message: 'done' },
      },
    ];

    const layers = buildDagLayers(steps);
    expect(layers).toHaveLength(4);
    expect(layers[0].steps.map((s) => s.step.step_key)).toEqual(['calc']);
    expect(layers[1].steps.map((s) => s.step.step_key)).toEqual(['check']);
    expect(layers[2].steps.map((s) => s.step.step_key)).toEqual([
      'branch_a',
      'branch_b',
    ]);
    expect(layers[3].steps.map((s) => s.step.step_key)).toEqual(['join']);
  });

  it('rejects malformed JSON strictly instead of swallowing into {}', () => {
    expect(parseJsonStrict('{"operation": "template"}')).toEqual({
      ok: true,
      value: { operation: 'template' },
    });
    const invalid = parseJsonStrict('{broken_json');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toContain('JSON 语法错误');
    }
  });

  it('validates starter templates and default steps with real compute operations', () => {
    const emptyDraft = createEmptyBuilderDraft();
    emptyDraft.name = '默认测试流';
    const validatedDefault = validateBuilderDraft(emptyDraft);
    expect(validatedDefault.ok).toBe(true);
    if (validatedDefault.ok) {
      expect(validatedDefault.steps[0].config_json).toMatchObject({
        operation: 'template',
      });
    }

    for (const tpl of WORKFLOW_STARTER_TEMPLATES) {
      const draft = tpl.build();
      const res = validateBuilderDraft(draft);
      expect(res.ok).toBe(true);
    }
  });

  it('blocks saving draft when step config_json or schedule cron is invalid', () => {
    const badJsonDraft = createEmptyBuilderDraft();
    badJsonDraft.name = '错误 JSON 测试';
    badJsonDraft.steps[0].configText = '{"broken": ';
    const badJsonRes = validateBuilderDraft(badJsonDraft);
    expect(badJsonRes.ok).toBe(false);

    const missingCronDraft = createEmptyBuilderDraft();
    missingCronDraft.name = '缺少 Cron';
    missingCronDraft.triggerKind = 'schedule';
    missingCronDraft.triggerConfigText = '{}';
    const cronRes = validateBuilderDraft(missingCronDraft);
    expect(cronRes.ok).toBe(false);
  });

  it('formats durations, webhook snippets, and when summaries accurately', () => {
    expect(
      formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:02.500Z'),
    ).toBe('2.5s');
    expect(summarizeWhen({ step: 'check', branch: 'high' })).toBe(
      'check.branch == high',
    );
    expect(summarizeWhen({ field: 'input.amount', gt: 100 })).toBe(
      'input.amount gt 100',
    );
    expect(buildWebhookUrl('wf-123')).toContain('/api/v1/workflows/wf-123/webhook');
    expect(buildWebhookCurl('wf-123', true)).toContain('X-Webhook-Secret');
    expect(buildWebhookCurl('wf-123', false)).not.toContain('X-Webhook-Secret');
  });

  it('exposes all 6 canonical ADR-0010 updater.* lifecycle events with Chinese labels and descriptions', () => {
    expect(UPDATER_WORKFLOW_EVENT_OPTIONS.map((o) => o.value)).toEqual([
      ...UPDATER_LIFECYCLE_EVENT_TYPES,
    ]);
    const optionValues = new Set(EVENT_TYPE_OPTIONS.map((o) => o.value));
    for (const eventType of UPDATER_LIFECYCLE_EVENT_TYPES) {
      expect(optionValues.has(eventType)).toBe(true);
      expect(EVENT_TYPE_LABELS[eventType]?.trim().length).toBeGreaterThan(0);
      expect(
        EVENT_TYPE_DESCRIPTIONS[eventType]?.trim().length,
      ).toBeGreaterThan(0);
    }
  });
});

function collectText(node: MiniNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  if (node.childNodes.length === 0) return node.textContent ?? '';
  return node.childNodes.map(collectText).join('');
}

function findAllNodes(
  root: MiniNode,
  predicate: (node: MiniNode) => boolean,
): MiniNode[] {
  const out: MiniNode[] = [];
  const walk = (n: MiniNode) => {
    if (predicate(n)) out.push(n);
    for (const child of n.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function getReactProps(node: MiniNode): Record<string, unknown> {
  const rec = node as unknown as Record<string, unknown>;
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'));
  return key ? (rec[key] as Record<string, unknown>) : {};
}

describe('Workflow event trigger UI for ADR-0010 updater.* events', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    container = dom.container as unknown as MiniNode;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container = null;
    teardownDom?.();
    teardownDom = null;
  });

  it('renders updater.* quick-pick presets in WorkflowTriggerConfigEditor and updates trigger JSON cleanly', async () => {
    const onChangeTriggerConfigText = vi.fn();

    await act(async () => {
      root!.render(
        <WorkflowTriggerConfigEditor
          mode="create"
          triggerKind="event"
          triggerConfigText='{"event_type":"updater.available"}'
          hasWebhookSecret={false}
          webhookSecretAction="keep"
          webhookSecretValue=""
          onChangeTriggerConfigText={onChangeTriggerConfigText}
          onChangeWebhookSecret={vi.fn()}
        />,
      );
    });

    const presetGroup = findAllNodes(
      container!,
      (n) => n.getAttribute('data-updater-event-presets') === 'true',
    )[0];
    expect(presetGroup).toBeDefined();

    const presetButtons = findAllNodes(
      presetGroup,
      (n) => n.tagName === 'BUTTON',
    );
    expect(presetButtons).toHaveLength(6);
    expect(collectText(container!)).toContain('检测到新版本可用');

    const rolledBackBtn = presetButtons.find((btn) =>
      collectText(btn).includes('已自动回滚'),
    );
    expect(rolledBackBtn).toBeDefined();

    await act(async () => {
      (getReactProps(rolledBackBtn!).onClick as () => void)();
    });

    expect(onChangeTriggerConfigText).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(onChangeTriggerConfigText.mock.calls[0][0] as string),
    ).toEqual({ event_type: 'updater.rolled_back' });
  });

  it('displays Chinese event label alongside updater.available in WorkflowTriggerSummaryStrip', async () => {
    const wf = {
      id: 'wf-updater-1',
      org_id: 'org-1',
      space_id: 'space-1',
      name: '新版通知审批流',
      description: '',
      trigger_kind: 'event',
      trigger_config_json: { event_type: 'updater.available' },
      steps_json: [],
      enabled: true,
      has_webhook_secret: false,
      created_by: 'user-1',
      created_at: '2027-01-02T00:00:00Z',
      updated_at: '2027-01-02T00:00:00Z',
    } as unknown as WorkflowDefinitionSummary;

    await act(async () => {
      root!.render(<WorkflowTriggerSummaryStrip workflow={wf} />);
    });

    const text = collectText(container!);
    expect(text).toContain('检测到新版本可用');
    expect(text).toContain('updater.available');
  });
});
