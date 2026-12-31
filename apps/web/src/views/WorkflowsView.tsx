import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Clock,
  Database,
  EyeOff,
  GitBranch,
  History,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Trash2,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import type {
  OntologyActionTypeId,
  OntologyObjectId,
  OntologyPropertySpec,
  OntologyPspMaskKind,
} from '../api/ontology';
import type {
  WorkflowId,
  WorkflowRunStatus,
  WorkflowStepKind,
  WorkflowStepSpec,
  WorkflowStepStatus,
  WorkflowTriggerKind,
} from '../api/workflows';
import { useOntology } from '../hooks/useOntology';
import { useWorkflows } from '../hooks/useWorkflows';
import {
  ActionTooltip,
  BaseSwitch,
  ModalDialog,
  PageFrame,
  Select,
  Sheet,
} from '../primitives';
import { useAppState } from '../state/app-store';
import './workflows.css';

export interface WorkflowsViewProps {
  rosterCollapsed?: boolean;
}

type WorkspaceTab = 'workflows' | 'ontology';

interface StepDraft {
  step_key: string;
  name: string;
  kind: WorkflowStepKind;
  dependsOnText: string;
  requires_approval: boolean;
  configText: string;
}

interface PropertyDraft {
  key: string;
  name: string;
  prop_type: string;
  required: boolean;
  pspEnabled: boolean;
  pspAllowedRolesText: string;
  pspMaskKind: OntologyPspMaskKind;
  pspMaskReplacement: string;
}

type WorkflowsModalState =
  | { kind: 'none' }
  | {
      kind: 'create_workflow';
      name: string;
      description: string;
      triggerKind: WorkflowTriggerKind;
      steps: StepDraft[];
    }
  | {
      kind: 'delete_workflow';
      workflowId: WorkflowId;
      workflowName: string;
    }
  | {
      kind: 'create_object_type';
      apiName: string;
      displayName: string;
      description: string;
      primaryKeyField: string;
      ospAllowedRolesText: string;
      ospOwnerRolesText: string;
      properties: PropertyDraft[];
    }
  | {
      kind: 'create_object';
      title: string;
      externalKey: string;
      propertiesJsonText: string;
    }
  | {
      kind: 'execute_action';
      actionTypeId: OntologyActionTypeId;
      actionDisplayName: string;
      targetObjectId: OntologyObjectId;
      targetObjectTitle: string;
      paramsJsonText: string;
      note: string;
    };

type LedgerDrawerState = { open: false } | { open: true };

const TRIGGER_KIND_LABELS: Record<WorkflowTriggerKind, string> = {
  manual: '手动触发',
  webhook: 'Webhook',
  schedule: '定时调度',
  event: '事件驱动',
};

const TRIGGER_KIND_OPTIONS = [
  { value: 'manual', label: '手动触发 (Manual)' },
  { value: 'webhook', label: 'Webhook 回调' },
  { value: 'schedule', label: '定时调度 (Schedule)' },
  { value: 'event', label: '事件驱动 (Event)' },
];

const STEP_KIND_LABELS: Record<WorkflowStepKind, string> = {
  compute: 'Compute',
  condition: 'Condition',
  write_action: 'WriteAction (HITL)',
  notify: 'Notify',
};

const STEP_KIND_OPTIONS = [
  { value: 'compute', label: 'Compute · 计算节点' },
  { value: 'condition', label: 'Condition · 条件分支' },
  { value: 'write_action', label: 'WriteAction · 写入动作 (HITL)' },
  { value: 'notify', label: 'Notify · 通知推送' },
];

