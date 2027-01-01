import {
  useCallback, useMemo, useRef, useState,
  type ChangeEvent, type CompositionEvent, type Dispatch,
  type KeyboardEvent, type MutableRefObject, type SetStateAction,
} from 'react';
import type { DocumentSummary, SkillSummary, TableSummary, ToolDescriptor } from '../../api/types';
import type { MentionResourceItem } from '../../views/chat/types';
import { buildCanonicalWorkspaceRef } from '../../views/chat/useChatAttachments';
import {
  buildSlashCommandOptions, buildSpaceMentionResources,
  detectMentionTrigger, detectSlashFilter, MAX_MENTION_RESULTS,
} from '../chatCanvasHelpers';
import type { ComposerPopoverState, LocalSlashAction, SlashCommandOption } from './chatCanvasTypes';

export interface UseChatPopoversParams {
  readonly draft: string;
  readonly setDraft: Dispatch<SetStateAction<string>>;
  readonly textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  readonly spaceDocs: readonly DocumentSummary[];
  readonly spaceTables: readonly TableSummary[];
  readonly spaceSkills: readonly SkillSummary[];
  readonly availableTools: readonly ToolDescriptor[];
  readonly citedDocs: readonly DocumentSummary[];
  readonly setCitedDocs: Dispatch<SetStateAction<DocumentSummary[]>>;
  readonly citedResources: readonly MentionResourceItem[];
  readonly setCitedResources: Dispatch<SetStateAction<MentionResourceItem[]>>;
  readonly setActiveSkill: Dispatch<SetStateAction<SkillSummary | null>>;
  readonly onLocalSlashCommandRef: MutableRefObject<((action: LocalSlashAction) => void) | undefined>;
  readonly onSubmitRef: MutableRefObject<() => void>;
}

function stepCircularIdx(current: number, delta: number, length: number): number {
  return (current + delta + length) % length;
}

