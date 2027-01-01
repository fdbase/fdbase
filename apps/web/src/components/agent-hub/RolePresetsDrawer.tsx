import { useCallback, useEffect, useState } from 'react';
import { Bot, Cloud, Laptop, MessageSquarePlus, Plus, X } from 'lucide-react';
import {
  createBot,
  formatHarnessEngineLabel,
  listBots,
} from '../../api/bots';
import type { BotSummary } from '../../api/botsTypes';
import { humanizeApiError } from '../../api/client';
import { createConversation } from '../../api/endpoints';
import type { ConversationSummary, SpaceId } from '../../api/types';
import { deriveBotHandle } from '../../hooks/botsWorkbenchHelpers';
import type { CreateBotPayload } from '../../hooks/useBotsWorkbench';
import { CodyncAvatar } from '../codync-avatar';
import { CreateBotDialog } from '../../views/bots/CreateBotDialog';
import './agent-hub.css';

const DEFAULT_ENGINE_OPTIONS = [
  { value: 'zeroclaw', label: '云端 ZeroClaw' },
  { value: 'claude', label: '本机 Claude Code' },
  { value: 'codex', label: '本机 Codex' },
];

export interface RolePresetsDrawerProps {
  readonly open: boolean;
  readonly spaceId: SpaceId | null;
  readonly onClose: () => void;
  readonly onStartConversation: (conv: ConversationSummary) => void;
}

type DrawerPhase = 'idle' | 'loading' | 'create_open' | 'saving_bot';

export function RolePresetsDrawer({
  open,
  spaceId,
  onClose,
  onStartConversation,
}: RolePresetsDrawerProps) {
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [phase, setPhase] = useState<DrawerPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [startingBotId, setStartingBotId] = useState<string | null>(null);

  const loading = phase === 'loading';
  const createOpen = phase === 'create_open' || phase === 'saving_bot';
  const savingBot = phase === 'saving_bot';

  const loadBots = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId) {
        setBots([]);
        return;
      }
      setPhase('loading');
      setError(null);
      try {
        const list = await listBots(spaceId, signal);
        if (!signal?.aborted) setBots(list);
      } catch (err) {
        if (!signal?.aborted) setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) setPhase('idle');
      }
    },
    [spaceId],
  );

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void loadBots(controller.signal);
    return () => controller.abort();
  }, [loadBots, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && !createOpen) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createOpen, onClose, open]);

  if (!open) return null;

  const handleStartRoleChat = async (bot: BotSummary) => {
    if (!spaceId || startingBotId) return;
    setStartingBotId(bot.id);
    setError(null);
    try {
      const created = await createConversation({
        space_id: spaceId,
        title: `${bot.display_name} · 对话`,
        agent_name: bot.display_name,
        model_override: bot.model_hint ?? null,
      });
      onStartConversation(created);
      onClose();
    } catch (err) {
      setError(humanizeApiError(err));
    } finally {
      setStartingBotId(null);
    }
  };

  const handleCreateBot = async (input: CreateBotPayload): Promise<boolean> => {
    if (!spaceId || savingBot) return false;
    setPhase('saving_bot');
    try {
      await createBot(spaceId, {
        handle: deriveBotHandle(input.displayName, input.handle),
        display_name: input.displayName.trim(),
        description: input.description?.trim() || undefined,
        system_prompt: input.systemPrompt?.trim() || undefined,
        model_hint: input.modelHint?.trim() || undefined,
        local_harness_binding: input.localHarnessBinding ?? undefined,
      });
      await loadBots();
      return true;
    } catch (err) {
      setError(humanizeApiError(err));
      setPhase('create_open');
      return false;
    }
  };

  return (
    <>
      <aside className="agent-role-drawer" aria-label="专职岗位预设">
        <header className="agent-role-drawer-header">
          <div className="agent-role-drawer-title-group">
            <Bot size={15} strokeWidth={1.75} aria-hidden="true" />
            <h2 className="agent-role-drawer-title">专职岗位</h2>
          </div>
          <div className="agent-role-drawer-actions">
            <button
              type="button"
              className="agent-hub-icon-btn"
              aria-label="新建专职岗位"
              title="新建专职岗位"
              disabled={!spaceId}
              onClick={() => setPhase('create_open')}
            >
              <Plus size={14} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className="agent-hub-icon-btn"
              aria-label="关闭专职岗位抽屉"
              onClick={onClose}
            >
              <X size={14} strokeWidth={1.75} />
            </button>
          </div>
        </header>

        <p className="agent-role-drawer-hint">
          共享当前空间记忆，按需切入带权限天花板与专属目录预设的对话。
        </p>

        {error ? (
          <div className="agent-hub-inline-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="agent-role-list">
          {loading && bots.length === 0 ? (
            <div className="agent-hub-empty-sub">正在加载专职岗位…</div>
          ) : bots.length === 0 ? (
            <div className="agent-hub-empty">
              <p className="agent-hub-empty-title">暂无专职岗位</p>
              <p className="agent-hub-empty-sub">
                平时直接使用「总管」即可；需要硬权限隔离或固定本机目录时再按需创建。
              </p>
              <button
                type="button"
                className="agent-hub-btn is-primary"
                disabled={!spaceId}
                onClick={() => setPhase('create_open')}
              >
                <Plus size={13} strokeWidth={2} aria-hidden="true" />
                <span>创建专职岗位</span>
              </button>
            </div>
          ) : (
            bots.map((bot) => {
              const localBinding = bot.local_harness_binding;
              const busy = startingBotId === bot.id;
              return (
                <div key={bot.id} className="agent-role-card">
                  <div className="agent-role-card-head">
                    <CodyncAvatar
                      seed={bot.handle || bot.id}
                      size="sm"
                      variant="bot"
                    />
                    <div className="agent-role-card-info">
                      <span className="agent-role-card-name truncate">
                        {bot.display_name}
                      </span>
                      <span className="agent-role-card-handle">@{bot.handle}</span>
                    </div>
                  </div>
                  {bot.description ? (
                    <p className="agent-role-card-desc">{bot.description}</p>
                  ) : null}
                  <div className="agent-role-card-foot">
                    <span className="agent-role-engine-meta">
                      {localBinding ? (
                        <>
                          <Laptop size={12} strokeWidth={1.75} aria-hidden="true" />
                          <span>
                            {formatHarnessEngineLabel(localBinding.harness)}
                          </span>
                        </>
                      ) : (
                        <>
                          <Cloud size={12} strokeWidth={1.75} aria-hidden="true" />
                          <span>
                            {formatHarnessEngineLabel(
                              bot.harness_engine ?? bot.model_hint,
                            )}
                          </span>
                        </>
                      )}
                    </span>
                    <button
                      type="button"
                      className="agent-hub-btn"
                      disabled={busy || !bot.enabled}
                      onClick={() => void handleStartRoleChat(bot)}
                    >
                      <MessageSquarePlus
                        size={12}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <span>{busy ? '打开中…' : '开聊'}</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      <CreateBotDialog
        open={createOpen}
        saving={savingBot}
        engineOptions={DEFAULT_ENGINE_OPTIONS}
        onOpenChange={(nextOpen) => setPhase(nextOpen ? 'create_open' : 'idle')}
        onSubmit={handleCreateBot}
      />
    </>
  );
}
