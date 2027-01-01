import { Bot, PanelRight, Plus } from 'lucide-react';
import type { ConversationSummary } from '../../api/types';
import { CodyncAvatar } from '../../components/codync-avatar';
import { useSidePaneOptional } from '../../shell/sidepane';
import { STARTER_PROMPTS, type StarterPrompt } from './types';

interface ChatEmptyStateProps {
  readonly activeSpaceName: string;
  readonly startingStarterId: string | null;
  readonly botsAvailable: boolean;
  readonly onLaunchStarter: (starter: StarterPrompt) => void;
  readonly onCreateConversation?: () => void;
  readonly onOpenBots?: () => void;
}

export function ChatEmptyState({
  activeSpaceName,
  startingStarterId,
  botsAvailable,
  onLaunchStarter,
  onCreateConversation,
  onOpenBots,
}: ChatEmptyStateProps) {
  const sidePane = useSidePaneOptional();
  return (
    <div className="chat-canvas chat-canvas-empty">
      <div className="chat-empty-state">
        <CodyncAvatar
          seed={activeSpaceName}
          variant="room"
          size="lg"
          className="chat-empty-avatar"
        />

        <div className="chat-empty-heading">
          <h2 className="chat-empty-title">开始新协作</h2>
        </div>

        <div
          className="chat-starter-grid"
          role="list"
          aria-label="快捷开场模板"
        >
          {STARTER_PROMPTS.map((starter) => {
            const isBusy = startingStarterId === starter.id;
            return (
              <button
                key={starter.id}
                type="button"
                role="listitem"
                className="chat-starter-card"
                disabled={startingStarterId !== null}
                onClick={() => onLaunchStarter(starter)}
              >
                <span className="chat-starter-title">
                  {isBusy ? '正在创建会话…' : starter.title}
                </span>
                <span className="chat-starter-subtitle">{starter.subtitle}</span>
              </button>
            );
          })}
        </div>

        <div className="chat-empty-actions">
          {onCreateConversation ? (
            <button
              type="button"
              className="chat-empty-cta"
              onClick={onCreateConversation}
            >
              <Plus size={15} strokeWidth={2} />
              <span>新建对话</span>
            </button>
          ) : null}
          {botsAvailable && onOpenBots ? (
            <button
              type="button"
              className="chat-empty-secondary"
              onClick={onOpenBots}
            >
              <Bot size={14} strokeWidth={1.75} />
              <span>专职岗位</span>
            </button>
          ) : null}
          {sidePane ? (
            <button
              type="button"
              className="chat-empty-secondary"
              onClick={sidePane.openNewTab}
            >
              <PanelRight size={14} strokeWidth={1.75} />
              <span>打开副屏</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

interface ChatThreadWelcomeProps {
  readonly conversation: ConversationSummary;
  readonly onPickStarter: (prompt: string) => void;
}

export function ChatThreadWelcome({
  conversation,
  onPickStarter,
}: ChatThreadWelcomeProps) {
  return (
    <div className="chat-thread-welcome">
      <CodyncAvatar
        seed={conversation.agent_name || conversation.title || conversation.id}
        variant="bot"
        size="lg"
      />
      <h3 className="chat-thread-welcome-title">
        {conversation.title || '新对话'}
      </h3>
      <div className="chat-welcome-chips">
        {STARTER_PROMPTS.slice(0, 3).map((starter) => (
          <button
            key={starter.id}
            type="button"
            className="chat-welcome-chip"
            onClick={() => onPickStarter(starter.prompt)}
          >
            {starter.title}
          </button>
        ))}
      </div>
    </div>
  );
}
