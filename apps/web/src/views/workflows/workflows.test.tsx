import { describe, expect, it } from 'vitest';
import type { WorkflowStepSpec } from '../../api/workflows';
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
});
