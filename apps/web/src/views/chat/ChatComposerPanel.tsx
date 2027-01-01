import { useRef, type ChangeEvent, type ClipboardEvent, type CompositionEvent, type KeyboardEvent, type RefObject } from 'react';
import {
  AtSign, Check, FolderOpen, FolderPlus, Mic, Paperclip, Plus, Search, ShieldAlert, Sparkles, Table2, Terminal, X,
} from 'lucide-react';
import type { TrustedFolderEntry, VoiceDictationStatus } from '../../api/desktopBridge';
import type { ConversationSummary, GatewayModelEntry, ReasoningEffort, SkillSummary } from '../../api/types';
import type { QueuedComposerMessage } from '../../hooks/streamCoalescer';
import type { QuoteTarget, SlashCommandOption } from '../../hooks/useChatCanvas';
import { Popover, Select } from '../../primitives';
import { basenamePath, type EnabledLocalHarness } from '../chat-local-harness';
import { ChatAttachmentStrip } from './ChatAttachmentStrip';
import { ChatResourceMentionPopover } from './ChatResourceMentionPopover';
import { ChatSlashPopover } from './ChatSlashPopover';
import type { ChatAttachment, MentionResourceItem } from './types';
import { ZCodeComposer } from './ZCodeComposer';

export interface ChatComposerPanelProps {
  readonly conversation: ConversationSummary;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly draft: string;
  readonly isAnyStreaming: boolean;
  readonly isSubmitting?: boolean;
  readonly hasSplitPane?: boolean;
  readonly isLocalEngineSelected: boolean;
  readonly activeHarnessLabel?: string;
  readonly selectedEngine: string;
  readonly desktop: boolean;
  readonly localHarnesses: readonly EnabledLocalHarness[];
  readonly engineOptions: readonly { value: string; label: string }[];
  readonly onSelectEngine: (val: string) => void;
  readonly trustedFolders: readonly TrustedFolderEntry[];
  readonly selectedCwd: string;
  readonly onSelectCwd: (path: string) => void;
  readonly onPickCwd: () => void;
  readonly composerMenu: 'none' | 'attach' | 'cwd';
  readonly onComposerMenuChange: (menu: 'none' | 'attach' | 'cwd') => void;
  readonly gatewayModels: readonly GatewayModelEntry[];
  readonly currentModelSelectValue: string;
  readonly recentModelKeys: readonly string[];
  readonly onModelSelectChange: (key: string) => void;
  readonly reasoningEffort: ReasoningEffort;
  readonly supportedEffortLevels: readonly ReasoningEffort[];
  readonly onReasoningEffortChange: (effort: ReasoningEffort) => void;
  readonly usedTokens: number | null;
  readonly contextWindow: number | null;
  readonly queuedMessages: readonly QueuedComposerMessage[];
  readonly onRemoveQueued: (id: string) => void;
  readonly onClearQueued: () => void;
  readonly slashOpen: boolean;
  readonly skillPickerOpen: boolean;
  readonly mentionOpen: boolean;
  readonly filteredSlashOptions: readonly SlashCommandOption[];
  readonly clampedSlashIdx: number;
  readonly spaceSkills: readonly SkillSummary[];
  readonly clampedSkillIdx: number;
  readonly filteredMentionResources: readonly MentionResourceItem[];
  readonly totalResourceCount: number;
  readonly clampedMentionIdx: number;
  readonly onHoverPopoverIdx: (idx: number) => void;
  readonly onSelectSlashOption: (opt: SlashCommandOption) => void;
  readonly onSelectSkill: (skill: SkillSummary, clearSlash: boolean) => void;
  readonly onSelectMentionResource: (item: MentionResourceItem) => void;
  readonly onClosePopover: () => void;
  readonly onToggleMentionPicker: () => void;
  readonly onToggleSkillPicker: () => void;
  readonly onToggleSlashPopover: () => void;
  readonly activeError: string | null;
  readonly onClearError: () => void;
  readonly attachmentNotice?: string | null;
  readonly onClearAttachmentNotice?: () => void;
  readonly voiceStatus: VoiceDictationStatus | null;
  readonly voiceNotice: string | null;
  readonly onClearVoiceNotice: () => void;
  readonly onVoiceClick: () => void;
  readonly sessionSearchOpen: boolean;
  readonly onToggleSessionSearch: () => void;
  readonly replyTo: QuoteTarget | null;
  readonly onClearReplyTo: () => void;
  readonly activeSkill: SkillSummary | null;
  readonly onClearActiveSkill: () => void;
  readonly citedResources: readonly MentionResourceItem[];
  readonly onRemoveCitedResource: (id: string) => void;
  readonly attachments: readonly ChatAttachment[];
  readonly onAddFiles: (files: FileList) => void;
  readonly onPasteImage?: (file: File) => void;
  readonly onRemoveAttachment: (id: string) => void;
  readonly onChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionStart: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionEnd: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onSubmit: () => void;
  readonly onQueueSubmit?: () => void;
  readonly onStop: () => void;
}

