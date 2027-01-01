import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { MessageSquareQuote } from 'lucide-react';
import { isImeComposingKeyEvent } from '../../lib/ime';
import './chat-composer-zcode.css';

export interface SelectionQuotePayload {
  readonly text: string;
  readonly messageId?: string;
}

export interface SelectionQuoteToolbarProps {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly onQuoteSelection: (payload: SelectionQuotePayload) => void;
  readonly disabled?: boolean;
}

interface FloatingSelectionState {
  readonly text: string;
  readonly messageId?: string;
  readonly top: number;
  readonly left: number;
  readonly placeBelow: boolean;
}

function hasAssistantClass(node: Node | null): node is Element {
  if (!node || node.nodeType !== 1) return false;
  const el = node as Element;
  if (el.classList?.contains('chat-msg-assistant')) return true;
  const classAttr = typeof el.getAttribute === 'function' ? el.getAttribute('class') ?? '' : '';
  return /\bchat-msg-assistant\b/.test(classAttr);
}

function findAssistantAncestor(node: Node | null, boundary: HTMLElement): Element | null {
  let current: Node | null = node;
  while (current && current !== boundary) {
    if (hasAssistantClass(current)) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

function readAssistantSelection(
  container: HTMLElement,
): FloatingSelectionState | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return null;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const text = selection.toString().trim();
  if (!text) return null;

  const anchorAssistant = findAssistantAncestor(selection.anchorNode, container);
  const focusAssistant = findAssistantAncestor(selection.focusNode, container);
  if (!anchorAssistant || !focusAssistant) {
    return null;
  }

  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    return null;
  }

  const viewportW = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1024;
  const rawLeft = rect.left + rect.width / 2;
  const left = Math.max(72, Math.min(rawLeft, viewportW - 72));
  const placeBelow = rect.top < 52;
  const top = placeBelow ? rect.bottom + 8 : rect.top - 8;
  const messageId =
    typeof anchorAssistant.getAttribute === 'function'
      ? anchorAssistant.getAttribute('data-message-id') ?? undefined
      : undefined;

  return { text, messageId, top, left, placeBelow };
}

export function SelectionQuoteToolbar({
  containerRef,
  onQuoteSelection,
  disabled = false,
}: SelectionQuoteToolbarProps) {
  const [floating, setFloating] = useState<FloatingSelectionState | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  const dismiss = useCallback(() => {
    setFloating(null);
  }, []);

  const syncFromSelection = useCallback(() => {
    if (disabled) {
      setFloating(null);
      return;
    }
    const container = containerRef.current;
    if (!container) {
      setFloating(null);
      return;
    }
    setFloating(readAssistantSelection(container));
  }, [containerRef, disabled]);

  useEffect(() => {
    if (disabled) {
      setFloating(null);
      return;
    }
    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (toolbarRef.current && target && toolbarRef.current.contains(target)) {
        return;
      }
      setFloating(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isImeComposingKeyEvent(event)) return;
      setFloating(null);
    };

    document.addEventListener('selectionchange', syncFromSelection);
    document.addEventListener('mouseup', syncFromSelection);
    document.addEventListener('keyup', syncFromSelection);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);

    const container = containerRef.current;
    container?.addEventListener('scroll', dismiss, { passive: true });

    return () => {
      document.removeEventListener('selectionchange', syncFromSelection);
      document.removeEventListener('mouseup', syncFromSelection);
      document.removeEventListener('keyup', syncFromSelection);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      container?.removeEventListener('scroll', dismiss);
    };
  }, [containerRef, disabled, dismiss, syncFromSelection]);

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el || !floating) return;
    if (typeof el.style?.setProperty === 'function') {
      el.style.setProperty('--quote-top', `${Math.round(floating.top)}px`);
      el.style.setProperty('--quote-left', `${Math.round(floating.left)}px`);
    } else if (el.style) {
      el.style.top = `${Math.round(floating.top)}px`;
      el.style.left = `${Math.round(floating.left)}px`;
    }
  }, [floating]);

  if (!floating) return null;

  return (
    <div
      ref={toolbarRef}
      className={`zcode-selection-toolbar${floating.placeBelow ? ' is-below' : ''}`}
      role="toolbar"
      aria-label="引用助手回复片段"
    >
      <button
        type="button"
        className="zcode-selection-quote-btn tone-focus"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onQuoteSelection({
            text: floating.text,
            messageId: floating.messageId,
          });
          window.getSelection?.()?.removeAllRanges?.();
          setFloating(null);
        }}
      >
        <MessageSquareQuote size={13} strokeWidth={1.85} aria-hidden="true" />
        <span>引用追问</span>
      </button>
    </div>
  );
}
