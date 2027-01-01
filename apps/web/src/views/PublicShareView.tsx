import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  FileText,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Table2,
} from 'lucide-react';
import {
  ApiRequestError,
  apiClient,
  humanizeApiError,
} from '../api/client';
import type {
  PublicShareContent,
  PublicSharedTable,
  TableFieldView,
} from '../api/types';
import { MarkdownText } from './chat/MarkdownText';
import './public-share-view.css';

export interface PublicShareViewProps {
  token: string;
}

type PublicShareViewState =
  | { status: 'loading' }
  | {
      status: 'passcode_required';
      errorMessage: string | null;
      unlocking: boolean;
    }
  | { status: 'not_found' }
  | { status: 'error'; message: string }
  | { status: 'ready'; content: PublicShareContent };

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '永不过期';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return value.toLocaleString('zh-CN');
  if (Array.isArray(value)) {
    return value.map((item) => String(item)).join(', ');
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

type ResolvedTableField = Pick<TableFieldView, 'key' | 'name'> & {
  id?: string;
  field_type?: TableFieldView['field_type'];
};

function resolveTableFields(
  table: PublicSharedTable,
): ResolvedTableField[] {
  if (table.fields.length > 0) {
    return table.fields;
  }
  const firstRecord = table.records[0];
  if (!firstRecord) return [];
  return Object.keys(firstRecord.data).map((key) => ({
    key,
    name: key,
  }));
}

export function PublicShareView({ token }: PublicShareViewProps) {
  const [viewState, setViewState] = useState<PublicShareViewState>({
    status: 'loading',
  });
  const [passcode, setPasscode] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const isComposingRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setViewState({ status: 'loading' });

    apiClient
      .accessPublicShare(token, undefined, controller.signal)
      .then((content) => {
        if (!controller.signal.aborted) {
          setViewState({ status: 'ready', content });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiRequestError) {
          if (err.status === 403) {
            setViewState({
              status: 'passcode_required',
              errorMessage: null,
              unlocking: false,
            });
            return;
          }
          if (err.status === 404) {
            setViewState({ status: 'not_found' });
            return;
          }
        }
        setViewState({
          status: 'error',
          message: humanizeApiError(err),
        });
      });

    return () => controller.abort();
  }, [token, reloadTick]);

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

  const handleUnlock = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      isComposingRef.current ||
      viewState.status !== 'passcode_required' ||
      viewState.unlocking
    ) {
      return;
    }

    const trimmed = passcode.trim();
    if (!trimmed) {
      setViewState({
        status: 'passcode_required',
        errorMessage: '请输入提取码后再试。',
        unlocking: false,
      });
      return;
    }

    setViewState({
      status: 'passcode_required',
      errorMessage: null,
      unlocking: true,
    });

    try {
      const content = await apiClient.accessPublicShare(token, trimmed);
      setViewState({ status: 'ready', content });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.status === 403) {
          setViewState({
            status: 'passcode_required',
            errorMessage: '提取码不正确，请核对后重试。',
            unlocking: false,
          });
          return;
        }
        if (err.status === 404) {
          setViewState({ status: 'not_found' });
          return;
        }
      }
      setViewState({
        status: 'passcode_required',
        errorMessage: humanizeApiError(err),
        unlocking: false,
      });
    }
  };

  if (viewState.status === 'loading') {
    return (
      <div className="public-share-viewport">
        <div className="public-share-state-card" role="status" aria-live="polite">
          <Loader2
            size={20}
            strokeWidth={1.75}
            className="public-share-spinner"
          />
          <p className="public-share-state-desc">正在读取分享内容…</p>
        </div>
      </div>
    );
  }

  if (viewState.status === 'not_found') {
    return (
      <div className="public-share-viewport">
        <main className="public-share-state-card" role="alert">
          <div className="public-share-state-icon" aria-hidden="true">
            <AlertCircle size={20} strokeWidth={1.75} />
          </div>
          <h1 className="public-share-state-title">
            此分享链接已过期或被吊销
          </h1>
          <p className="public-share-state-desc">
            链接可能已被创建者手动关闭或超过有效期，请联系分享者获取新链接。
          </p>
        </main>
      </div>
    );
  }

  if (viewState.status === 'error') {
    return (
      <div className="public-share-viewport">
        <main className="public-share-state-card" role="alert">
          <div className="public-share-state-icon" aria-hidden="true">
            <AlertCircle size={20} strokeWidth={1.75} />
          </div>
          <h1 className="public-share-state-title">暂时无法加载分享内容</h1>
          <p className="public-share-state-desc">{viewState.message}</p>
          <button
            type="button"
            className="public-share-btn"
            onClick={() => setReloadTick((prev) => prev + 1)}
          >
            <RefreshCw size={14} strokeWidth={1.75} />
            <span>重新加载</span>
          </button>
        </main>
      </div>
    );
  }

  if (viewState.status === 'passcode_required') {
    return (
      <div className="public-share-viewport">
        <main
          className="public-share-gate-card"
          aria-labelledby="public-share-gate-title"
        >
          <header className="public-share-gate-header">
            <div className="public-share-gate-badge">
              <Lock size={13} strokeWidth={1.75} />
              <span>受保护的只读分享</span>
            </div>
            <h1 id="public-share-gate-title" className="public-share-gate-title">
              输入提取码查看内容
            </h1>
          </header>

          {viewState.errorMessage ? (
            <div className="public-share-banner-error" role="alert">
              <AlertCircle size={15} strokeWidth={1.75} />
              <span>{viewState.errorMessage}</span>
            </div>
          ) : null}

          <form
            className="public-share-gate-form"
            onSubmit={handleUnlock}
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
              <label
                htmlFor="public-share-passcode"
                className="public-share-label"
              >
                提取码
              </label>
              <input
                id="public-share-passcode"
                type="password"
                className="public-share-input"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                placeholder="输入分享者提供的提取码"
                autoComplete="off"
                autoFocus
                disabled={viewState.unlocking}
              />
            </div>

            <button
              type="submit"
              className="public-share-submit"
              disabled={viewState.unlocking || !passcode.trim()}
            >
              {viewState.unlocking ? (
                <>
                  <Loader2
                    size={15}
                    strokeWidth={1.75}
                    className="public-share-spinner"
                  />
                  <span>正在验证…</span>
                </>
              ) : (
                <>
                  <KeyRound size={15} strokeWidth={1.75} />
                  <span>解锁查看</span>
                </>
              )}
            </button>
          </form>
        </main>
      </div>
    );
  }

  const { content } = viewState;
  const isTable = content.resource_kind === 'table';
  const tableFields = isTable ? resolveTableFields(content.table) : [];
  const tableRecords = isTable ? content.table.records : [];
  const displayTitle = isTable
    ? content.title || content.table.name || '未命名分享'
    : content.title || content.document.title || '未命名分享';
  const tableDescription = isTable ? content.table.description : '';
  const documentBody = isTable ? '' : content.document.content;

  return (
    <div className="public-share-viewport">
      <div className="public-share-topbar">
        <div className="public-share-brand">
          <span className="public-share-brand-dot" aria-hidden="true" />
          <span>FDBase 只读分享</span>
        </div>
        <span className="public-share-kind-pill">
          {isTable ? (
            <>
              <Table2 size={12} strokeWidth={1.75} />
              <span>数据表</span>
            </>
          ) : (
            <>
              <FileText size={12} strokeWidth={1.75} />
              <span>知识库文档</span>
            </>
          )}
        </span>
      </div>

      <article className="public-share-paper">
        <header className="public-share-paper-header">
          <h1 className="public-share-title">{displayTitle}</h1>
          {tableDescription ? (
            <p className="public-share-subtitle">{tableDescription}</p>
          ) : null}
          <div className="public-share-meta">
            <span className="tabular-nums">
              有效期：{formatDateTime(content.expires_at)}
            </span>
            {isTable ? (
              <span className="tabular-nums">
                共 {tableRecords.length.toLocaleString('zh-CN')} 条记录
              </span>
            ) : content.document.updated_at ? (
              <span className="tabular-nums">
                更新于：{formatDateTime(content.document.updated_at)}
              </span>
            ) : null}
          </div>
        </header>

        <div className="public-share-body selectable">
          {isTable ? (
            tableFields.length === 0 || tableRecords.length === 0 ? (
              <div className="public-share-empty">
                当前数据表暂无可展示的记录。
              </div>
            ) : (
              <div className="public-share-table-wrap">
                <table className="public-share-table">
                  <thead>
                    <tr>
                      {tableFields.map((field) => (
                        <th key={field.id ?? field.key}>{field.name}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {tableRecords.map((record, rowIdx) => (
                      <tr key={record.id ?? `row-${rowIdx}`}>
                        {tableFields.map((field) => {
                          const isNum = field.field_type === 'number';
                          return (
                            <td
                              key={field.id ?? field.key}
                              className={isNum ? 'is-num tabular-nums' : 'tabular-nums'}
                            >
                              {formatCellValue(record.data[field.key])}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : documentBody.trim().length > 0 ? (
            <MarkdownText
              content={documentBody}
              className="public-share-markdown"
              allowArtifacts={false}
            />
          ) : (
            <div className="public-share-empty">该文档暂无正文内容。</div>
          )}
        </div>
      </article>
    </div>
  );
}
