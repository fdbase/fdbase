/**
 * Focus borrowing for inline editors (`borrow-focus.ts`).
 * When opening a context menu or floating action menu over an active inline editor,
 * suppresses capture-phase `blur` / `focusout` events for the editor so it does not
 * prematurely commit or discard edits. Before returning focus on release, checks
 * `activeElement` so user-initiated focus moves to another control are never hijacked.
 */

export interface BorrowFocusTargetLike {
  isConnected?: boolean;
  focus(options?: { preventScroll?: boolean }): void;
}

export interface BorrowFocusEventLike {
  target: unknown;
  stopImmediatePropagation(): void;
}

export interface BorrowFocusDocumentLike {
  activeElement: unknown;
  body?: unknown;
  addEventListener(
    type: string,
    listener: (event: BorrowFocusEventLike) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: BorrowFocusEventLike) => void,
    options?: boolean | EventListenerOptions,
  ): void;
}

export interface BorrowFocusOptions {
  /** Container element of the temporary menu; focus inside it is treated as still borrowed. */
  menuContainer?: { contains(node: unknown): boolean } | null;
  /** Optional document abstraction for deterministic unit tests. */
  doc?: BorrowFocusDocumentLike;
}

export interface BorrowFocusReleaseOptions {
  /** Whether to restore focus to the borrowed target if focus did not intentionally move away. Default true. */
  restore?: boolean;
}

export interface BorrowFocusHandle {
  readonly active: boolean;
  release(options?: BorrowFocusReleaseOptions): void;
}

const activeBorrowedTargets = new Set<BorrowFocusTargetLike>();

export function isBorrowingFocus(target?: BorrowFocusTargetLike | null): boolean {
  if (!target) return activeBorrowedTargets.size > 0;
  return activeBorrowedTargets.has(target);
}

/**
 * Temporarily borrows focus away from `target` while a context/action menu is open.
 * Captures and suppresses `blur` and `focusout` events originating from `target` until
 * `release()` is called.
 */
export function borrowFocus(
  target: BorrowFocusTargetLike | null | undefined,
  options: BorrowFocusOptions = {},
): BorrowFocusHandle {
  if (!target) {
    return {
      get active() {
        return false;
      },
      release() {
        // no-op
      },
    };
  }

  const doc: BorrowFocusDocumentLike | undefined =
    options.doc ??
    (typeof document !== 'undefined'
      ? (document as unknown as BorrowFocusDocumentLike)
      : undefined);

  let isActive = true;
  activeBorrowedTargets.add(target);

  const interceptBlur = (event: BorrowFocusEventLike) => {
    if (!isActive) return;
    if (event.target === target) {
      event.stopImmediatePropagation();
    }
  };

  if (doc) {
    doc.addEventListener('blur', interceptBlur, true);
    doc.addEventListener('focusout', interceptBlur, true);
  }

  const release = (releaseOptions: BorrowFocusReleaseOptions = {}) => {
    if (!isActive) return;
    isActive = false;
    activeBorrowedTargets.delete(target);

    if (doc) {
      doc.removeEventListener('blur', interceptBlur, true);
      doc.removeEventListener('focusout', interceptBlur, true);
    }

    if (releaseOptions.restore === false) return;
    if (target.isConnected === false) return;

    // Check activeElement before restoring focus: never hijack focus if user intentionally
    // moved it to another focusable control outside the menu.
    if (doc) {
      const currentActive = doc.activeElement;
      const focusInsideMenu =
        Boolean(options.menuContainer) &&
        currentActive != null &&
        options.menuContainer!.contains(currentActive);
      const focusUnclaimed =
        currentActive == null ||
        currentActive === doc.body ||
        currentActive === target ||
        focusInsideMenu;

      if (!focusUnclaimed) {
        return;
      }
    }

    target.focus({ preventScroll: true });
  };

  return {
    get active() {
      return isActive;
    },
    release,
  };
}

export interface MenuAnchorOptions {
  side?: 'top' | 'right' | 'bottom' | 'left';
  fromEnd?: boolean;
  searchable?: boolean;
}

/**
 * Resolves whether a menu should lay out from its end edge (search box pinned near trigger
 * when opening upward) and scroll its list to the bottom on open.
 */
export function resolveMenuAnchorDirection(options: MenuAnchorOptions): boolean {
  if (typeof options.fromEnd === 'boolean') return options.fromEnd;
  return options.side === 'top' && Boolean(options.searchable);
}

export interface KeyCaptureElementLike {
  getAttribute?(name: string): string | null;
  parentElement?: KeyCaptureElementLike | null;
}

/**
 * Returns true if `target` (or an ancestor) is marked with `data-captures-keys`
 * (such as an embedded terminal), so outer drawers/dialogs must not hijack Escape.
 */
export function isKeyCaptureTarget(target: unknown): boolean {
  let cursor = target as KeyCaptureElementLike | null | undefined;
  let depth = 0;
  while (cursor && typeof cursor.getAttribute === 'function' && depth < 16) {
    if (cursor.getAttribute('data-captures-keys') !== null) {
      return true;
    }
    cursor = cursor.parentElement;
    depth += 1;
  }
  return false;
}

export interface CloseMenuOnlyEventLike {
  target?: unknown;
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  stopPropagation(): void;
  preventDefault?: () => void;
}

export interface CloseMenuOnlyGuardOptions {
  isOpen: () => boolean;
  containsTarget: (target: unknown) => boolean;
  closeMenu: () => void;
}

/**
 * Creates single-layer dismissal handlers so clicking outside an open menu or pressing
 * Escape closes ONLY the menu without cascading to dismiss a parent Sheet or Dialog.
 */
export function createCloseMenuOnlyGuard(options: CloseMenuOnlyGuardOptions) {
  const handleOutsidePointerDown = (event: CloseMenuOnlyEventLike): boolean => {
    if (!options.isOpen()) return false;
    if (options.containsTarget(event.target)) return false;
    event.stopPropagation();
    options.closeMenu();
    return true;
  };

  const handleEscapeKeyDown = (event: CloseMenuOnlyEventLike): boolean => {
    if (!options.isOpen()) return false;
    if (event.key !== 'Escape') return false;
    if (event.isComposing || event.keyCode === 229) return false;
    event.stopPropagation();
    event.preventDefault?.();
    options.closeMenu();
    return true;
  };

  return {
    handleOutsidePointerDown,
    handleEscapeKeyDown,
  };
}
