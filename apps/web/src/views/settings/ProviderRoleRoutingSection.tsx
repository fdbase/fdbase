import { useMemo, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { ProviderSummary } from '../../api/types';
import type { ModelRoleFormState } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { Select } from '../../primitives';

export interface ProviderRoleRoutingSectionProps {
  isAdmin: boolean;
  providers: readonly ProviderSummary[];
  roleForm: ModelRoleFormState;
  isSaving: boolean;
  isLoading: boolean;
  onFieldChange: (field: keyof ModelRoleFormState, value: string) => void;
  onSave: (event: FormEvent) => void;
}

const ROLE_FIELDS: ReadonlyArray<{
  readonly key: keyof ModelRoleFormState;
  readonly id: string;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    key: 'default',
    id: 'role-model-default',
    label: '默认对话模型',
    hint: '未单独指定模型时的主力推理模型',
  },
  {
    key: 'title',
    id: 'role-model-title',
    label: '标题与轻量辅助',
    hint: '用于会话标题生成与快速摘要',
  },
  {
    key: 'compact',
    id: 'role-model-compact',
    label: '上下文压缩',
    hint: '用于长对话自动与手动压缩整理',
  },
  {
    key: 'subagent',
    id: 'role-model-subagent',
    label: '子任务 / Subagent',
    hint: '用于委派子代理与后台协作任务',
  },
];

export function ProviderRoleRoutingSection({
  isAdmin,
  providers,
  roleForm,
  isSaving,
  isLoading,
  onFieldChange,
  onSave,
}: ProviderRoleRoutingSectionProps) {
  const [disclosure, setDisclosure] = useState<'collapsed' | 'expanded'>(
    'collapsed',
  );
  const expanded = disclosure === 'expanded';

  const baseModelOptions = useMemo(() => {
    const items: Array<{ value: string; label: string }> = [
      { value: '', label: '跟随默认策略（自动）' },
    ];
    const seen = new Set<string>();

    for (const provider of providers) {
      if (!provider.enabled) continue;
      const modelList =
        provider.models.length > 0 ? provider.models : [provider.default_model];
      for (const rawModel of modelList) {
        const model = rawModel.trim();
        if (!model) continue;
        const encoded = `${provider.id}::${model}`;
        if (seen.has(encoded)) continue;
        seen.add(encoded);
        items.push({
          value: encoded,
          label: `${model} · ${provider.name}`,
        });
      }
    }
    return items;
  }, [providers]);

  const configuredCount = useMemo(() => {
    let count = 0;
    if (roleForm.default.trim()) count += 1;
    if (roleForm.title.trim()) count += 1;
    if (roleForm.compact.trim()) count += 1;
    if (roleForm.subagent.trim()) count += 1;
    return count;
  }, [roleForm]);

  const buildOptionsForValue = (currentValue: string) => {
    const trimmed = currentValue.trim();
    if (!trimmed || baseModelOptions.some((opt) => opt.value === trimmed)) {
      return baseModelOptions;
    }
    const sep = trimmed.indexOf('::');
    const displayModel = sep > 0 ? trimmed.slice(sep + 2) : trimmed;
    return [
      ...baseModelOptions,
      {
        value: trimmed,
        label: `${displayModel}（当前配置 · 暂未在启用供应商中）`,
      },
    ];
  };

  return (
    <div
      className="provider-disclosure-card"
      data-settings-anchor="providers-routing"
    >
      <button
        type="button"
        className="provider-disclosure-trigger"
        aria-expanded={expanded}
        onClick={() =>
          setDisclosure((prev) =>
            prev === 'expanded' ? 'collapsed' : 'expanded',
          )
        }
      >
        <span className="provider-disclosure-left">
          {expanded ? (
            <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span className="provider-disclosure-title-wrap">
            <span className="provider-disclosure-title">
              按角色分派模型
            </span>
          </span>
        </span>
        <span className="provider-disclosure-meta tabular-nums">
          {configuredCount > 0
            ? `已自定义 ${configuredCount} 项`
            : '默认跟随主力模型'}
        </span>
      </button>

      {expanded ? (
        <form
          className="provider-disclosure-body"
          onSubmit={(e) => onSave(e)}
          onKeyDown={guardFormImeEnter}
        >
          <p className="provider-role-hint">
            未指定角色跟随默认模型，停用或删除时自动回退。
          </p>

          <div className="settings-form-grid">
            {ROLE_FIELDS.map((field) => {
              const value = roleForm[field.key];
              return (
                <div key={field.key} className="settings-field">
                  <label className="settings-label" htmlFor={field.id}>
                    {field.label}
                  </label>
                  <Select
                    id={field.id}
                    ariaLabel={field.label}
                    value={value}
                    disabled={!isAdmin || isLoading || isSaving}
                    onChange={(nextVal) => onFieldChange(field.key, nextVal)}
                    options={buildOptionsForValue(value)}
                  />
                  <span className="settings-row-sub">{field.hint}</span>
                </div>
              );
            })}
          </div>

          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={isSaving || isLoading}
              >
                {isSaving ? '保存中…' : '保存角色分派'}
              </button>
            </div>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