export function ChatComposerPanel(props: ChatComposerPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const voiceTitle = !props.desktop
    ? '离线语音听写（桌面端可用）'
    : props.voiceStatus?.available
      ? props.voiceStatus.active
        ? '离线语音听写监听中'
        : '离线语音听写已就绪'
      : '离线语音听写未启用';

  const canSubmit = !props.isSubmitting && (props.draft.trim().length > 0 || props.attachments.length > 0);
  const hasOpenOverlay =
    props.slashOpen || props.skillPickerOpen || props.mentionOpen ||
    props.composerMenu !== 'none' || props.sessionSearchOpen || Boolean(props.hasSplitPane);

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="chat-hidden-file-input"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            props.onAddFiles(e.target.files);
          }
          e.target.value = '';
        }}
      />

      <ZCodeComposer
        textareaRef={props.textareaRef}
        draftKey={props.conversation.id}
        value={props.draft}
        placeholder={
          props.isLocalEngineSelected
            ? `向本机 ${props.activeHarnessLabel ?? props.selectedEngine} 发送任务，Enter 执行…`
            : '输入消息，/ 命令，@ 引用…'
        }
        disabled={Boolean(props.isSubmitting)}
        isStreaming={props.isAnyStreaming}
        hasOpenOverlay={hasOpenOverlay}
        canSubmit={canSubmit}
        models={props.gatewayModels}
        selectedModelKey={props.currentModelSelectValue}
        recentModelKeys={props.recentModelKeys}
        fallbackModelLabel={props.conversation.model_override ?? undefined}
        hideModelSelector={props.isLocalEngineSelected}
        onModelChange={props.onModelSelectChange}
        reasoningEffort={props.reasoningEffort}
        supportedEffortLevels={props.supportedEffortLevels}
        onReasoningEffortChange={props.onReasoningEffortChange}
        usedTokens={props.usedTokens}
        contextWindow={props.contextWindow}
        queuedMessages={props.isLocalEngineSelected ? [] : props.queuedMessages}
        onRemoveQueued={props.onRemoveQueued}
        onClearQueued={props.onClearQueued}
        onPasteImage={props.onPasteImage}
        onChange={props.onChange}
        onPaste={props.onPaste}
        onCompositionStart={props.onCompositionStart}
        onCompositionEnd={props.onCompositionEnd}
        onKeyDown={props.onKeyDown}
        onSubmit={props.onSubmit}
        onQueueSubmit={props.isLocalEngineSelected ? undefined : props.onQueueSubmit}
        onStop={props.onStop}
        popoverSlot={
          <>
            <ChatSlashPopover
              slashOpen={props.slashOpen}
              skillPickerOpen={props.skillPickerOpen}
              filteredSlashOptions={props.filteredSlashOptions}
              clampedSlashIdx={props.clampedSlashIdx}
              spaceSkills={props.spaceSkills}
              clampedSkillIdx={props.clampedSkillIdx}
              draftIsBareSlash={props.draft.trim() === '/'}
              anchorRef={props.textareaRef}
              onHoverIndex={props.onHoverPopoverIdx}
              onSelectSlash={props.onSelectSlashOption}
              onSelectSkill={props.onSelectSkill}
              onClose={props.onClosePopover}
            />
            <ChatResourceMentionPopover
              open={props.mentionOpen}
              items={props.filteredMentionResources}
              totalResourceCount={props.totalResourceCount}
              activeIndex={props.clampedMentionIdx}
              anchorRef={props.textareaRef}
              onHoverIndex={props.onHoverPopoverIdx}
              onSelect={props.onSelectMentionResource}
              onClose={props.onClosePopover}
            />
          </>
        }
        bannerSlot={
          <>
            {props.activeError ? (
              <div className="composer-error-bar" role="alert">
                <ShieldAlert size={13} strokeWidth={1.75} />
                <span>{props.activeError}</span>
                <button type="button" className="composer-reply-close" onClick={props.onClearError} aria-label="关闭错误提示">
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}
            {props.attachmentNotice ? (
              <div className="composer-reply-preview" role="status">
                <span className="composer-reply-text">{props.attachmentNotice}</span>
                {props.onClearAttachmentNotice ? (
                  <button type="button" className="composer-reply-close" onClick={props.onClearAttachmentNotice} aria-label="关闭附件提示">
                    <X size={12} strokeWidth={1.75} />
                  </button>
                ) : null}
              </div>
            ) : null}
            {props.voiceNotice ? (
              <div className="composer-reply-preview" role="status">
                <span className="composer-reply-text">{props.voiceNotice}</span>
                <button type="button" className="composer-reply-close" onClick={props.onClearVoiceNotice} aria-label="关闭语音提示">
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}
          </>
        }
        topSlot={
          <>
            {props.replyTo ? (
              <div className="composer-reply-preview">
                <span className="composer-reply-text">
                  引用 {props.replyTo.author}：{props.replyTo.excerpt}
                </span>
                <button
                  type="button"
                  className="composer-reply-close"
                  onClick={props.onClearReplyTo}
                  aria-label="取消引用"
                >
                  <X size={13} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}

            <ChatAttachmentStrip
              attachments={props.attachments}
              onRemove={props.onRemoveAttachment}
            />

            {props.activeSkill || props.citedResources.length > 0 ? (
              <div
                className="composer-citation-chips"
                aria-label="已附加技能与引用资源"
              >
                {props.activeSkill ? (
                  <span className="composer-skill-chip">
                    <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
                    <span className="composer-skill-chip-slug">
                      /{props.activeSkill.slug}
                    </span>
                    <span className="composer-citation-chip-title">
                      {props.activeSkill.name}
                    </span>
                    <button
                      type="button"
                      className="composer-citation-chip-remove"
                      aria-label={`移除技能 /${props.activeSkill.slug}`}
                      onClick={props.onClearActiveSkill}
                    >
                      <X size={11} strokeWidth={2} />
                    </button>
                  </span>
                ) : null}
                {props.citedResources.map((res) => (
                  <span key={`${res.kind}-${res.id}`} className="composer-citation-chip">
                    <span className="composer-citation-at" aria-hidden="true">
                      {res.kind === 'table' ? (
                        <Table2 size={11} strokeWidth={1.75} />
                      ) : (
                        '@'
                      )}
                    </span>
                    <span className="composer-citation-chip-title">
                      {res.title}
                    </span>
                    <button
                      type="button"
                      className="composer-citation-chip-remove"
                      aria-label={`移除引用 ${res.title}`}
                      onClick={() => props.onRemoveCitedResource(res.id)}
                    >
                      <X size={11} strokeWidth={2} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </>
        }
        leftActions={
          <>
            <Popover.Root
              open={props.composerMenu === 'attach'}
              onOpenChange={(open) =>
                props.onComposerMenuChange(open ? 'attach' : 'none')
              }
            >
              <Popover.Trigger
                className={`composer-plus-btn${props.composerMenu === 'attach' || props.slashOpen || props.skillPickerOpen || props.mentionOpen ? ' is-active' : ''}`}
                aria-label="添加上下文、附件或命令"
                title="添加文件附件、@ 引用、技能或 / 命令"
              >
                <Plus size={15} strokeWidth={1.9} />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="top" align="start" sideOffset={8}>
                  <Popover.Popup className="composer-attach-menu">
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        props.onComposerMenuChange('none');
                        fileInputRef.current?.click();
                      }}
                    >
                      <Paperclip size={14} strokeWidth={1.75} />
                      <span>上传图片或文件附件</span>
                    </button>
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        props.onComposerMenuChange('none');
                        props.onToggleMentionPicker();
                        requestAnimationFrame(() => props.textareaRef.current?.focus());
                      }}
                    >
                      <AtSign size={14} strokeWidth={1.75} />
                      <span>引用页面 / 数据表 / 文件</span>
                    </button>
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        props.onComposerMenuChange('none');
                        props.onToggleSkillPicker();
                      }}
                    >
                      <Sparkles size={14} strokeWidth={1.75} />
                      <span>选用空间技能</span>
                    </button>
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        props.onComposerMenuChange('none');
                        props.onToggleSlashPopover();
                      }}
                    >
                      <Terminal size={14} strokeWidth={1.75} />
                      <span>斜杠命令与工具</span>
                    </button>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>

            {props.desktop && props.localHarnesses.length > 0 ? (
              <Select
                ariaLabel="选择执行引擎"
                className="composer-select"
                value={props.selectedEngine}
                onChange={props.onSelectEngine}
                options={[...props.engineOptions]}
              />
            ) : null}

            {props.isLocalEngineSelected ? (
              <Popover.Root
                open={props.composerMenu === 'cwd'}
                onOpenChange={(open) =>
                  props.onComposerMenuChange(open ? 'cwd' : 'none')
                }
              >
                <Popover.Trigger
                  className={`composer-cwd-pill${props.composerMenu === 'cwd' ? ' is-active' : ''}`}
                  aria-label="选择本机工作目录"
                  title={props.selectedCwd || '选择本机工作目录'}
                >
                  <FolderOpen size={13} strokeWidth={1.75} />
                  <span className="truncate">
                    {props.selectedCwd ? basenamePath(props.selectedCwd) : '工作目录'}
                  </span>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="top" align="start" sideOffset={8}>
                    <Popover.Popup className="composer-cwd-menu">
                      <div className="composer-cwd-header">本机工作目录</div>
                      {props.trustedFolders.length > 0 ? (
                        <div className="composer-cwd-list">
                          {props.trustedFolders.map((folder) => {
                            const isCurrent = props.selectedCwd === folder.path;
                            return (
                              <button
                                key={folder.path}
                                type="button"
                                className={`composer-cwd-option${isCurrent ? ' is-selected' : ''}`}
                                onClick={() => {
                                  props.onSelectCwd(folder.path);
                                  props.onComposerMenuChange('none');
                                }}
                              >
                                <span className="composer-cwd-option-body">
                                  <span className="composer-cwd-option-name truncate">
                                    {folder.label || basenamePath(folder.path)}
                                  </span>
                                  <span className="composer-cwd-option-path truncate">
                                    {folder.path}
                                  </span>
                                </span>
                                {isCurrent ? <Check size={13} strokeWidth={2} /> : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="composer-cwd-empty">
                          暂无已授权目录
                        </div>
                      )}
                      <div className="composer-cwd-divider" />
                      <button
                        type="button"
                        className="composer-attach-menu-item"
                        onClick={props.onPickCwd}
                      >
                        <FolderPlus size={14} strokeWidth={1.75} />
                        <span>选择本机目录…</span>
                      </button>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            ) : null}
          </>
        }
        rightActions={
          <>
            <button
              type="button"
              className={`composer-voice-btn${props.sessionSearchOpen ? ' is-listening' : ''}`}
              aria-label="检索历史会话"
              title="全文检索会话 (/search)"
              onClick={props.onToggleSessionSearch}
            >
              <Search size={14} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className={`composer-voice-btn${props.voiceStatus?.active ? ' is-listening' : ''}`}
              aria-label={voiceTitle}
              title={voiceTitle}
              onClick={props.onVoiceClick}
            >
              <Mic size={14} strokeWidth={1.75} />
            </button>
          </>
        }
      />
    </>
  );
}
