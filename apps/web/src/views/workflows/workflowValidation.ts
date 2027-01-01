import type { WorkflowStepSpec } from '../../api/workflows';
import {
  asRecord,
  parseJsonStrict,
  type StepDraft,
  type WorkflowBuilderDraft,
} from './workflowHelpers';

export type StepValidationResult =
  | { ok: true; specs: WorkflowStepSpec[] }
  | { ok: false; error: string };

export function validateAndBuildSteps(steps: StepDraft[]): StepValidationResult {
  if (steps.length === 0) {
    return { ok: false, error: '至少需要配置 1 个步骤节点。' };
  }
  const seenKeys = new Set<string>();
  const specs: WorkflowStepSpec[] = [];

  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    const key = step.step_key.trim();
    if (!key) {
      return { ok: false, error: `第 ${idx + 1} 个节点的 step_key 不能为空。` };
    }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      return {
        ok: false,
        error: `节点「${key}」的 step_key 仅支持字母、数字、下划线或连字符。`,
      };
    }
    if (seenKeys.has(key)) {
      return { ok: false, error: `存在重复的节点标识「${key}」。` };
    }
    seenKeys.add(key);

    const cfgResult = parseJsonStrict(step.configText);
    if (!cfgResult.ok) {
      return { ok: false, error: `节点「${key}」配置 ${cfgResult.error}` };
    }

    let whenValue: unknown = undefined;
    if (step.whenText.trim()) {
      const whenResult = parseJsonStrict(step.whenText, false);
      if (!whenResult.ok) {
        return {
          ok: false,
          error: `节点「${key}」分支条件 ${whenResult.error}`,
        };
      }
      whenValue = whenResult.value;
    }

    let timeoutSecs: number | undefined;
    if (step.timeoutSecsText.trim()) {
      const parsedTimeout = Number(step.timeoutSecsText.trim());
      if (
        !Number.isInteger(parsedTimeout) ||
        parsedTimeout < 1 ||
        parsedTimeout > 3600
      ) {
        return {
          ok: false,
          error: `节点「${key}」超时秒数须为 1 到 3600 的整数。`,
        };
      }
      timeoutSecs = parsedTimeout;
    }

    let maxRetries: number | undefined;
    if (step.maxRetriesText.trim()) {
      const parsedRetries = Number(step.maxRetriesText.trim());
      if (
        !Number.isInteger(parsedRetries) ||
        parsedRetries < 0 ||
        parsedRetries > 5
      ) {
        return {
          ok: false,
          error: `节点「${key}」重试次数须为 0 到 5 的整数。`,
        };
      }
      maxRetries = parsedRetries;
    }

    specs.push({
      step_key: key,
      name: step.name.trim() || key,
      kind: step.kind,
      depends_on: step.depends_on.filter((dep) => dep !== key),
      requires_approval: step.requires_approval,
      config_json: cfgResult.value,
      ...(whenValue !== undefined ? { when: whenValue } : {}),
      ...(timeoutSecs !== undefined ? { timeout_secs: timeoutSecs } : {}),
      ...(maxRetries !== undefined ? { max_retries: maxRetries } : {}),
      continue_on_error: step.continue_on_error,
    });
  }

  for (const spec of specs) {
    for (const dep of spec.depends_on) {
      if (!seenKeys.has(dep)) {
        return {
          ok: false,
          error: `节点「${spec.step_key}」依赖了不存在的节点「${dep}」。`,
        };
      }
    }
  }

  return { ok: true, specs };
}

export type DraftValidationResult =
  | {
      ok: true;
      name: string;
      triggerConfigJson: unknown;
      steps: WorkflowStepSpec[];
      webhookSecret?: string;
    }
  | { ok: false; error: string };

export function validateBuilderDraft(
  draft: WorkflowBuilderDraft,
): DraftValidationResult {
  const name = draft.name.trim();
  if (!name) {
    return { ok: false, error: '请填写工作流名称。' };
  }

  const triggerCfgResult = parseJsonStrict(draft.triggerConfigText);
  if (!triggerCfgResult.ok) {
    return { ok: false, error: `触发配置 ${triggerCfgResult.error}` };
  }

  if (draft.triggerKind === 'schedule' && draft.enabled) {
    const cfg = asRecord(triggerCfgResult.value);
    const cron =
      typeof cfg.cron === 'string'
        ? cfg.cron.trim()
        : typeof cfg.cron_expr === 'string'
          ? cfg.cron_expr.trim()
          : '';
    if (!cron) {
      return {
        ok: false,
        error: '已启用的定时工作流必须填写 5 段 Cron 表达式。',
      };
    }
  }

  const stepsResult = validateAndBuildSteps(draft.steps);
  if (!stepsResult.ok) {
    return stepsResult;
  }

  const webhookSecret =
    draft.triggerKind !== 'webhook'
      ? undefined
      : draft.webhookSecretAction === 'clear'
        ? ''
        : draft.webhookSecretAction === 'set' &&
            draft.webhookSecretValue.trim().length > 0
          ? draft.webhookSecretValue.trim()
          : undefined;

  return {
    ok: true,
    name,
    triggerConfigJson: triggerCfgResult.value,
    steps: stepsResult.specs,
    webhookSecret,
  };
}
