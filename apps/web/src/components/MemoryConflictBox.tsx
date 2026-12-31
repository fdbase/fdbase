import { AlertTriangle } from 'lucide-react';
import type {
  MemoryConflictBody,
  MemoryTier,
  MemoryUpdateRequest,
} from '../api/types';

export interface MemoryConflictBoxProps {
  draft: MemoryUpdateRequest;
  body: MemoryConflictBody;
  busy: boolean;
  onAdoptServer: () => void;
  onForceSave: () => void;
}

function formatTierLabel(tier?: MemoryTier): string {
  return tier === 'hot_index' ? '热层索引' : '冷层主题';
}

export function MemoryConflictBox({
  draft,
  body,
  busy,
  onAdoptServer,
  onForceSave,
}: MemoryConflictBoxProps) {
  const draftContent = draft.content ?? body.latest.content;
  const draftTier = draft.tier ?? body.latest.tier;
  const draftTopic = draft.topic_path ?? body.latest.topic_path;

  return (
    <section
      className="mem-conflict-box"
      role="alert"
      aria-label="记忆版本冲突对比"
    >
      <div className="mem-conflict-head">
        <AlertTriangle
          size={14}
          strokeWidth={1.85}
          className="mem-conflict-icon"
          aria-hidden="true"
        />
        <span className="mem-conflict-title">
          检测到并发修改冲突（草稿基于 v{body.expected_rev}，服务端最新 v
          {body.current_rev}）
        </span>
      </div>

      <div className="mem-conflict-grid">
        <div className="mem-conflict-pane">
          <div className="mem-conflict-pane-head">
            <span className="mem-conflict-pane-title">你的草稿</span>
            <span className="mem-conflict-pane-meta">
              {formatTierLabel(draftTier)}
              {draftTopic ? ` · ${draftTopic}` : ''}
            </span>
          </div>
          <p className="mem-conflict-body">{draftContent}</p>
        </div>

        <div className="mem-conflict-pane">
          <div className="mem-conflict-pane-head">
            <span className="mem-conflict-pane-title tabular-nums">
              服务端最新 v{body.current_rev}
            </span>
            <span className="mem-conflict-pane-meta">
              {formatTierLabel(body.latest.tier)}
              {body.latest.topic_path ? ` · ${body.latest.topic_path}` : ''}
            </span>
          </div>
          <p className="mem-conflict-body">{body.latest.content}</p>
        </div>
      </div>

      <div className="mem-conflict-actions">
        <button
          type="button"
          className="mem-ghost-btn tone-focus"
          disabled={busy}
          onClick={onAdoptServer}
        >
          采纳服务端版本
        </button>
        <button
          type="button"
          className="mem-primary-btn tone-focus"
          disabled={busy}
          onClick={onForceSave}
        >
          {busy ? '覆盖保存中…' : '用我的覆盖保存'}
        </button>
      </div>
    </section>
  );
}