export function useChatPopovers({
  draft, setDraft, textareaRef, spaceDocs, spaceTables, spaceSkills, availableTools,
  citedDocs, setCitedDocs, citedResources, setCitedResources, setActiveSkill,
  onLocalSlashCommandRef, onSubmitRef,
}: UseChatPopoversParams) {
  const [popover, setPopover] = useState<ComposerPopoverState>({ kind: 'none' });
  const isComposingRef = useRef(false);

  const slashOptions = useMemo<SlashCommandOption[]>(
    () => buildSlashCommandOptions(spaceSkills, availableTools),
    [availableTools, spaceSkills],
  );

  const slashFilter = useMemo(() => detectSlashFilter(draft), [draft]);
  const slashOpen = popover.kind === 'slash' && slashFilter !== null;
  const skillPickerOpen = popover.kind === 'skills';
  const mentionOpen = popover.kind === 'kb_mentions';

  const filteredSlashOptions = useMemo(() => {
    if (slashFilter === null) return [];
    if (!slashFilter) return slashOptions;
    return slashOptions.filter(
      (opt) =>
        opt.display.toLowerCase().includes(slashFilter) ||
        opt.insertText.toLowerCase().includes(slashFilter) ||
        opt.description.toLowerCase().includes(slashFilter),
    );
  }, [slashFilter, slashOptions]);

  const clampedSlashIdx =
    filteredSlashOptions.length === 0 || popover.kind !== 'slash'
      ? 0
      : Math.min(popover.activeIdx, filteredSlashOptions.length - 1);

  const clampedSkillIdx =
    spaceSkills.length === 0 || popover.kind !== 'skills'
      ? 0
      : Math.min(popover.activeIdx, spaceSkills.length - 1);

  const mentionQuery = popover.kind === 'kb_mentions' ? popover.query : '';

  const spaceResources = useMemo<MentionResourceItem[]>(
    () => buildSpaceMentionResources(spaceDocs, spaceTables),
    [spaceDocs, spaceTables],
  );

  const filteredMentionResources = useMemo(() => {
    const citedSet = new Set(citedResources.map((r) => `${r.kind}:${r.id}`));
    const q = mentionQuery.trim().toLowerCase();
    return spaceResources
      .filter((item) => {
        if (citedSet.has(`${item.kind}:${item.id}`)) return false;
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q) ||
          item.kind.includes(q)
        );
      })
      .slice(0, MAX_MENTION_RESULTS);
  }, [citedResources, mentionQuery, spaceResources]);

  const filteredMentionDocs = useMemo(() => {
    const citedSet = new Set(citedDocs.map((d) => d.id));
    const q = mentionQuery.trim().toLowerCase();
    return spaceDocs.filter((doc) => {
      if (citedSet.has(doc.id)) return false;
      if (!q) return true;
      return doc.title.toLowerCase().includes(q) || doc.excerpt.toLowerCase().includes(q);
    });
  }, [citedDocs, mentionQuery, spaceDocs]);

  const clampedMentionIdx =
    filteredMentionResources.length === 0 || popover.kind !== 'kb_mentions'
      ? 0
      : Math.min(popover.activeIdx, filteredMentionResources.length - 1);

  const handleSelectSkill = useCallback(
    (skill: SkillSummary, clearSlash: boolean) => {
      setActiveSkill(skill);
      setPopover({ kind: 'none' });
      if (clearSlash) setDraft('');
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [setActiveSkill, setDraft, textareaRef],
  );

  const handleSelectSlashOption = useCallback(
    (opt: SlashCommandOption) => {
      if (opt.skill) {
        handleSelectSkill(opt.skill, true);
        return;
      }
      if (opt.localAction) {
        setDraft('');
        setPopover({ kind: 'none' });
        onLocalSlashCommandRef.current?.(opt.localAction);
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      setDraft(opt.insertText);
      setPopover({ kind: 'none' });
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const emptyStrIdx = opt.insertText.indexOf('""');
        const caretPos = emptyStrIdx >= 0 ? emptyStrIdx + 1 : opt.insertText.length;
        el.setSelectionRange(caretPos, caretPos);
      });
    },
    [handleSelectSkill, onLocalSlashCommandRef, setDraft, textareaRef],
  );

  const handleSelectMentionResource = useCallback(
    (item: MentionResourceItem) => {
      setCitedResources((prev) =>
        prev.some((existing) => existing.kind === item.kind && existing.id === item.id)
          ? prev
          : [...prev, item],
      );
      if (item.doc) {
        const doc = item.doc;
        setCitedDocs((prev) =>
          prev.some((existing) => existing.id === doc.id) ? prev : [...prev, doc],
        );
      }
      const trigger = popover.kind === 'kb_mentions' ? popover.trigger : null;
      if (trigger) {
        setDraft(draft.slice(0, trigger.start) + draft.slice(trigger.end));
        const targetCaret = trigger.start;
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(targetCaret, targetCaret);
          }
        });
      } else {
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
      setPopover({ kind: 'none' });
    },
    [draft, popover, setCitedDocs, setCitedResources, setDraft, textareaRef],
  );

  const handleSelectMentionDoc = useCallback(
    (doc: DocumentSummary) => {
      const refKind = doc.kind === 'file' ? 'file' : 'page';
      handleSelectMentionResource({
        id: doc.id,
        kind: refKind,
        title: doc.title,
        subtitle: doc.excerpt || (refKind === 'file' ? '空间文件' : '知识库页面'),
        spaceId: doc.space_id,
        uri: buildCanonicalWorkspaceRef(doc.space_id, doc.id, refKind),
        doc,
      });
    },
    [handleSelectMentionResource],
  );

  const syncPopoverFromText = useCallback((value: string, caret: number) => {
    setPopover((prev) => {
      const trigger = detectMentionTrigger(value, caret);
      if (trigger) return { kind: 'kb_mentions', query: trigger.query, trigger, activeIdx: 0 };
      if (prev.kind === 'skills') return prev;
      if (detectSlashFilter(value) !== null) return { kind: 'slash', activeIdx: 0 };
      if ((prev.kind === 'kb_mentions' && prev.trigger) || prev.kind === 'slash') {
        return { kind: 'none' };
      }
      return prev;
    });
  }, []);

  const handleComposerChange = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      const val = e.target.value;
      setDraft(val);
      if (!isComposingRef.current) {
        syncPopoverFromText(val, e.target.selectionStart ?? val.length);
      }
    },
    [setDraft, syncPopoverFromText],
  );

  const handleComposerCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleComposerCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLTextAreaElement>) => {
      isComposingRef.current = false;
      const val = e.currentTarget.value;
      syncPopoverFromText(val, e.currentTarget.selectionStart ?? val.length);
    },
    [syncPopoverFromText],
  );

  const handleComposerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;

      const activeKind = skillPickerOpen
        ? 'skills'
        : mentionOpen
          ? 'kb_mentions'
          : slashOpen
            ? 'slash'
            : null;

      if (activeKind) {
        const listLen =
          activeKind === 'skills'
            ? spaceSkills.length
            : activeKind === 'kb_mentions'
              ? filteredMentionResources.length
              : filteredSlashOptions.length;

        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (listLen > 0) {
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            setPopover((prev) =>
              prev.kind === activeKind
                ? { ...prev, activeIdx: stepCircularIdx(prev.activeIdx, delta, listLen) }
                : prev,
            );
          }
          return;
        }
        const acceptKey =
          (e.key === 'Enter' && !e.shiftKey && !e.altKey) ||
          (activeKind !== 'kb_mentions' && e.key === 'Tab');
        if (acceptKey) {
          if (activeKind === 'skills' && spaceSkills[clampedSkillIdx]) {
            e.preventDefault();
            handleSelectSkill(spaceSkills[clampedSkillIdx], draft.trim() === '/');
            return;
          }
          if (activeKind === 'kb_mentions' && filteredMentionResources[clampedMentionIdx]) {
            e.preventDefault();
            handleSelectMentionResource(filteredMentionResources[clampedMentionIdx]);
            return;
          }
          if (activeKind === 'slash' && filteredSlashOptions[clampedSlashIdx]) {
            e.preventDefault();
            handleSelectSlashOption(filteredSlashOptions[clampedSlashIdx]);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setPopover({ kind: 'none' });
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        onSubmitRef.current();
      }
    },
    [
      clampedMentionIdx, clampedSkillIdx, clampedSlashIdx, draft,
      filteredMentionResources, filteredSlashOptions,
      handleSelectMentionResource, handleSelectSkill, handleSelectSlashOption,
      mentionOpen, onSubmitRef, skillPickerOpen, slashOpen, spaceSkills,
    ],
  );

  const closePopover = useCallback(() => setPopover({ kind: 'none' }), []);

  const setPopoverActiveIdx = useCallback((idx: number) => {
    setPopover((prev) => (prev.kind === 'none' ? prev : { ...prev, activeIdx: idx }));
  }, []);

  const toggleSlashPopover = useCallback(() => {
    if (slashOpen) {
      setPopover({ kind: 'none' });
      return;
    }
    setPopover({ kind: 'slash', activeIdx: 0 });
    if (!draft.startsWith('/')) setDraft('/');
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [draft, setDraft, slashOpen, textareaRef]);

  const toggleSkillPicker = useCallback(() => {
    setPopover((prev) =>
      prev.kind === 'skills' ? { kind: 'none' } : { kind: 'skills', activeIdx: 0 },
    );
  }, []);

  const toggleMentionPicker = useCallback(() => {
    setPopover((prev) =>
      prev.kind === 'kb_mentions'
        ? { kind: 'none' }
        : { kind: 'kb_mentions', query: '', trigger: null, activeIdx: 0 },
    );
  }, []);

  return {
    spaceResources, slashOpen, skillPickerOpen, mentionOpen,
    filteredSlashOptions, clampedSlashIdx, clampedSkillIdx,
    filteredMentionDocs, filteredMentionResources, clampedMentionIdx,
    closePopover, setPopoverActiveIdx, toggleSlashPopover, toggleSkillPicker, toggleMentionPicker,
    handleSelectSkill, handleSelectSlashOption, handleSelectMentionDoc, handleSelectMentionResource,
    handleComposerChange, handleComposerCompositionStart, handleComposerCompositionEnd,
    handleComposerKeyDown,
  };
}