const RUN_STATUS_LABELS: Record<WorkflowRunStatus, string> = {
  pending: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STEP_STATUS_LABELS: Record<WorkflowStepStatus, string> = {
  pending: '待执行',
  running: '执行中',
  waiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

const PSP_MASK_LABELS: Record<OntologyPspMaskKind, string> = {
  redact: '全量脱敏 (Redact)',
  hash: '哈希摘要 (Hash)',
  partial: '部分掩码 (Partial)',
  hide: '完全隐藏 (Hide)',
};

const PSP_MASK_OPTIONS = [
  { value: 'partial', label: '部分掩码 (Partial)' },
  { value: 'redact', label: '全量脱敏 (Redact)' },
  { value: 'hash', label: '哈希摘要 (Hash)' },
  { value: 'hide', label: '完全隐藏 (Hide)' },
];

const PROP_TYPE_OPTIONS = [
  { value: 'string', label: 'string' },
  { value: 'number', label: 'number' },
  { value: 'boolean', label: 'boolean' },
  { value: 'date', label: 'date' },
  { value: 'json', label: 'json' },
];

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${m}-${d} ${hh}:${mm}:${ss}`;
}

function formatJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return '{}';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseJsonSafe(raw: string, fallback: unknown): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return fallback;
  }
}

function createInitialSteps(): StepDraft[] {
  return [
    {
      step_key: 'step_1',
      name: '数据采集与预处理',
      kind: 'compute',
      dependsOnText: '',
      requires_approval: false,
      configText: '{"op": "extract"}',
    },
    {
      step_key: 'step_2',
      name: '受控本体写入',
      kind: 'write_action',
      dependsOnText: 'step_1',
      requires_approval: true,
      configText: '{"target": "ontology"}',
    },
  ];
}

function createInitialProperties(): PropertyDraft[] {
  return [
    {
      key: 'name',
      name: '名称',
      prop_type: 'string',
      required: true,
      pspEnabled: false,
      pspAllowedRolesText: '',
      pspMaskKind: 'partial',
      pspMaskReplacement: '***',
    },
    {
      key: 'secret_phone',
      name: '敏感联系电话',
      prop_type: 'string',
      required: false,
      pspEnabled: true,
      pspAllowedRolesText: 'owner, admin',
      pspMaskKind: 'partial',
      pspMaskReplacement: '***',
    },
  ];
}

function formatPropertyCell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function WorkflowsView({ rosterCollapsed }: WorkflowsViewProps) {
  const { spaces, activeSpaceId, setActiveSpaceId } = useAppState();
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('workflows');
  const [modal, setModal] = useState<WorkflowsModalState>({ kind: 'none' });
  const [ledgerDrawer, setLedgerDrawer] = useState<LedgerDrawerState>({
    open: false,
  });

  const wf = useWorkflows(activeSpaceId);
  const onto = useOntology(activeSpaceId);

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const wfBusy = wf.phase !== 'idle';
  const ontoBusy = onto.phase !== 'idle';

  const handleEnterSubmit = (
    event: KeyboardEvent<HTMLInputElement>,
    submit: () => void,
  ) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  const openCreateWorkflowModal = () => {
    setModal({
      kind: 'create_workflow',
      name: '',
      description: '',
      triggerKind: 'manual',
      steps: createInitialSteps(),
    });
  };

  const openCreateObjectTypeModal = () => {
    setModal({
      kind: 'create_object_type',
      apiName: '',
      displayName: '',
      description: '',
      primaryKeyField: 'id',
      ospAllowedRolesText: 'owner, admin, member',
      ospOwnerRolesText: 'member',
      properties: createInitialProperties(),
    });
  };

  const openCreateObjectModal = () => {
    if (!onto.selectedType) return;
    const sampleProps: Record<string, string> = {};
    for (const prop of onto.selectedType.properties) {
      sampleProps[prop.key] = '';
    }
    setModal({
      kind: 'create_object',
      title: '',
      externalKey: '',
      propertiesJsonText: JSON.stringify(sampleProps, null, 2),
    });
  };

  const handleCreateWorkflowSubmit = async () => {
    if (modal.kind !== 'create_workflow' || !activeSpaceId) return;
    const name = modal.name.trim();
    if (!name || modal.steps.length === 0) return;

    const steps: WorkflowStepSpec[] = modal.steps.map((step, index) => {
      const key = step.step_key.trim() || `step_${index + 1}`;
      return {
        step_key: key,
        name: step.name.trim() || key,
        kind: step.kind,
        depends_on: parseCommaList(step.dependsOnText),
        requires_approval:
          step.kind === 'write_action' ? true : step.requires_approval,
        config_json: parseJsonSafe(step.configText, {}),
      };
    });

    await wf.createWorkflow({
      space_id: activeSpaceId,
      name,
      description: modal.description.trim() || null,
      trigger_kind: modal.triggerKind,
      steps,
      enabled: true,
    });
    setModal({ kind: 'none' });
  };

  const handleConfirmDeleteWorkflow = async () => {
    if (modal.kind !== 'delete_workflow') return;
    await wf.deleteWorkflow(modal.workflowId);
    setModal({ kind: 'none' });
  };

  const handleTriggerWorkflow = async () => {
    if (!wf.selectedWorkflow) return;
    const detail = await wf.triggerSelected({ source: 'web_console' });
    if (detail) {
      setLedgerDrawer({ open: true });
    }
  };

  const handleOpenLedger = async () => {
    setLedgerDrawer({ open: true });
    if (wf.runs.length > 0 && !wf.selectedRunDetail) {
      try {
        await wf.openRunDetail(wf.runs[0].id);
      } catch {
        // Error banner is handled by hook.
      }
    }
  };

  const handleCreateObjectTypeSubmit = async () => {
    if (modal.kind !== 'create_object_type' || !activeSpaceId) return;
    const apiName = modal.apiName.trim();
    const displayName = modal.displayName.trim();
    if (!apiName || !displayName) return;

    const properties: OntologyPropertySpec[] = modal.properties
      .filter((p) => p.key.trim().length > 0)
      .map((p) => ({
        key: p.key.trim(),
        name: p.name.trim() || p.key.trim(),
        prop_type: p.prop_type,
        required: p.required,
        psp: p.pspEnabled
          ? {
              allowed_roles: parseCommaList(p.pspAllowedRolesText),
              mask_kind: p.pspMaskKind,
              mask_replacement: p.pspMaskReplacement.trim() || null,
            }
          : null,
      }));

    await onto.createObjectType({
      space_id: activeSpaceId,
      api_name: apiName,
      display_name: displayName,
      description: modal.description.trim() || null,
      primary_key_field: modal.primaryKeyField.trim() || 'id',
      properties,
      osp_policy: {
        allowed_roles: parseCommaList(modal.ospAllowedRolesText),
        restrict_to_owner_for_roles: parseCommaList(modal.ospOwnerRolesText),
        owner_field: 'owner_user_id',
      },
    });
    setModal({ kind: 'none' });
  };

  const handleCreateObjectSubmit = async () => {
    if (modal.kind !== 'create_object' || !activeSpaceId || !onto.selectedType) {
      return;
    }
    const title = modal.title.trim();
    if (!title) return;
    const parsed = parseJsonSafe(modal.propertiesJsonText, {});
    const properties =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    await onto.createObject({
      space_id: activeSpaceId,
      object_type_id: onto.selectedType.id,
      external_key: modal.externalKey.trim() || null,
      title,
      properties,
    });
    setModal({ kind: 'none' });
  };

  const handleExecuteActionSubmit = async () => {
    if (modal.kind !== 'execute_action') return;
    const params = parseJsonSafe(modal.paramsJsonText, {});
    await onto.executeAction(modal.actionTypeId, {
      target_object_id: modal.targetObjectId,
      params_json: params,
      note: modal.note.trim() || null,
    });
    setModal({ kind: 'none' });
  };

  const updateStepDraft = (
    index: number,
    updater: (prev: StepDraft) => StepDraft,
  ) => {
    if (modal.kind !== 'create_workflow') return;
    setModal({
      ...modal,
      steps: modal.steps.map((s, idx) => (idx === index ? updater(s) : s)),
    });
  };

  const moveStepDraft = (index: number, direction: -1 | 1) => {
    if (modal.kind !== 'create_workflow') return;
    const target = index + direction;
    if (target < 0 || target >= modal.steps.length) return;
    const next = modal.steps.slice();
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    setModal({ ...modal, steps: next });
  };

  const removeStepDraft = (index: number) => {
    if (modal.kind !== 'create_workflow' || modal.steps.length <= 1) return;
    setModal({
      ...modal,
      steps: modal.steps.filter((_, idx) => idx !== index),
    });
  };

  const addStepDraft = () => {
    if (modal.kind !== 'create_workflow') return;
    const nextIdx = modal.steps.length + 1;
    const prevKey = modal.steps[modal.steps.length - 1]?.step_key ?? '';
    setModal({
      ...modal,
      steps: [
        ...modal.steps,
        {
          step_key: `step_${nextIdx}`,
          name: `步骤 ${nextIdx}`,
          kind: 'compute',
          dependsOnText: prevKey,
          requires_approval: false,
          configText: '{}',
        },
      ],
    });
  };

  const updatePropertyDraft = (
    index: number,
    updater: (prev: PropertyDraft) => PropertyDraft,
  ) => {
    if (modal.kind !== 'create_object_type') return;
    setModal({
      ...modal,
      properties: modal.properties.map((p, idx) =>
        idx === index ? updater(p) : p,
      ),
    });
  };

  const activeError = activeTab === 'workflows' ? wf.error : onto.error;
  const activeNotice = activeTab === 'workflows' ? wf.notice : onto.notice;

  const visiblePropertyColumns = useMemo(() => {
    if (!onto.selectedType) return [];
    return onto.selectedType.properties.slice(0, 5);
  }, [onto.selectedType]);

  return (
    <PageFrame
      className={`wf-page${rosterCollapsed ? ' is-wide' : ''}`}
      title={
        <div className="wf-toolbar-left">
          {spaceOptions.length > 0 && activeSpaceId ? (
            <Select
              ariaLabel="选择空间"
              className="wf-space-select"
              value={activeSpaceId}
              onChange={(val) => setActiveSpaceId(val)}
              options={spaceOptions}
            />
          ) : null}

          <div
            className="wf-segmented"
            role="tablist"
            aria-label="工作流与本体治理切换"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'workflows'}
              className={`wf-segmented-btn${activeTab === 'workflows' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('workflows')}
            >
              <Workflow size={13} strokeWidth={1.75} />
              <span>工作流编排</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'ontology'}
              className={`wf-segmented-btn${activeTab === 'ontology' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('ontology')}
            >
              <Database size={13} strokeWidth={1.75} />
              <span>本体治理</span>
            </button>
          </div>
        </div>
      }
      actions={
        <div className="wf-toolbar-right">
          <ActionTooltip label="刷新数据">
            <button
              type="button"
              className="wf-icon-btn"
              aria-label="刷新数据"
              disabled={wfBusy || ontoBusy || !activeSpaceId}
              onClick={() => {
                if (activeTab === 'workflows') {
                  void wf.refresh();
                } else {
                  void onto.refresh();
                }
              }}
            >
              <RefreshCw size={14} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          {activeTab === 'workflows' ? (
            <>
              <button
                type="button"
                className="wf-btn-secondary"
                data-testid="workflow-ledger-btn"
                disabled={!activeSpaceId}
                onClick={() => void handleOpenLedger()}
              >
                <History size={14} strokeWidth={1.75} />
                <span>运行账本</span>
                <span className="wf-count-chip tabular-nums">
                  {wf.runs.length}
                </span>
              </button>

              {wf.selectedWorkflow ? (
                <button
                  type="button"
                  className="wf-btn-primary"
                  data-testid="workflow-trigger-btn"
                  disabled={wfBusy || !wf.selectedWorkflow.enabled}
                  onClick={() => void handleTriggerWorkflow()}
                >
                  <Play size={14} strokeWidth={2} />
                  <span>{wf.phase === 'running' ? '运行中…' : '立即运行'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="wf-btn-primary"
                  disabled={!activeSpaceId}
                  onClick={openCreateWorkflowModal}
                >
                  <Plus size={14} strokeWidth={2} />
                  <span>新建工作流</span>
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="wf-btn-secondary"
                disabled={!activeSpaceId}
                onClick={openCreateObjectTypeModal}
              >
                <Plus size={14} strokeWidth={1.75} />
                <span>新建对象类型</span>
              </button>

              <button
                type="button"
                className="wf-btn-primary"
                disabled={!onto.selectedType || ontoBusy}
                onClick={openCreateObjectModal}
              >
                <Plus size={14} strokeWidth={2} />
                <span>新建对象实例</span>
              </button>
            </>
          )}
        </div>
      }
    >
      <div className="wf-content">
        {activeError ? (
          <div className="wf-banner-error" role="alert">
            <span>{activeError}</span>
            <button
              type="button"
              className="wf-btn-secondary"
              onClick={() => {
                if (activeTab === 'workflows') wf.clearError();
                else onto.clearError();
              }}
            >
              关闭
            </button>
          </div>
        ) : null}

        {activeNotice ? (
          <div className="wf-banner-notice" role="status">
            <span>{activeNotice}</span>
            <button
              type="button"
              className="wf-icon-btn"
              aria-label="关闭提示"
              onClick={() => {
                if (activeTab === 'workflows') wf.clearNotice();
                else onto.clearNotice();
              }}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {!activeSpaceId ? (
          <div className="wf-empty-state">
            <Workflow size={28} strokeWidth={1.5} />
            <p className="wf-empty-title">请先选择一个工作空间</p>
          </div>
        ) : activeTab === 'workflows' ? (
          <div className="wf-split-layout">
            {/* Left Workflow Rail */}
            <aside className="wf-rail" aria-label="工作流列表">
              <div className="wf-rail-header">
                <span className="wf-rail-title">
                  工作流（<span className="tabular-nums">{wf.workflows.length}</span>）
                </span>
                <button
                  type="button"
                  className="wf-rail-add-btn"
                  onClick={openCreateWorkflowModal}
                >
                  <Plus size={13} strokeWidth={2} />
                  <span>新建工作流</span>
                </button>
              </div>

              {wf.workflows.length === 0 ? (
                <div className="wf-rail-empty">
                  <p className="wf-empty-desc">
                    暂无持久化工作流，点击「新建工作流」编排第一个 DAG 流程。
                  </p>
                </div>
              ) : (
                <div className="wf-rail-list" role="list">
                  {wf.workflows.map((item) => {
                    const isSelected = item.id === wf.selectedWorkflowId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="listitem"
                        className={`wf-rail-item${isSelected ? ' is-selected' : ''}`}
                        onClick={() => wf.setSelectedWorkflowId(item.id)}
                      >
                        <div className="wf-rail-item-top">
                          <span className="wf-rail-item-name">{item.name}</span>
                          <span className="wf-version-tag tabular-nums">
                            v{item.version}
                          </span>
                        </div>
                        <div className="wf-rail-item-meta">
                          <span className="wf-meta-pill">
                            {TRIGGER_KIND_LABELS[item.trigger_kind]}
                          </span>
                          <span className="wf-meta-pill tabular-nums">
                            {item.steps.length} 步
                          </span>
                          {!item.enabled ? (
                            <span className="wf-meta-pill is-muted">已停用</span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </aside>

            {/* Main DAG Node Canvas */}
            <section className="wf-canvas" aria-label="工作流 DAG 编排画布">
              {!wf.selectedWorkflow ? (
                <div className="wf-empty-state">
                  <GitBranch size={28} strokeWidth={1.5} />
                  <p className="wf-empty-title">选择或新建一个持久化工作流</p>
                  <p className="wf-empty-desc">
                    支持 Compute、Condition、WriteAction (HITL) 与 Notify
                    节点编排，每步执行自动落盘检查点并支持审批挂起续跑。
                  </p>
                </div>
              ) : (
                <>
                  <header className="wf-canvas-header">
                    <div className="wf-canvas-heading">
                      <div className="wf-canvas-title-row">
                        <h2 className="wf-canvas-title">
                          {wf.selectedWorkflow.name}
                        </h2>
                        <span className="wf-meta-pill">
                          {TRIGGER_KIND_LABELS[wf.selectedWorkflow.trigger_kind]}
                        </span>
                        <span className="wf-version-tag tabular-nums">
                          v{wf.selectedWorkflow.version}
                        </span>
                      </div>
                      {wf.selectedWorkflow.description ? (
                        <p className="wf-canvas-desc">
                          {wf.selectedWorkflow.description}
                        </p>
                      ) : null}
                    </div>

                    <div className="wf-canvas-controls">
                      <label className="wf-switch-label">
                        <span>{wf.selectedWorkflow.enabled ? '已启用' : '已停用'}</span>
                        <BaseSwitch
                          ariaLabel="启用或停用工作流"
                          checked={wf.selectedWorkflow.enabled}
                          onCheckedChange={(checked) => {
                            if (!wf.selectedWorkflow) return;
                            void wf.updateWorkflow(wf.selectedWorkflow.id, {
                              enabled: checked,
                            });
                          }}
                        />
                      </label>

                      <ActionTooltip label="删除工作流">
                        <button
                          type="button"
                          className="wf-icon-btn"
                          aria-label="删除工作流"
                          disabled={wfBusy}
                          onClick={() => {
                            if (!wf.selectedWorkflow) return;
                            setModal({
                              kind: 'delete_workflow',
                              workflowId: wf.selectedWorkflow.id,
                              workflowName: wf.selectedWorkflow.name,
                            });
                          }}
                        >
                          <Trash2 size={14} strokeWidth={1.75} />
                        </button>
                      </ActionTooltip>
                    </div>
                  </header>

                  <div className="wf-dag-flow" role="list">
                    {wf.selectedWorkflow.steps.length === 0 ? (
                      <div className="wf-empty-state">
                        <p className="wf-empty-title">当前工作流尚无步骤节点</p>
                      </div>
                    ) : (
                      wf.selectedWorkflow.steps.map((step, index) => {
                        const isHitl =
                          step.kind === 'write_action' || step.requires_approval;
                        return (
                          <div
                            key={`${step.step_key}-${index}`}
                            className="wf-dag-item"
                            role="listitem"
                          >
                            {index > 0 ? (
                              <div
                                className="wf-dag-connector"
                                aria-hidden="true"
                              >
                                <span className="wf-dag-connector-line" />
                                {step.depends_on.length > 0 ? (
                                  <span className="wf-dag-depends-pill">
                                    depends_on: {step.depends_on.join(', ')}
                                  </span>
                                ) : null}
                                <ArrowDown size={13} strokeWidth={1.75} />
                              </div>
                            ) : null}

                            <article
                              className={`wf-step-card${isHitl ? ' is-hitl' : ''}`}
                            >
                              <div className="wf-step-card-top">
                                <div className="wf-step-identity">
                                  <span className="wf-step-index tabular-nums">
                                    {String(index + 1).padStart(2, '0')}
                                  </span>
                                  <span className="wf-step-key">
                                    {step.step_key}
                                  </span>
                                  <span className="wf-step-name">
                                    {step.name}
                                  </span>
                                </div>

                                <div className="wf-step-badges">
                                  <span
                                    className={`wf-kind-badge is-${step.kind}`}
                                  >
                                    {STEP_KIND_LABELS[step.kind]}
                                  </span>
                                  {isHitl ? (
                                    <span className="wf-hitl-badge">
                                      <Shield size={11} strokeWidth={2} />
                                      <span>HITL 审批门控</span>
                                    </span>
                                  ) : null}
                                </div>
                              </div>

                              <div className="wf-step-card-body">
                                {step.depends_on.length > 0 ? (
                                  <div className="wf-step-deps-row">
                                    <span className="wf-step-meta-label">
                                      上游依赖
                                    </span>
                                    <div className="wf-chip-group">
                                      {step.depends_on.map((dep) => (
                                        <span
                                          key={dep}
                                          className="wf-dep-chip"
                                        >
                                          {dep}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                ) : null}

                                <pre className="wf-json-preview selectable">
                                  {formatJsonCompact(step.config_json)}
                                </pre>
                              </div>
                            </article>
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
        ) : (
          /* Tab 2: Ontology Governance */
          <div className="wf-onto-layout">
            {/* ObjectType Selector & OSP/PSP Policy Summary Strip */}
            <div className="wf-onto-types-bar" aria-label="本体对象类型">
              {onto.objectTypes.length === 0 ? (
                <span className="wf-empty-desc">
                  当前空间暂无本体对象类型，请先新建对象类型并配置 OSP/PSP
                  策略。
                </span>
              ) : (
                onto.objectTypes.map((objType) => {
                  const isSelected = objType.id === onto.selectedTypeId;
                  const pspCount = objType.properties.filter(
                    (p) => p.psp !== null && p.psp !== undefined,
                  ).length;
                  return (
                    <button
                      key={objType.id}
                      type="button"
                      className={`wf-onto-type-chip${isSelected ? ' is-selected' : ''}`}
                      onClick={() => onto.setSelectedTypeId(objType.id)}
                    >
                      <span className="wf-onto-type-name">
                        {objType.display_name}
                      </span>
                      <span className="wf-onto-type-api">
                        {objType.api_name}
                      </span>
                      {pspCount > 0 ? (
                        <span className="wf-psp-count-pill tabular-nums">
                          <Shield size={10} strokeWidth={2} />
                          <span>PSP {pspCount}</span>
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>

            {onto.selectedType ? (
              <>
                {/* OSP / PSP Policy Summary Panel */}
                <div className="wf-policy-bar">
                  <div className="wf-policy-badges">
                    <span className="wf-policy-pill">
                      <Shield size={12} strokeWidth={1.75} />
                      <span>
                        OSP 行级允许角色：
                        {onto.selectedType.osp_policy.allowed_roles.length > 0
                          ? onto.selectedType.osp_policy.allowed_roles.join(
                              ', ',
                            )
                          : '全部空间成员'}
                      </span>
                    </span>

                    {onto.selectedType.osp_policy.restrict_to_owner_for_roles
                      .length > 0 ? (
                      <span className="wf-policy-pill is-attention">
                        <ShieldAlert size={12} strokeWidth={1.75} />
                        <span>
                          仅本人可见角色：
                          {onto.selectedType.osp_policy.restrict_to_owner_for_roles.join(
                            ', ',
                          )}
                        </span>
                      </span>
                    ) : null}

                    <span className="wf-policy-pill tabular-nums">
                      <EyeOff size={12} strokeWidth={1.75} />
                      <span>
                        PSP 受保列：
                        {
                          onto.selectedType.properties.filter(
                            (p) => p.psp !== null && p.psp !== undefined,
                          ).length
                        }
                        /{onto.selectedType.properties.length}
                      </span>
                    </span>

                    {onto.policyApplied ? (
                      <span className="wf-policy-pill is-active">
                        <CheckCircle2 size={12} strokeWidth={1.75} />
                        <span>策略已实时投影</span>
                      </span>
                    ) : null}
                  </div>

                  <div className="wf-search-box">
                    <Search
                      size={14}
                      strokeWidth={1.75}
                      className="wf-search-icon"
                    />
                    <input
                      type="text"
                      className="wf-search-input"
                      aria-label="搜索本体对象"
                      placeholder="按标题或外部键搜索对象…"
                      value={onto.searchQuery}
                      onChange={(e) => onto.setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === 'Escape' && onto.searchQuery) {
                          e.preventDefault();
                          onto.setSearchQuery('');
                        }
                      }}
                    />
                    {onto.searchQuery ? (
                      <button
                        type="button"
                        className="wf-search-clear"
                        aria-label="清除搜索"
                        onClick={() => onto.setSearchQuery('')}
                      >
                        <X size={13} strokeWidth={1.75} />
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* Objects Table with PSP Mask / Hidden Pills */}
                <div className="wf-table-wrap">
                  {onto.objects.length === 0 ? (
                    <div className="wf-empty-state">
                      <Database size={26} strokeWidth={1.5} />
                      <p className="wf-empty-title">当前视图下暂无可见对象</p>
                      <p className="wf-empty-desc">
                        可能尚未创建实例，或受 OSP 行级安全策略限制仅显示当前角色有权访问的记录。
                      </p>
                    </div>
                  ) : (
                    <table className="wf-onto-table">
                      <thead>
                        <tr>
                          <th>外部键</th>
                          <th>对象标题</th>
                          {visiblePropertyColumns.map((prop) => (
                            <th key={prop.key}>
                              <span className="wf-th-label">
                                <span>{prop.name}</span>
                                {prop.psp ? (
                                  <span className="wf-th-psp">
                                    {prop.psp.mask_kind}
                                  </span>
                                ) : null}
                              </span>
                            </th>
                          ))}
                          <th>PSP 字段治理状态</th>
                          {onto.matchingActionTypes.length > 0 ? (
                            <th>动态操作</th>
                          ) : null}
                        </tr>
                      </thead>
                      <tbody>
                        {onto.objects.map((obj) => (
                          <tr key={obj.id}>
                            <td className="wf-mono-cell tabular-nums">
                              {obj.external_key}
                            </td>
                            <td className="wf-title-cell">{obj.title}</td>
                            {visiblePropertyColumns.map((prop) => {
                              const isHidden = obj.hidden_fields.includes(
                                prop.key,
                              );
                              const isMasked = obj.masked_fields.includes(
                                prop.key,
                              );
                              return (
                                <td key={prop.key}>
                                  {isHidden ? (
                                    <span className="wf-psp-pill is-hidden">
                                      已隐藏
                                    </span>
                                  ) : isMasked ? (
                                    <span className="wf-psp-pill is-masked">
                                      {formatPropertyCell(
                                        obj.properties[prop.key],
                                      )}
                                    </span>
                                  ) : (
                                    <span className="wf-prop-value">
                                      {formatPropertyCell(
                                        obj.properties[prop.key],
                                      )}
                                    </span>
                                  )}
                                </td>
                              );
                            })}
                            <td>
                              <div className="wf-chip-group">
                                {obj.masked_fields.map((field) => (
                                  <span
                                    key={`m-${field}`}
                                    className="wf-psp-pill is-masked"
                                  >
                                    已脱敏: {field}
                                  </span>
                                ))}
                                {obj.hidden_fields.map((field) => (
                                  <span
                                    key={`h-${field}`}
                                    className="wf-psp-pill is-hidden"
                                  >
                                    已隐藏: {field}
                                  </span>
                                ))}
                                {obj.masked_fields.length === 0 &&
                                obj.hidden_fields.length === 0 ? (
                                  <span className="wf-psp-pill is-clear">
                                    明文可见
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            {onto.matchingActionTypes.length > 0 ? (
                              <td>
                                <div className="wf-chip-group">
                                  {onto.matchingActionTypes.map((action) => (
                                    <button
                                      key={action.id}
                                      type="button"
                                      className="wf-action-trigger-btn"
                                      disabled={ontoBusy}
                                      onClick={() =>
                                        setModal({
                                          kind: 'execute_action',
                                          actionTypeId: action.id,
                                          actionDisplayName:
                                            action.display_name,
                                          targetObjectId: obj.id,
                                          targetObjectTitle: obj.title,
                                          paramsJsonText: '{}',
                                          note: '',
                                        })
                                      }
                                    >
                                      <Zap size={11} strokeWidth={1.75} />
                                      <span>{action.display_name}</span>
                                    </button>
                                  ))}
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                {onto.actionRuns.length > 0 ? (
                  <div className="wf-action-runs-strip">
                    <span className="wf-step-meta-label tabular-nums">
                      近期本体操作记录（{onto.actionRuns.length}）
                    </span>
                    <div className="wf-chip-group">
                      {onto.actionRuns.slice(0, 6).map((run) => (
                        <span
                          key={run.id}
                          className={`wf-status-pill is-${run.status}`}
                        >
                          <span>{run.status}</span>
                          {run.approval_id ? (
                            <span className="wf-mono-inline">
                              · approval:{run.approval_id.slice(0, 8)}
                            </span>
                          ) : null}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="wf-empty-state">
                <Database size={28} strokeWidth={1.5} />
                <p className="wf-empty-title">暂无本体对象类型</p>
                <p className="wf-empty-desc">
                  创建 ObjectType 定义实体模型、OSP 行级归属与 PSP 列级脱敏规则。
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Persistent Run Ledger Sheet Drawer */}
      <Sheet
        side="right"
        className="wf-ledger-sheet"
        open={ledgerDrawer.open}
        onOpenChange={(open) => setLedgerDrawer({ open })}
        title="工作流运行账本"
        description={
          wf.selectedWorkflow
            ? `当前工作流：${wf.selectedWorkflow.name} · 共 ${wf.runs.length} 条持久化运行记录`
            : `共 ${wf.runs.length} 条持久化运行记录`
        }
      >
        <div className="wf-ledger-body">
          <div className="wf-ledger-runs" role="list">
            {wf.runs.length === 0 ? (
              <div className="wf-rail-empty">
                <p className="wf-empty-desc">
                  暂无运行记录，点击「立即运行」触发首次持久化执行。
                </p>
              </div>
            ) : (
              wf.runs.map((run) => {
                const isSelected = wf.selectedRunDetail?.run.id === run.id;
                return (
                  <button
                    key={run.id}
                    type="button"
                    role="listitem"
                    className={`wf-run-row${isSelected ? ' is-selected' : ''}`}
                    onClick={() => void wf.openRunDetail(run.id)}
                  >
                    <div className="wf-run-row-top">
                      <span className={`wf-status-pill is-${run.status}`}>
                        {RUN_STATUS_LABELS[run.status]}
                      </span>
                      <span className="wf-run-time tabular-nums">
                        <Clock size={11} strokeWidth={1.75} />
                        <span>{formatDateTime(run.started_at)}</span>
                      </span>
                    </div>

                    <div className="wf-run-row-meta">
                      <span className="wf-mono-inline">
                        {run.id.slice(0, 8)}
                      </span>
                      <span>{TRIGGER_KIND_LABELS[run.trigger_kind]}</span>
                      {run.waiting_approval_id ? (
                        <span className="wf-approval-badge">
                          <Shield size={10} strokeWidth={2} />
                          <span>
                            审批单 {run.waiting_approval_id.slice(0, 8)}
                          </span>
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {wf.selectedRunDetail ? (
            <div className="wf-checkpoints-section">
              <div className="wf-checkpoints-header">
                <span className="wf-rail-title">节点检查点明细</span>
                <span
                  className={`wf-status-pill is-${wf.selectedRunDetail.run.status}`}
                >
                  {RUN_STATUS_LABELS[wf.selectedRunDetail.run.status]}
                </span>
              </div>

              <div className="wf-checkpoints-list">
                {wf.selectedRunDetail.steps.map((stepRun) => (
                  <article key={stepRun.id} className="wf-checkpoint-card">
                    <div className="wf-checkpoint-top">
                      <div className="wf-step-identity">
                        <span className="wf-step-key">{stepRun.step_key}</span>
                        <span className="wf-step-name">
                          {stepRun.step_name}
                        </span>
                      </div>
                      <span
                        className={`wf-status-pill is-${stepRun.status}`}
                      >
                        {STEP_STATUS_LABELS[stepRun.status]}
                      </span>
                    </div>

                    <div className="wf-checkpoint-meta">
                      <span className="wf-meta-pill">
                        {STEP_KIND_LABELS[stepRun.kind]}
                      </span>
                      <span className="wf-meta-pill tabular-nums">
                        尝试次数: {stepRun.attempt_count}
                      </span>
                      {stepRun.approval_id ? (
                        <span className="wf-approval-badge">
                          <Shield size={11} strokeWidth={2} />
                          <span>approval_id: {stepRun.approval_id}</span>
                        </span>
                      ) : null}
                    </div>

                    {stepRun.error_message ? (
                      <div className="wf-checkpoint-error">
                        {stepRun.error_message}
                      </div>
                    ) : null}

                    <pre className="wf-json-preview selectable">
                      {formatJsonCompact(stepRun.output_json)}
                    </pre>

                    {stepRun.status === 'waiting_approval' ? (
                      <div className="wf-checkpoint-actions">
                        <button
                          type="button"
                          className="wf-btn-secondary"
                          disabled={wfBusy}
                          onClick={() =>
                            void wf.resumeRun(wf.selectedRunDetail!.run.id, {
                              step_run_id: stepRun.id,
                              approved: false,
                              note: '在运行账本中拒绝',
                            })
                          }
                        >
                          拒绝并终止
                        </button>
                        <button
                          type="button"
                          className="wf-btn-primary"
                          disabled={wfBusy}
                          onClick={() =>
                            void wf.resumeRun(wf.selectedRunDetail!.run.id, {
                              step_run_id: stepRun.id,
                              approved: true,
                              note: '在运行账本中批准续跑',
                            })
                          }
                        >
                          {wf.phase === 'resuming' ? '续跑中…' : '批准并断点续跑'}
                        </button>
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </Sheet>

      {/* Create Workflow Dialog */}
      <ModalDialog
        open={modal.kind === 'create_workflow'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建工作流"
        description="编排持久化 DAG 步骤节点，写操作节点自动接入 HITL 审批门控。"
        className="wf-dialog-wide"
        footer={
          modal.kind === 'create_workflow' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-primary"
                disabled={
                  wfBusy || !modal.name.trim() || modal.steps.length === 0
                }
                onClick={() => void handleCreateWorkflowSubmit()}
              >
                {wf.phase === 'saving' ? '创建中…' : '创建工作流'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_workflow' ? (
          <div className="wf-form">
            <div className="wf-form-row">
              <label className="wf-field">
                <span className="wf-label">工作流名称</span>
                <input
                  type="text"
                  className="wf-input"
                  placeholder="例如：客户审批入库流水线"
                  value={modal.name}
                  onChange={(e) => setModal({ ...modal, name: e.target.value })}
                  onKeyDown={(e) =>
                    handleEnterSubmit(e, () => void handleCreateWorkflowSubmit())
                  }
                />
              </label>

              <label className="wf-field">
                <span className="wf-label">触发方式 (trigger_kind)</span>
                <Select
                  ariaLabel="触发方式"
                  value={modal.triggerKind}
                  onChange={(val) =>
                    setModal({
                      ...modal,
                      triggerKind: val as WorkflowTriggerKind,
                    })
                  }
                  options={TRIGGER_KIND_OPTIONS}
                />
              </label>
            </div>

            <label className="wf-field">
              <span className="wf-label">描述（可选）</span>
              <input
                type="text"
                className="wf-input"
                placeholder="说明该工作流的业务目标与输入输出约定"
                value={modal.description}
                onChange={(e) =>
                  setModal({ ...modal, description: e.target.value })
                }
              />
            </label>

            <div className="wf-steps-editor">
              <div className="wf-steps-editor-header">
                <span className="wf-label">
                  DAG 步骤编排（<span className="tabular-nums">{modal.steps.length}</span> 步）
                </span>
                <button
                  type="button"
                  className="wf-btn-secondary"
                  onClick={addStepDraft}
                >
                  <Plus size={13} strokeWidth={2} />
                  <span>添加节点</span>
                </button>
              </div>

              {modal.steps.map((step, index) => (
                <div key={index} className="wf-step-draft-card">
                  <div className="wf-step-draft-header">
                    <span className="wf-step-index tabular-nums">
                      #{index + 1}
                    </span>
                    <div className="wf-step-draft-tools">
                      <button
                        type="button"
                        className="wf-mini-btn"
                        aria-label="上移节点"
                        disabled={index === 0}
                        onClick={() => moveStepDraft(index, -1)}
                      >
                        <ArrowUp size={12} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="wf-mini-btn"
                        aria-label="下移节点"
                        disabled={index === modal.steps.length - 1}
                        onClick={() => moveStepDraft(index, 1)}
                      >
                        <ArrowDown size={12} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="wf-mini-btn"
                        aria-label="移除节点"
                        disabled={modal.steps.length <= 1}
                        onClick={() => removeStepDraft(index)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>

                  <div className="wf-form-row">
                    <label className="wf-field">
                      <span className="wf-label">step_key</span>
                      <input
                        type="text"
                        className="wf-input wf-mono-input"
                        value={step.step_key}
                        onChange={(e) =>
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            step_key: e.target.value,
                          }))
                        }
                      />
                    </label>

                    <label className="wf-field">
                      <span className="wf-label">节点名称</span>
                      <input
                        type="text"
                        className="wf-input"
                        value={step.name}
                        onChange={(e) =>
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            name: e.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>

                  <div className="wf-form-row">
                    <label className="wf-field">
                      <span className="wf-label">节点类型</span>
                      <Select
                        ariaLabel={`节点 ${index + 1} 类型`}
                        value={step.kind}
                        onChange={(val) => {
                          const nextKind = val as WorkflowStepKind;
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            kind: nextKind,
                            requires_approval:
                              nextKind === 'write_action'
                                ? true
                                : prev.requires_approval,
                          }));
                        }}
                        options={STEP_KIND_OPTIONS}
                      />
                    </label>

                    <label className="wf-field">
                      <span className="wf-label">depends_on（逗号分隔）</span>
                      <input
                        type="text"
                        className="wf-input wf-mono-input"
                        placeholder="step_1"
                        value={step.dependsOnText}
                        onChange={(e) =>
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            dependsOnText: e.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>

                  <label className="wf-field">
                    <span className="wf-label">config_json</span>
                    <input
                      type="text"
                      className="wf-input wf-mono-input"
                      value={step.configText}
                      onChange={(e) =>
                        updateStepDraft(index, (prev) => ({
                          ...prev,
                          configText: e.target.value,
                        }))
                      }
                    />
                  </label>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </ModalDialog>

      {/* Delete Workflow Confirmation Dialog */}
      <ModalDialog
        open={modal.kind === 'delete_workflow'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="确认删除工作流"
        description={
          modal.kind === 'delete_workflow'
            ? `确定要永久删除工作流「${modal.workflowName}」吗？关联的历史运行记录也会被清理。`
            : undefined
        }
        footer={
          modal.kind === 'delete_workflow' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-danger"
                disabled={wfBusy}
                onClick={() => void handleConfirmDeleteWorkflow()}
              >
                <Trash2 size={14} strokeWidth={1.75} />
                <span>确认删除</span>
              </button>
            </div>
          ) : null
        }
      >
        <p className="wf-confirm-note">此操作不可撤销，请确认后再继续。</p>
      </ModalDialog>

      {/* Create Ontology ObjectType Dialog */}
      <ModalDialog
        open={modal.kind === 'create_object_type'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建本体对象类型"
        description="配置对象属性、OSP 行级访问策略与 PSP 列级脱敏规则。"
        className="wf-dialog-wide"
        footer={
          modal.kind === 'create_object_type' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-primary"
                disabled={
                  ontoBusy ||
                  !modal.apiName.trim() ||
                  !modal.displayName.trim()
                }
                onClick={() => void handleCreateObjectTypeSubmit()}
              >
                {onto.phase === 'saving' ? '创建中…' : '创建对象类型'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_object_type' ? (
          <div className="wf-form">
            <div className="wf-form-row">
              <label className="wf-field">
                <span className="wf-label">API 标识 (api_name)</span>
                <input
                  type="text"
                  className="wf-input wf-mono-input"
                  placeholder="customer_account"
                  value={modal.apiName}
                  onChange={(e) =>
                    setModal({ ...modal, apiName: e.target.value })
                  }
                  onKeyDown={(e) =>
                    handleEnterSubmit(
                      e,
                      () => void handleCreateObjectTypeSubmit(),
                    )
                  }
                />
              </label>

              <label className="wf-field">
                <span className="wf-label">显示名称</span>
                <input
                  type="text"
                  className="wf-input"
                  placeholder="客户主数据"
                  value={modal.displayName}
                  onChange={(e) =>
                    setModal({ ...modal, displayName: e.target.value })
                  }
                />
              </label>
            </div>

            <div className="wf-form-row">
              <label className="wf-field">
                <span className="wf-label">OSP 允许角色（逗号分隔）</span>
                <input
                  type="text"
                  className="wf-input wf-mono-input"
                  value={modal.ospAllowedRolesText}
                  onChange={(e) =>
                    setModal({
                      ...modal,
                      ospAllowedRolesText: e.target.value,
                    })
                  }
                />
              </label>

              <label className="wf-field">
                <span className="wf-label">OSP 仅本人可见角色</span>
                <input
                  type="text"
                  className="wf-input wf-mono-input"
                  value={modal.ospOwnerRolesText}
                  onChange={(e) =>
                    setModal({ ...modal, ospOwnerRolesText: e.target.value })
                  }
                />
              </label>
            </div>

            <div className="wf-steps-editor">
              <div className="wf-steps-editor-header">
                <span className="wf-label">属性与 PSP 脱敏策略</span>
                <button
                  type="button"
                  className="wf-btn-secondary"
                  onClick={() =>
                    setModal({
                      ...modal,
                      properties: [
                        ...modal.properties,
                        {
                          key: `field_${modal.properties.length + 1}`,
                          name: `属性 ${modal.properties.length + 1}`,
                          prop_type: 'string',
                          required: false,
                          pspEnabled: false,
                          pspAllowedRolesText: 'owner, admin',
                          pspMaskKind: 'redact',
                          pspMaskReplacement: '***',
                        },
                      ],
                    })
                  }
                >
                  <Plus size={13} strokeWidth={2} />
                  <span>添加属性</span>
                </button>
              </div>

              {modal.properties.map((prop, index) => (
                <div key={index} className="wf-step-draft-card">
                  <div className="wf-form-row">
                    <label className="wf-field">
                      <span className="wf-label">字段 key</span>
                      <input
                        type="text"
                        className="wf-input wf-mono-input"
                        value={prop.key}
                        onChange={(e) =>
                          updatePropertyDraft(index, (prev) => ({
                            ...prev,
                            key: e.target.value,
                          }))
                        }
                      />
                    </label>
                    <label className="wf-field">
                      <span className="wf-label">字段名称</span>
                      <input
                        type="text"
                        className="wf-input"
                        value={prop.name}
                        onChange={(e) =>
                          updatePropertyDraft(index, (prev) => ({
                            ...prev,
                            name: e.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>

                  <div className="wf-form-row">
                    <label className="wf-field">
                      <span className="wf-label">数据类型</span>
                      <Select
                        ariaLabel={`属性 ${index + 1} 类型`}
                        value={prop.prop_type}
                        onChange={(val) =>
                          updatePropertyDraft(index, (prev) => ({
                            ...prev,
                            prop_type: val,
                          }))
                        }
                        options={PROP_TYPE_OPTIONS}
                      />
                    </label>

                    <div className="wf-field">
                      <span className="wf-label">启用 PSP 列级保护</span>
                      <div className="wf-switch-inline">
                        <BaseSwitch
                          ariaLabel={`为 ${prop.key} 启用 PSP`}
                          checked={prop.pspEnabled}
                          onCheckedChange={(checked) =>
                            updatePropertyDraft(index, (prev) => ({
                              ...prev,
                              pspEnabled: checked,
                            }))
                          }
                        />
                        <span className="wf-switch-hint">
                          {prop.pspEnabled
                            ? PSP_MASK_LABELS[prop.pspMaskKind]
                            : '不脱敏'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {prop.pspEnabled ? (
                    <div className="wf-form-row">
                      <label className="wf-field">
                        <span className="wf-label">PSP 掩码方式</span>
                        <Select
                          ariaLabel={`属性 ${index + 1} PSP 掩码方式`}
                          value={prop.pspMaskKind}
                          onChange={(val) =>
                            updatePropertyDraft(index, (prev) => ({
                              ...prev,
                              pspMaskKind: val as OntologyPspMaskKind,
                            }))
                          }
                          options={PSP_MASK_OPTIONS}
                        />
                      </label>
                      <label className="wf-field">
                        <span className="wf-label">允许明文查看角色</span>
                        <input
                          type="text"
                          className="wf-input wf-mono-input"
                          value={prop.pspAllowedRolesText}
                          onChange={(e) =>
                            updatePropertyDraft(index, (prev) => ({
                              ...prev,
                              pspAllowedRolesText: e.target.value,
                            }))
                          }
                        />
                      </label>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </ModalDialog>

      {/* Create Ontology Object Dialog */}
      <ModalDialog
        open={modal.kind === 'create_object'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建本体对象实例"
        description={
          onto.selectedType
            ? `所属对象类型：${onto.selectedType.display_name} (${onto.selectedType.api_name})`
            : undefined
        }
        footer={
          modal.kind === 'create_object' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-primary"
                disabled={ontoBusy || !modal.title.trim()}
                onClick={() => void handleCreateObjectSubmit()}
              >
                {onto.phase === 'saving' ? '创建中…' : '创建对象'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_object' ? (
          <div className="wf-form">
            <div className="wf-form-row">
              <label className="wf-field">
                <span className="wf-label">对象标题</span>
                <input
                  type="text"
                  className="wf-input"
                  placeholder="例如：华东重点客户 A"
                  value={modal.title}
                  onChange={(e) =>
                    setModal({ ...modal, title: e.target.value })
                  }
                  onKeyDown={(e) =>
                    handleEnterSubmit(e, () => void handleCreateObjectSubmit())
                  }
                />
              </label>

              <label className="wf-field">
                <span className="wf-label">外部键（可选）</span>
                <input
                  type="text"
                  className="wf-input wf-mono-input"
                  placeholder="CUST-001"
                  value={modal.externalKey}
                  onChange={(e) =>
                    setModal({ ...modal, externalKey: e.target.value })
                  }
                />
              </label>
            </div>

            <label className="wf-field">
              <span className="wf-label">属性 JSON</span>
              <textarea
                className="wf-textarea wf-mono-input"
                value={modal.propertiesJsonText}
                onChange={(e) =>
                  setModal({ ...modal, propertiesJsonText: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Execute Kinetic Ontology Action Dialog */}
      <ModalDialog
        open={modal.kind === 'execute_action'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title={
          modal.kind === 'execute_action'
            ? `执行本体操作：${modal.actionDisplayName}`
            : '执行本体操作'
        }
        description={
          modal.kind === 'execute_action'
            ? `目标对象：${modal.targetObjectTitle}`
            : undefined
        }
        footer={
          modal.kind === 'execute_action' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-primary"
                disabled={ontoBusy}
                onClick={() => void handleExecuteActionSubmit()}
              >
                {onto.phase === 'executing' ? '执行中…' : '确认执行'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'execute_action' ? (
          <div className="wf-form">
            <label className="wf-field">
              <span className="wf-label">操作参数 JSON</span>
              <textarea
                className="wf-textarea wf-mono-input"
                value={modal.paramsJsonText}
                onChange={(e) =>
                  setModal({ ...modal, paramsJsonText: e.target.value })
                }
              />
            </label>

            <label className="wf-field">
              <span className="wf-label">备注（可选）</span>
              <input
                type="text"
                className="wf-input"
                placeholder="填写审批或审计备注"
                value={modal.note}
                onChange={(e) => setModal({ ...modal, note: e.target.value })}
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleExecuteActionSubmit())
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>
    </PageFrame>
  );
}
