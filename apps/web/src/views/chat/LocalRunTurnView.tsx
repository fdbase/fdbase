import { Check, ShieldAlert } from 'lucide-react';
import { CodyncAvatar } from '../../components/codync-avatar';
import { DiffPatchArtifactCard } from '../../components/DiffPatchArtifactCard';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';
import {
  basenamePath,
  type LocalRunPermissionItem,
  type LocalRunTurn,
} from '../chat-local-harness';
import { MarkdownText } from './MarkdownText';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolGroupBlock } from './ToolGroupBlock';
import {
  formatMessageTime,
  type DiffDecisionStatus,
  type SplitPaneArtifact,
} from './types';

export interface LocalRunTurnViewProps {
  readonly turn: LocalRunTurn;
  readonly diffDecisions: Readonly<Record<string, DiffDecisionStatus>>;
  readonly onRespondPermission: (
    runId: string,
    permission: LocalRunPermissionItem,
    decision: 'allow_once' | 'deny',
  ) => void;
  readonly onArtifactAction: (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => void;
  readonly onOpenFdbUri: (uri: string, label?: string) => void;
  readonly onOpenSplitPane: (artifact: SplitPaneArtifact) => void;
}

export function LocalRunTurnView({
  turn,
  diffDecisions,
  onRespondPermission,
  onArtifactAction,
  onOpenFdbUri,
  onOpenSplitPane,
}: LocalRunTurnViewProps) {
  return (
    <div className="chat-turn-group">
      <article className="chat-row is-user">
        <div className="chat-meta is-user-meta">
          <span className="chat-meta-time tabular-nums">
            {formatMessageTime(turn.createdAt)}
          </span>
        </div>
        <div className="chat-bubble is-user">
          <p className="chat-text">{turn.prompt}</p>
        </div>
      </article>

      <article className="chat-row is-agent">
        <div className="chat-meta is-agent-meta">
          <CodyncAvatar seed={turn.engineId} size="sm" variant="bot" />
          <span className="chat-meta-author">{turn.engineLabel}</span>
          <span className="chat-meta-tag">本机</span>
          {turn.cwd ? (
            <span className="chat-meta-tag" title={turn.cwd}>
              {basenamePath(turn.cwd)}
            </span>
          ) : null}
          <span className="chat-meta-time tabular-nums">
            {formatMessageTime(turn.createdAt)}
          </span>
          {turn.status === 'cancelled' ? (
            <span className="chat-meta-tag">已停止</span>
          ) : null}
          {turn.status === 'failed' ? (
            <span className="chat-meta-tag is-failed">失败</span>
          ) : null}
        </div>

        <div className="chat-bubble is-agent">
          {turn.fallbackNotice ? (
            <div className="chat-local-fallback-notice" role="status">
              <span className="chat-approval-dot" aria-hidden="true" />
              <span>{turn.fallbackNotice}</span>
            </div>
          ) : null}

          {turn.thinking ? (
            <ReasoningBlock
              content={turn.thinking}
              isStreaming={turn.status === 'streaming' && !turn.content}
            />
          ) : null}

          {turn.toolSteps.length > 0 ? (
            <ToolGroupBlock
              steps={turn.toolSteps}
              isStreaming={turn.status === 'streaming'}
            />
          ) : null}

          {turn.content ? (
            <MarkdownText
              content={turn.content}
              isStreaming={turn.status === 'streaming'}
              onArtifactAction={onArtifactAction}
              onOpenFdbUri={onOpenFdbUri}
              onPreviewDiff={(payload) =>
                onOpenSplitPane({
                  kind: 'diff',
                  id: `${turn.runId}-md-${payload.path}`,
                  path: payload.path,
                  diff: payload.diff,
                  language: payload.language,
                })
              }
            />
          ) : turn.status === 'streaming' &&
            turn.toolSteps.length === 0 &&
            !turn.thinking ? (
            <span className="chat-streaming-indicator" aria-label="正在执行">
              <span className="chat-streaming-dot" />
              <span className="chat-streaming-dot" />
              <span className="chat-streaming-dot" />
            </span>
          ) : null}

          {turn.diffPatches.map((patch) => {
            const diffId = `${turn.runId}-${patch.id}`;
            const decision = diffDecisions[diffId];
            return (
              <DiffPatchArtifactCard
                key={patch.id}
                path={patch.path}
                diff={patch.diff}
                worktreeId={patch.worktreeId}
                language={patch.language}
                decisionStatus={decision}
                onOpenPreview={() =>
                  onOpenSplitPane({
                    kind: 'diff',
                    id: diffId,
                    path: patch.path,
                    diff: patch.diff,
                    worktreeId: patch.worktreeId,
                    language: patch.language,
                  })
                }
              />
            );
          })}

          {turn.permissions.map((perm) => {
            const isPending =
              perm.status === 'pending' || perm.status === 'submitting';
            if (!isPending) {
              const settledTone =
                perm.status === 'allowed' ? 'is-approved' : 'is-rejected';
              return (
                <div
                  key={perm.requestId}
                  className={`chat-inline-approval is-settled ${settledTone}`}
                  role="region"
                  aria-label={`操作确认结果：${perm.title}`}
                >
                  <span className="chat-inline-approval-badge">
                    <span className="chat-approval-dot" aria-hidden="true" />
                    <span>{perm.status === 'allowed' ? '已允许' : '已拒绝'}</span>
                  </span>
                  <span className="chat-inline-approval-settled-title truncate">
                    {perm.title}
                  </span>
                </div>
              );
            }
            return (
              <div
                key={perm.requestId}
                className="chat-inline-approval is-pending"
                role="region"
                aria-label={`本机操作确认：${perm.title}`}
              >
                <div className="chat-inline-approval-head">
                  <span className="chat-inline-approval-badge">
                    <span className="chat-approval-dot" aria-hidden="true" />
                    <span>等待确认</span>
                  </span>
                  <span className="chat-risk-pill">{perm.toolName}</span>
                </div>

                <div className="chat-inline-approval-title">{perm.title}</div>
                {perm.description ? (
                  <div className="chat-inline-approval-well">
                    {perm.description}
                  </div>
                ) : null}
                {perm.inputPreview ? (
                  <pre className="chat-local-perm-pre">{perm.inputPreview}</pre>
                ) : null}
                {perm.error ? (
                  <div className="chat-inline-error" role="alert">
                    {perm.error}
                  </div>
                ) : null}

                <div className="chat-inline-approval-footer">
                  <div className="chat-inline-approval-actions">
                    <button
                      type="button"
                      className="chat-approval-btn-reject"
                      disabled={perm.status === 'submitting'}
                      onClick={() =>
                        onRespondPermission(turn.runId, perm, 'deny')
                      }
                    >
                      拒绝
                    </button>
                    <button
                      type="button"
                      className="chat-approval-btn-approve"
                      disabled={perm.status === 'submitting'}
                      onClick={() =>
                        onRespondPermission(turn.runId, perm, 'allow_once')
                      }
                    >
                      <Check size={13} strokeWidth={2} />
                      <span>
                        {perm.status === 'submitting' ? '处理中…' : '允许本次'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          {turn.errorMessage ? (
            <div className="composer-error-bar" role="alert">
              <ShieldAlert size={13} strokeWidth={1.75} />
              <span>{turn.errorMessage}</span>
            </div>
          ) : null}
        </div>
      </article>
    </div>
  );
}
