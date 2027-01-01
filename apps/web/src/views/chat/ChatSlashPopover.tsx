import { useEffect, useRef, type RefObject } from 'react';
import { ShieldCheck, Sparkles, Terminal, Wrench, X } from 'lucide-react';
import type { SkillSummary } from '../../api/types';
import type { SlashCommandOption } from '../../hooks/useChatCanvas';

interface ChatSlashPopoverProps {
  readonly slashOpen: boolean;
  readonly skillPickerOpen: boolean;
  readonly filteredSlashOptions: readonly SlashCommandOption[];
  readonly clampedSlashIdx: number;
  readonly spaceSkills: readonly SkillSummary[];
  readonly clampedSkillIdx: number;
  readonly draftIsBareSlash: boolean;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly onHoverIndex: (idx: number) => void;
  readonly onSelectSlash: (opt: SlashCommandOption) => void;
  readonly onSelectSkill: (skill: SkillSummary, clearSlash: boolean) => void;
  readonly onClose: () => void;
}

export function ChatSlashPopover({
  slashOpen,
  skillPickerOpen,
  filteredSlashOptions,
  clampedSlashIdx,
  spaceSkills,
  clampedSkillIdx,
  draftIsBareSlash,
  anchorRef,
  onHoverIndex,
  onSelectSlash,
  onSelectSkill,
  onClose,
}: ChatSlashPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const isOpen = slashOpen || skillPickerOpen;

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const handleOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('mousedown', handleOutside);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('mousedown', handleOutside);
    };
  }, [anchorRef, isOpen, onClose]);

  if (!isOpen) return null;

  if (slashOpen) {
    return (
      <div
        ref={popoverRef}
        className="composer-mention-popover"
        role="listbox"
        aria-label="选择斜杠命令或助手工具"
      >
        <div className="composer-mention-header">
          <span>命令与技能</span>
          <button
            type="button"
            className="composer-reply-close"
            aria-label="关闭命令选择器"
            onClick={onClose}
          >
            <X size={12} strokeWidth={1.75} />
          </button>
        </div>
        {filteredSlashOptions.length === 0 ? (
          <div className="composer-mention-empty">
            没有匹配的技能、命令或工具
          </div>
        ) : (
          <div className="composer-mention-list">
            {filteredSlashOptions.map((opt, idx) => {
              const isActive = idx === clampedSlashIdx;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelectSlash(opt);
                  }}
                >
                  <span className="composer-mention-icon" aria-hidden="true">
                    {opt.skill ? (
                      <Sparkles size={13} strokeWidth={1.75} />
                    ) : opt.localAction ? (
                      <Terminal size={13} strokeWidth={1.75} />
                    ) : opt.isBuiltin ? (
                      <ShieldCheck size={13} strokeWidth={1.75} />
                    ) : (
                      <Wrench size={13} strokeWidth={1.75} />
                    )}
                  </span>
                  <span className="composer-mention-body">
                    <span className="composer-slash-title-row">
                      <span className="composer-slash-cmd">{opt.display}</span>
                      <span
                        className={`composer-slash-badge is-${opt.riskLevel}`}
                      >
                        {opt.badge}
                      </span>
                    </span>
                    <span className="composer-mention-excerpt">
                      {opt.description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={popoverRef}
      className="composer-mention-popover"
      role="listbox"
      aria-label="选择当前空间技能"
    >
      <div className="composer-mention-header">
        <span>当前空间技能</span>
        <button
          type="button"
          className="composer-reply-close"
          aria-label="关闭技能选择器"
          onClick={onClose}
        >
          <X size={12} strokeWidth={1.75} />
        </button>
      </div>
      {spaceSkills.length === 0 ? (
        <div className="composer-mention-empty">
          暂无已启用技能，可在扩展中心创建
        </div>
      ) : (
        <div className="composer-mention-list">
          {spaceSkills.map((skill, idx) => {
            const isActive = idx === clampedSkillIdx;
            return (
              <button
                key={skill.id}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelectSkill(skill, draftIsBareSlash);
                }}
              >
                <span className="composer-mention-icon" aria-hidden="true">
                  <Sparkles size={13} strokeWidth={1.75} />
                </span>
                <span className="composer-mention-body">
                  <span className="composer-slash-title-row">
                    <span className="composer-slash-cmd">/{skill.slug}</span>
                    <span className="composer-slash-badge is-read_only">
                      {skill.name}
                    </span>
                  </span>
                  {skill.description ? (
                    <span className="composer-mention-excerpt">
                      {skill.description}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
