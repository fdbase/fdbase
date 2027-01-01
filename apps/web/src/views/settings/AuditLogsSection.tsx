import { Fragment } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { AUDIT_PAGE_SIZE, useSettingsAudit } from '../../hooks/useSettings';
import { SettingsPageHeader } from './SettingsPageHeader';
import { formatDateTime, formatJsonDetail } from './settingsFormat';

export function AuditLogsSection() {
  const {
    logs,
    offset,
    phase,
    error,
    expandedId,
    hasPrev,
    hasNext,
    loadLogs,
    resolveActor,
    goPrev,
    goNext,
    toggleExpanded,
  } = useSettingsAudit();

  const isLoading = phase === 'loading';

  return (
    <>
      <SettingsPageHeader
        title="审计日志"
        description="按时间倒序查看组织管理员与关键操作的审计追踪记录。"
        actions={
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadLogs(offset)}
            disabled={isLoading}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        }
      />

      {error ? (
        <div className="settings-notice is-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="settings-card" data-settings-anchor="audit-logs">
        {isLoading && logs.length === 0 ? (
          <div className="settings-empty-state">正在加载审计日志…</div>
        ) : logs.length === 0 ? (
          <div className="settings-empty-state">当前页暂无审计日志记录。</div>
        ) : (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>动作</th>
                  <th>目标</th>
                  <th>操作者</th>
                  <th className="is-num">明细</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => {
                  const isExpanded = expandedId === entry.id;
                  return (
                    <Fragment key={entry.id}>
                      <tr>
                        <td className="tabular-nums">
                          {formatDateTime(entry.created_at)}
                        </td>
                        <td>
                          <span className="settings-mono-badge">
                            {entry.action}
                          </span>
                        </td>
                        <td>
                          {entry.target_type}
                          {entry.target_id
                            ? ` · ${
                                entry.target_id.length > 12
                                  ? `${entry.target_id.slice(0, 8)}…`
                                  : entry.target_id
                              }`
                            : ''}
                        </td>
                        <td>{resolveActor(entry.actor_user_id)}</td>
                        <td className="is-num">
                          <button
                            type="button"
                            className="settings-action-btn"
                            onClick={() => toggleExpanded(entry.id)}
                            aria-expanded={isExpanded}
                          >
                            {isExpanded ? (
                              <>
                                <ChevronDown size={13} strokeWidth={1.75} />
                                收起
                              </>
                            ) : (
                              <>
                                <ChevronRight size={13} strokeWidth={1.75} />
                                JSON
                              </>
                            )}
                          </button>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr className="settings-audit-detail-row">
                          <td colSpan={5}>
                            <pre className="settings-json-pre">
                              {formatJsonDetail(entry.detail_json)}
                            </pre>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="settings-pagination">
          <span className="tabular-nums">
            第 {Math.floor(offset / AUDIT_PAGE_SIZE) + 1} 页 · 本页 {logs.length}{' '}
            条
          </span>
          <div className="settings-row-actions">
            <button
              type="button"
              className="settings-action-btn"
              disabled={!hasPrev || isLoading}
              onClick={goPrev}
            >
              上一页
            </button>
            <button
              type="button"
              className="settings-action-btn"
              disabled={!hasNext || isLoading}
              onClick={goNext}
            >
              下一页
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
