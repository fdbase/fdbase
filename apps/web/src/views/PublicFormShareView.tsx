import { useMemo, useRef, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardList,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Send,
} from 'lucide-react';
import type { PublicFormFieldView, TableFieldView } from '../api/types';
import { StrongFieldIcon, TableFieldControl } from '../components/tables/TableFieldWidgets';
import { usePublicFormShare } from '../hooks/usePublicFormShare';
import { guardFormImeEnter } from '../lib/ime';
import './public-share-view.css';

export interface PublicFormShareViewProps {
  token: string;
}

function toControlField(field: PublicFormFieldView, idx: number): TableFieldView {
  return {
    id: `pub-${idx}-${field.key}`,
    table_id: 'public',
    org_id: 'public',
    space_id: 'public',
    key: field.key,
    name: field.name,
    field_type: field.field_type,
    required: field.required,
    options_json: field.options_json ?? {},
    position: idx,
    width_px: 180,
    created_at: '',
  };
}

export function PublicFormShareView({ token }: PublicFormShareViewProps) {
  const viewId = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('view_id');
  }, []);

  const {
    state,
    draft,
    passcodeInput,
    setPasscodeInput,
    unlock,
    updateField,
    submit,
    resetForAnother,
    reload,
  } = usePublicFormShare(token, viewId);

  const isComposingRef = useRef(false);

  const handlePasscodeKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === 'Enter' &&
      (isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229)
    ) {
      event.preventDefault();
    }
  };

  if (state.status === 'loading') {
    return (
      <div className="public-share-viewport">
        <div className="public-share-state-card" role="status" aria-live="polite">
          <Loader2 size={20} strokeWidth={1.75} className="public-share-spinner" />
          <p className="public-share-state-desc">正在加载公开表单…</p>
        </div>
      </div>
    );
  }

  if (state.status === 'not_found') {
    return (
      <div className="public-share-viewport">
        <main className="public-share-state-card" role="alert">
          <div className="public-share-state-icon" aria-hidden="true">
            <AlertCircle size={20} strokeWidth={1.75} />
          </div>
          <h1 className="public-share-state-title">此表单链接不可用或已关闭</h1>
          <p className="public-share-state-desc">
            分享链接可能已过期、被吊销，或表单未开启公开收集。
          </p>
        </main>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="public-share-viewport">
        <main className="public-share-state-card" role="alert">
          <div className="public-share-state-icon" aria-hidden="true">
            <AlertCircle size={20} strokeWidth={1.75} />
          </div>
          <h1 className="public-share-state-title">暂时无法加载表单</h1>
          <p className="public-share-state-desc">{state.message}</p>
          <button type="button" className="public-share-btn" onClick={reload}>
            <RefreshCw size={14} strokeWidth={1.75} />
            <span>重新加载</span>
          </button>
        </main>
      </div>
    );
  }

  if (state.status === 'passcode_required') {
    return (
      <div className="public-share-viewport">
        <main className="public-share-gate-card" aria-labelledby="pub-form-gate-title">
          <header className="public-share-gate-header">
            <div className="public-share-gate-badge">
              <Lock size={13} strokeWidth={1.75} />
              <span>受保护的公开表单</span>
            </div>
            <h1 id="pub-form-gate-title" className="public-share-gate-title">
              输入提取码填写表单
            </h1>
          </header>

          {state.errorMessage ? (
            <div className="public-share-banner-error" role="alert">
              <AlertCircle size={15} strokeWidth={1.75} />
              <span>{state.errorMessage}</span>
            </div>
          ) : null}

          <form
            className="public-share-gate-form"
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              void unlock();
            }}
            onKeyDown={handlePasscodeKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            noValidate
          >
            <div className="public-share-field">
              <label htmlFor="pub-form-passcode" className="public-share-label">
                提取码
              </label>
              <input
                id="pub-form-passcode"
                type="password"
                className="public-share-input"
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
                placeholder="输入分享者提供的提取码"
                autoComplete="off"
                autoFocus
                disabled={state.unlocking}
              />
            </div>

            <button
              type="submit"
              className="public-share-submit"
              disabled={state.unlocking || !passcodeInput.trim()}
            >
              {state.unlocking ? (
                <>
                  <Loader2 size={15} strokeWidth={1.75} className="public-share-spinner" />
                  <span>正在验证…</span>
                </>
              ) : (
                <>
                  <KeyRound size={15} strokeWidth={1.75} />
                  <span>解锁表单</span>
                </>
              )}
            </button>
          </form>
        </main>
      </div>
    );
  }

  if (state.status === 'submitted') {
    return (
      <div className="public-share-viewport">
        <main className="public-share-state-card" role="status">
          <div className="public-share-state-icon" aria-hidden="true">
            <CheckCircle2 size={22} strokeWidth={1.8} />
          </div>
          <h1 className="public-share-state-title">
            {state.receipt.success_message || '提交成功'}
          </h1>
          <p className="public-share-state-desc tabular-nums">
            {state.receipt.row_seq != null
              ? `记录编号 #${state.receipt.row_seq} 已保存至「${state.form.table_name}」。`
              : `您的填写内容已保存至「${state.form.table_name}」。`}
          </p>
          <button
            type="button"
            className="public-share-btn"
            onClick={resetForAnother}
          >
            <span>继续填写一份</span>
          </button>
        </main>
      </div>
    );
  }

  const { form, submitting, submitError } = state;
  const title =
    (typeof form.form_config?.title === 'string' && form.form_config.title.trim()) ||
    form.table_name ||
    '公开收集表';
  const description =
    typeof form.form_config?.description === 'string'
      ? form.form_config.description.trim()
      : '';
  const submitLabel =
    (typeof form.form_config?.submit_label === 'string' &&
      form.form_config.submit_label.trim()) ||
    '提交';

  return (
    <div className="public-share-viewport">
      <div className="public-share-topbar">
        <div className="public-share-brand">
          <span className="public-share-brand-dot" aria-hidden="true" />
          <span>FDBase 公开表单</span>
        </div>
        <span className="public-share-kind-pill">
          <ClipboardList size={12} strokeWidth={1.75} />
          <span>{form.table_name}</span>
        </span>
      </div>

      <article className="public-share-paper">
        <header className="public-share-paper-header">
          <h1 className="public-share-title">{title}</h1>
          {description ? (
            <p className="public-share-subtitle">{description}</p>
          ) : null}
        </header>

        <div className="public-share-body">
          {submitError ? (
            <div className="public-share-banner-error" role="alert">
              <AlertCircle size={15} strokeWidth={1.75} />
              <span>{submitError}</span>
            </div>
          ) : null}

          <form
            className="public-share-gate-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            onKeyDown={guardFormImeEnter}
            noValidate
          >
            {form.fields.map((field, idx) => {
              const ctrlField = toControlField(field, idx);
              return (
                <div key={field.key} className="public-share-field">
                  <span className="public-share-label">
                    <StrongFieldIcon field={ctrlField} size={12} />{' '}
                    <span>{field.name}</span>
                    {field.required ? <span> *</span> : null}
                  </span>
                  <TableFieldControl
                    field={ctrlField}
                    value={draft[field.key]}
                    onChange={(val) => updateField(field.key, val)}
                    composingRef={isComposingRef}
                    disabled={submitting}
                    variant="dialog"
                  />
                </div>
              );
            })}

            <button
              type="submit"
              className="public-share-submit"
              disabled={submitting || form.fields.length === 0}
            >
              {submitting ? (
                <>
                  <Loader2 size={15} strokeWidth={1.75} className="public-share-spinner" />
                  <span>提交中…</span>
                </>
              ) : (
                <>
                  <Send size={14} strokeWidth={1.8} />
                  <span>{submitLabel}</span>
                </>
              )}
            </button>
          </form>
        </div>
      </article>
    </div>
  );
}
