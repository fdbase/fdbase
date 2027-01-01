import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, ClipboardList, Globe, Loader2, Save, Send } from 'lucide-react';
import { apiClient, humanizeApiError } from '../../api/client';
import { createTableRecord } from '../../api/endpoints';
import type {
  FormViewConfig,
  SpaceMemberSummary,
  TableFieldView,
  TableSummary,
} from '../../api/types';
import { buildRecordWritePayload, isComputedField } from '../../hooks/tables/tableContract';
import { guardFormImeEnter } from '../../lib/ime';
import { StrongFieldIcon, TableFieldControl } from './TableFieldWidgets';
import { TableFormBuilderPanel } from './TableFormBuilderPanel';

export interface TableFormViewProps {
  table: TableSummary;
  fields: TableFieldView[];
  activeViewId: string | null;
  formConfig: FormViewConfig | null;
  savingViews: boolean;
  spaceMembers: SpaceMemberSummary[];
  memberNameMap: ReadonlyMap<string, string>;
  onSaveFormConfig: (next: FormViewConfig) => Promise<boolean>;
  onRecordCreated: () => Promise<void>;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
}

type FormActionPhase = 'idle' | 'submitting' | 'sharing';

export function TableFormView({
  table,
  fields,
  activeViewId,
  formConfig,
  savingViews,
  spaceMembers,
  memberNameMap,
  onSaveFormConfig,
  onRecordCreated,
  onNotify,
  onError,
}: TableFormViewProps) {
  const editableFields = useMemo(() => fields.filter((f) => !isComputedField(f)), [fields]);

  const makeInitialConfig = (): FormViewConfig => ({
    title: formConfig?.title || `${table.name} 收集表`,
    description: formConfig?.description || table.description || '',
    visible_field_keys:
      formConfig?.visible_field_keys && formConfig.visible_field_keys.length > 0
        ? formConfig.visible_field_keys
        : editableFields.map((f) => f.key),
    required_field_keys: formConfig?.required_field_keys ?? [],
    submit_label: formConfig?.submit_label || '提交表单',
    success_message: formConfig?.success_message || '提交成功，感谢填写！',
    allow_public_submit: Boolean(formConfig?.allow_public_submit),
  });

  const [configDraft, setConfigDraft] = useState<FormViewConfig>(makeInitialConfig);
  const [recordDraft, setRecordDraft] = useState<Record<string, unknown>>({});
  const [actionPhase, setActionPhase] = useState<FormActionPhase>('idle');
  const [shareUrl, setShareUrl] = useState<string>('');
  const [submitBanner, setSubmitBanner] = useState<string | null>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    setConfigDraft({
      title: formConfig?.title || `${table.name} 收集表`,
      description: formConfig?.description || table.description || '',
      visible_field_keys:
        formConfig?.visible_field_keys && formConfig.visible_field_keys.length > 0
          ? formConfig.visible_field_keys
          : editableFields.map((f) => f.key),
      required_field_keys: formConfig?.required_field_keys ?? [],
      submit_label: formConfig?.submit_label || '提交表单',
      success_message: formConfig?.success_message || '提交成功，感谢填写！',
      allow_public_submit: Boolean(formConfig?.allow_public_submit),
    });
  }, [editableFields, formConfig, table.description, table.id, table.name]);

  const visibleKeySet = useMemo(() => new Set(configDraft.visible_field_keys ?? []), [configDraft.visible_field_keys]);
  const requiredKeySet = useMemo(() => new Set(configDraft.required_field_keys ?? []), [configDraft.required_field_keys]);
  const activeFields = useMemo(
    () => editableFields.filter((f) => visibleKeySet.size === 0 || visibleKeySet.has(f.key)),
    [editableFields, visibleKeySet],
  );

  const toggleVisibleField = (key: string) => {
    setConfigDraft((prev) => {
      const current = prev.visible_field_keys ?? editableFields.map((f) => f.key);
      return {
        ...prev,
        visible_field_keys: current.includes(key)
          ? current.filter((k) => k !== key)
          : [...current, key],
      };
    });
  };

  const toggleRequiredField = (key: string) => {
    setConfigDraft((prev) => {
      const current = prev.required_field_keys ?? [];
      return {
        ...prev,
        required_field_keys: current.includes(key)
          ? current.filter((k) => k !== key)
          : [...current, key],
      };
    });
  };

  const handleCreatePublicFormLink = async () => {
    setActionPhase('sharing');
    try {
      const nextCfg: FormViewConfig = { ...configDraft, allow_public_submit: true };
      setConfigDraft(nextCfg);
      const saved = await onSaveFormConfig(nextCfg);
      if (!saved) return;
      const created = await apiClient.createShareLink({
        space_id: table.space_id,
        resource_kind: 'table',
        resource_id: table.id,
        title: nextCfg.title || `${table.name} 表单`,
      });
      const qs = activeViewId ? `?view_id=${encodeURIComponent(activeViewId)}` : '';
      const fullUrl = `${window.location.origin}/share/${encodeURIComponent(created.share_token)}/form${qs}`;
      setShareUrl(fullUrl);
      try {
        await navigator.clipboard.writeText(fullUrl);
        onNotify('已生成公开表单链接并复制到剪贴板');
      } catch {
        onNotify('已生成公开表单链接');
      }
    } catch (err) {
      onError(humanizeApiError(err));
    } finally {
      setActionPhase('idle');
    }
  };

  const handleInternalSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (actionPhase !== 'idle') return;
    setSubmitBanner(null);

    for (const f of activeFields) {
      const isReq = f.required || requiredKeySet.has(f.key);
      const val = recordDraft[f.key];
      const empty = val === undefined || val === null || val === '' || (Array.isArray(val) && val.length === 0);
      if (isReq && empty) {
        onError(`请填写必填字段「${f.name}」`);
        return;
      }
    }

    const built = buildRecordWritePayload(activeFields, recordDraft, { omitNull: true });
    if (!built.ok) {
      onError(built.error);
      return;
    }

    setActionPhase('submitting');
    try {
      await createTableRecord(table.id, { data: built.data });
      setRecordDraft({});
      setSubmitBanner(configDraft.success_message || '提交成功！');
      await onRecordCreated();
    } catch (err) {
      onError(humanizeApiError(err));
    } finally {
      setActionPhase('idle');
    }
  };

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <ClipboardList size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-subbar-label">表单收集视图</span>
          <span className="tmv-subbar-hint">配置字段并支持内部直填或匿名公开链接收集</span>
        </div>

        <div className="tmv-subbar-left">
          <button
            type="button"
            className="tables-btn-secondary"
            disabled={savingViews}
            onClick={() => void onSaveFormConfig(configDraft)}
          >
            <Save size={12} strokeWidth={1.8} />
            <span>{savingViews ? '保存中…' : '保存表单配置'}</span>
          </button>
          <button
            type="button"
            className="tables-btn-primary"
            disabled={actionPhase === 'sharing' || savingViews}
            onClick={() => void handleCreatePublicFormLink()}
          >
            {actionPhase === 'sharing' ? <Loader2 size={12} strokeWidth={1.9} className="tfc-spin" /> : <Globe size={12} strokeWidth={1.8} />}
            <span>生成公开表单链接</span>
          </button>
        </div>
      </div>

      <div className="tmv-scroll tfv-form-scroll">
        <div className="tfv-form-layout">
          <TableFormBuilderPanel
            configDraft={configDraft}
            editableFields={editableFields}
            visibleKeySet={visibleKeySet}
            requiredKeySet={requiredKeySet}
            shareUrl={shareUrl}
            onUpdateConfig={(patch) => setConfigDraft((p) => ({ ...p, ...patch }))}
            onToggleVisibleField={toggleVisibleField}
            onToggleRequiredField={toggleRequiredField}
            onCopyShareUrl={() => {
              void navigator.clipboard.writeText(shareUrl).then(() => onNotify('已复制公开表单链接'));
            }}
          />

          <section className="tfv-form-paper" aria-label="表单预览与填写">
            <header className="tfv-form-paper-head">
              <h2 className="tfv-form-paper-title">{configDraft.title || table.name}</h2>
              {configDraft.description ? <p className="tfv-form-paper-desc">{configDraft.description}</p> : null}
            </header>

            {submitBanner ? (
              <div className="tfv-form-success" role="status">
                <Check size={14} strokeWidth={2.2} />
                <span>{submitBanner}</span>
              </div>
            ) : null}

            <form
              className="tfv-form-fields"
              onSubmit={(e) => void handleInternalSubmit(e)}
              onKeyDown={guardFormImeEnter}
            >
              {activeFields.map((field) => {
                const isReq = field.required || requiredKeySet.has(field.key);
                return (
                  <div key={field.id} className="tables-dialog-field-group">
                    <span className="tables-dialog-field-label">
                      <StrongFieldIcon field={field} />
                      <span>{field.name}</span>
                      {isReq ? <span className="tables-th-required">*</span> : null}
                    </span>
                    <TableFieldControl
                      field={field}
                      value={recordDraft[field.key]}
                      onChange={(nextVal) => setRecordDraft((p) => ({ ...p, [field.key]: nextVal }))}
                      composingRef={composingRef}
                      disabled={actionPhase === 'submitting'}
                      variant="dialog"
                      spaceId={table.space_id}
                      spaceMembers={spaceMembers}
                      memberNameMap={memberNameMap}
                    />
                  </div>
                );
              })}

              <div className="tfv-form-submit-row">
                <button
                  type="submit"
                  className="tables-btn-primary"
                  disabled={actionPhase === 'submitting' || activeFields.length === 0}
                >
                  {actionPhase === 'submitting' ? <Loader2 size={13} strokeWidth={2} className="tfc-spin" /> : <Send size={13} strokeWidth={1.9} />}
                  <span>{actionPhase === 'submitting' ? '提交中…' : configDraft.submit_label || '提交表单'}</span>
                </button>
              </div>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
