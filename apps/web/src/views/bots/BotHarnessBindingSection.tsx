import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Laptop } from 'lucide-react';
import {
  LOCAL_HARNESS_KINDS,
  formatHarnessEngineLabel,
  type BotHarnessStatus,
  type BotSummary,
  type LocalHarnessBinding,
  type LocalHarnessKind,
} from '../../api/bots';
import { isImeComposing } from '../../hooks/botsWorkbenchHelpers';
import { BaseSwitch, Select, type SelectOption } from '../../primitives';

export interface BotHarnessBindingFieldsProps {
  readonly harness: LocalHarnessKind;
  readonly computeNodeId: string;
  readonly workspaceDir: string;
  readonly fallbackToCloud: boolean;
  readonly saving: boolean;
  readonly fieldClassName: string;
  readonly onHarnessChange: (kind: LocalHarnessKind) => void;
  readonly onComputeNodeIdChange: (value: string) => void;
  readonly onWorkspaceDirChange: (value: string) => void;
  readonly onFallbackToCloudChange: (checked: boolean) => void;
  readonly onEnterKey?: () => void;
}

export function BotHarnessBindingFields({
  harness,
  computeNodeId,
  workspaceDir,
  fallbackToCloud,
  saving,
  fieldClassName,
  onHarnessChange,
  onComputeNodeIdChange,
  onWorkspaceDirChange,
  onFallbackToCloudChange,
  onEnterKey,
}: BotHarnessBindingFieldsProps) {
  const localHarnessOptions = useMemo<SelectOption[]>(
    () =>
      LOCAL_HARNESS_KINDS.map((kind) => ({
        value: kind,
        label: kind === 'zeroclaw' ? 'ZeroClaw（推荐默认）' : formatHarnessEngineLabel(kind),
      })),
    [],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && onEnterKey) {
      event.preventDefault();
      onEnterKey();
    }
  };

  return (
    <div className="bots-harness-fields">
      <div className={fieldClassName}>
        <span className="bots-inspector-label">本机执行引擎</span>
        <Select
          ariaLabel="选择本机执行引擎"
          className="bots-engine-select"
          value={harness}
          onChange={(val) => onHarnessChange(val as LocalHarnessKind)}
          options={localHarnessOptions}
          disabled={saving}
        />
      </div>

      <label className={fieldClassName}>
        <span className="bots-inspector-label">算力节点标识</span>
        <input
          type="text"
          className="bots-input"
          value={computeNodeId}
          onChange={(e) => onComputeNodeIdChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="例如：desktop-mac-studio（留空自动匹配在线节点）"
          aria-label="本机算力节点标识"
          disabled={saving}
        />
      </label>

      <label className={fieldClassName}>
        <span className="bots-inspector-label">本机工作区目录</span>
        <input
          type="text"
          className="bots-input"
          value={workspaceDir}
          onChange={(e) => onWorkspaceDirChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="例如：/Users/dev/project（可选，受节点白名单约束）"
          aria-label="本机工作区目录"
          disabled={saving}
        />
      </label>

      <div className="bots-harness-switch-row">
        <span className="bots-harness-hint">节点离线时自动回退云端执行</span>
        <BaseSwitch
          checked={fallbackToCloud}
          ariaLabel="离线回退云端开关"
          onCheckedChange={(checked) => {
            if (!saving) onFallbackToCloudChange(checked);
          }}
        />
      </div>
    </div>
  );
}

export interface BotHarnessBindingCardProps {
  readonly inspectedBot: BotSummary;
  readonly harnessStatus: BotHarnessStatus | null;
  readonly saving: boolean;
  readonly onUpdateHarnessBinding: (
    botId: string,
    binding: LocalHarnessBinding | null,
  ) => Promise<boolean>;
}

export function BotHarnessBindingCard({
  inspectedBot,
  harnessStatus,
  saving,
  onUpdateHarnessBinding,
}: BotHarnessBindingCardProps) {
  const [bindLocalEnabled, setBindLocalEnabled] = useState(false);
  const [localHarnessKind, setLocalHarnessKind] = useState<LocalHarnessKind>('zeroclaw');
  const [computeNodeId, setComputeNodeId] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [fallbackToCloud, setFallbackToCloud] = useState(true);

  useEffect(() => {
    const binding = harnessStatus?.local_harness_binding ?? inspectedBot.local_harness_binding ?? null;
    setBindLocalEnabled(Boolean(binding));
    setLocalHarnessKind(binding?.harness ?? 'zeroclaw');
    setComputeNodeId(binding?.compute_node_id ?? '');
    setWorkspaceDir(binding?.workspace_dir ?? '');
    setFallbackToCloud(binding?.fallback_to_cloud ?? true);
  }, [inspectedBot.id, inspectedBot.local_harness_binding, harnessStatus?.local_harness_binding]);

  const handleSave = async () => {
    if (saving) return;
    const nextBinding: LocalHarnessBinding | null = bindLocalEnabled
      ? {
          harness: localHarnessKind,
          compute_node_id: computeNodeId.trim() || null,
          workspace_dir: workspaceDir.trim() || null,
          fallback_to_cloud: fallbackToCloud,
        }
      : null;
    await onUpdateHarnessBinding(inspectedBot.id, nextBinding);
  };

  return (
    <section className="bots-inspector-card bots-harness-card" aria-label="本机算力绑定">
      <div className="bots-harness-switch-row">
        <div className="bots-harness-title-wrap">
          <Laptop size={14} strokeWidth={1.75} />
          <span className="bots-inspector-section-title">本机算力绑定</span>
        </div>
        <BaseSwitch
          checked={bindLocalEnabled}
          ariaLabel="启用本机算力路由"
          onCheckedChange={(checked) => {
            if (!saving) setBindLocalEnabled(checked);
          }}
        />
      </div>

      {harnessStatus ? (
        <div className="bots-harness-status-line">
          <span
            className={`bots-status-dot ${
              harnessStatus.node_online
                ? 'is-done'
                : harnessStatus.local_harness_binding
                  ? 'is-waiting'
                  : 'is-done'
            }`}
            aria-hidden="true"
          />
          <span className="bots-harness-status-text">
            {harnessStatus.status_message || (harnessStatus.node_online ? '本机算力节点在线' : '当前使用云端执行')}
          </span>
        </div>
      ) : null}

      {bindLocalEnabled ? (
        <BotHarnessBindingFields
          harness={localHarnessKind}
          computeNodeId={computeNodeId}
          workspaceDir={workspaceDir}
          fallbackToCloud={fallbackToCloud}
          saving={saving}
          fieldClassName="bots-inspector-field"
          onHarnessChange={setLocalHarnessKind}
          onComputeNodeIdChange={setComputeNodeId}
          onWorkspaceDirChange={setWorkspaceDir}
          onFallbackToCloudChange={setFallbackToCloud}
          onEnterKey={() => void handleSave()}
        />
      ) : (
        <p className="bots-profile-desc">未绑定本机算力节点，所有调用默认在服务端云端执行。</p>
      )}

      <div className="bots-harness-actions">
        {inspectedBot.local_harness_binding ? (
          <button
            type="button"
            className="bots-ghost-btn"
            disabled={saving}
            onClick={() => void onUpdateHarnessBinding(inspectedBot.id, null)}
          >
            切回纯云端
          </button>
        ) : null}
        <button
          type="button"
          className="bots-primary-btn"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? '保存中…' : '保存绑定'}
        </button>
      </div>
    </section>
  );
}
