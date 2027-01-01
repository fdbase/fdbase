import { useEffect, useState, type KeyboardEvent } from 'react';
import { Play } from 'lucide-react';
import type { WorkflowDefinitionSummary } from '../../api/workflows';
import { ModalDialog } from '../../primitives';
import { formatJsonCompact, parseJsonStrict } from './workflowHelpers';

const LAST_INPUT_STORAGE_PREFIX = 'fdbase_wf_last_input_';

const DEFAULT_INPUT_PRESETS = [
  {
    label: '默认控制台输入',
    value: { source: 'web_console' },
  },
  {
    label: '审批金额示例',
    value: { source: 'web_console', title: '采购申请', amount: 12800 },
  },
  {
    label: '批量计算示例',
    value: { source: 'web_console', unit_price: 450, quantity: 30 },
  },
];

function readRememberedInput(workflowId: string): string {
  try {
    const raw = window.localStorage.getItem(
      `${LAST_INPUT_STORAGE_PREFIX}${workflowId}`,
    );
    if (raw && raw.trim().length > 0) {
      return raw;
    }
  } catch {
    // Ignore storage access failures in private browsing modes.
  }
  return formatJsonCompact({ source: 'web_console' });
}

function saveRememberedInput(workflowId: string, raw: string): void {
  try {
    window.localStorage.setItem(
      `${LAST_INPUT_STORAGE_PREFIX}${workflowId}`,
      raw,
    );
  } catch {
    // Ignore storage quota or private browsing restrictions.
  }
}

export interface WorkflowRunTriggerDialogProps {
  open: boolean;
  workflow: WorkflowDefinitionSummary | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onTrigger: (inputJson: unknown, idempotencyKey?: string) => Promise<void>;
}

export function WorkflowRunTriggerDialog({
  open,
  workflow,
  busy,
  onOpenChange,
  onTrigger,
}: WorkflowRunTriggerDialogProps) {
  const [inputText, setInputText] = useState('{\n  "source": "web_console"\n}');
  const [idempotencyKey, setIdempotencyKey] = useState('');

  useEffect(() => {
    if (open && workflow) {
      setInputText(readRememberedInput(workflow.id));
      setIdempotencyKey('');
    }
  }, [open, workflow]);

  const parsed = parseJsonStrict(inputText);

  const handleSubmit = async () => {
    if (!workflow || !parsed.ok) return;
    saveRememberedInput(workflow.id, inputText);
    await onTrigger(
      parsed.value,
      idempotencyKey.trim().length > 0 ? idempotencyKey.trim() : undefined,
    );
    onOpenChange(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <ModalDialog
      open={open && workflow !== null}
      onOpenChange={onOpenChange}
      title={workflow ? `运行工作流 · ${workflow.name}` : '运行工作流'}
      description="传入本次运行的输入参数（JSON），系统将自动记住该工作流的上次输入。"
      fit={false}
      className="wf-dialog-trigger"
      footer={
        <div className="wf-dialog-footer-actions">
          <button
            type="button"
            className="wf-btn-secondary"
            onClick={() => onOpenChange(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="wf-btn-primary"
            data-testid="workflow-trigger-confirm-btn"
            disabled={busy || !parsed.ok}
            onClick={() => void handleSubmit()}
          >
            <Play size={13} strokeWidth={2} />
            <span>{busy ? '运行中…' : '开始运行'}</span>
          </button>
        </div>
      }
    >
      <div className="wf-form">
        <div className="wf-chip-group">
          <span className="wf-step-meta-label">快捷输入</span>
          {DEFAULT_INPUT_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="wf-chip-btn"
              onClick={() => setInputText(formatJsonCompact(preset.value))}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <label className="wf-field">
          <span className="wf-label">运行输入 (input_json)</span>
          <textarea
            className="wf-textarea wf-mono-input"
            aria-label="运行输入 JSON"
            data-testid="workflow-trigger-input"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
          />
          {!parsed.ok ? (
            <p className="wf-field-error" role="alert">
              {parsed.error}
            </p>
          ) : null}
        </label>

        <label className="wf-field">
          <span className="wf-label">幂等键（可选 idempotency_key）</span>
          <input
            type="text"
            className="wf-input wf-mono-input"
            placeholder="留空则每次生成全新运行记录"
            value={idempotencyKey}
            onChange={(e) => setIdempotencyKey(e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </label>
      </div>
    </ModalDialog>
  );
}
