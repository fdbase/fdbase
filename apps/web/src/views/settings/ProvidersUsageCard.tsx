import { formatNumber } from './settingsFormat';
import type { UsageSummary } from '../../api/types';

export function ProvidersUsageCard({ usage, totalTokens }: { usage: UsageSummary | null; totalTokens: number }) {
  return (
    <>
      <h3 className="settings-section-title">Token 用量统计（近 30 天）</h3>
      <div className="settings-card" data-settings-anchor="providers-usage">
        <div className="settings-stats-grid">
          <div className="settings-stat-cell">
            <span className="settings-stat-label">请求次数</span>
            <span className="settings-stat-value tabular-nums">
              {usage ? formatNumber(usage.total_requests) : '0'}
            </span>
          </div>
          <div className="settings-stat-cell">
            <span className="settings-stat-label">输入 Tokens</span>
            <span className="settings-stat-value tabular-nums">
              {usage ? formatNumber(usage.prompt_tokens) : '0'}
            </span>
          </div>
          <div className="settings-stat-cell">
            <span className="settings-stat-label">输出 Tokens</span>
            <span className="settings-stat-value tabular-nums">
              {usage ? formatNumber(usage.completion_tokens) : '0'}
            </span>
          </div>
          <div className="settings-stat-cell">
            <span className="settings-stat-label">总计 Tokens</span>
            <span className="settings-stat-value tabular-nums">
              {formatNumber(totalTokens)}
            </span>
          </div>
        </div>

        {usage && usage.by_model.length > 0 ? (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th className="is-num">请求数</th>
                  <th className="is-num">输入</th>
                  <th className="is-num">输出</th>
                </tr>
              </thead>
              <tbody>
                {usage.by_model.map((row) => (
                  <tr key={row.model}>
                    <td>
                      <span className="settings-mono-badge">{row.model}</span>
                    </td>
                    <td className="is-num">{formatNumber(row.requests)}</td>
                    <td className="is-num">{formatNumber(row.prompt_tokens)}</td>
                    <td className="is-num">
                      {formatNumber(row.completion_tokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="settings-row">
            <span className="settings-row-sub">
              近 30 天暂无模型调用账本记录。
            </span>
          </div>
        )}
      </div>
    </>
  );
}
