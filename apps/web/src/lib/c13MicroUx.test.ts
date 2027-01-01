import {
  borrowFocus,
  createCloseMenuOnlyGuard,
  isBorrowingFocus,
  isKeyCaptureTarget,
  resolveMenuAnchorDirection,
  type BorrowFocusDocumentLike,
  type BorrowFocusEventLike,
  type BorrowFocusTargetLike,
} from './borrow-focus.ts';
import {
  getClippedTooltipText,
  installCutTextTooltips,
  isSensitiveElement,
  type CutTextElementLike,
  type CutTextEventTargetLike,
} from './cut-text.ts';

type NodeTestFn = (name: string, fn: () => void | Promise<void>) => void;
type NodeAssertStrict = {
  equal(actual: unknown, expected: unknown, message?: string): void;
  ok(value: unknown, message?: string): void;
};

const NODE_TEST_SPECIFIER = 'node:test';
const NODE_ASSERT_SPECIFIER = 'node:assert/strict';

const { default: test } = (await import(NODE_TEST_SPECIFIER)) as { default: NodeTestFn };
const { default: assert } = (await import(NODE_ASSERT_SPECIFIER)) as { default: NodeAssertStrict };

function makeElement(opts: {
  tagName?: string;
  type?: string;
  value?: string;
  textContent?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  scrollWidth?: number;
  clientWidth?: number;
  scrollHeight?: number;
  clientHeight?: number;
  parentElement?: CutTextElementLike | null;
}): CutTextElementLike {
  const attrMap = new Map<string, string>(Object.entries(opts.attrs ?? {}));
  const classSet = new Set(opts.classes ?? []);
  return {
    tagName: opts.tagName ?? 'SPAN',
    type: opts.type,
    value: opts.value,
    textContent: opts.textContent ?? null,
    scrollWidth: opts.scrollWidth ?? 100,
    clientWidth: opts.clientWidth ?? 100,
    scrollHeight: opts.scrollHeight ?? 20,
    clientHeight: opts.clientHeight ?? 20,
    parentElement: opts.parentElement ?? null,
    classList: {
      contains(name: string) {
        return classSet.has(name);
      },
    },
    getAttribute(name: string) {
      return attrMap.has(name) ? (attrMap.get(name) ?? null) : null;
    },
    setAttribute(name: string, value: string) {
      attrMap.set(name, value);
    },
    removeAttribute(name: string) {
      attrMap.delete(name);
    },
  };
}

function makeEventHub(): CutTextEventTargetLike & {
  dispatch(type: string, target: unknown): void;
} {
  const listeners = new Map<string, Set<(event: { target: unknown }) => void>>();
  return {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type, target) {
      for (const listener of listeners.get(type) ?? []) {
        listener({ target });
      }
    },
  };
}

function makeDocMock(initialActive: unknown = null): BorrowFocusDocumentLike & {
  body: Record<string, never>;
  dispatch(type: string, target: unknown): { stopped: boolean };
} {
  const listeners = new Map<string, Set<(event: BorrowFocusEventLike) => void>>();
  const body = {};
  const doc: BorrowFocusDocumentLike & {
    body: Record<string, never>;
    dispatch(type: string, target: unknown): { stopped: boolean };
  } = {
    activeElement: initialActive,
    body,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type, target) {
      let stopped = false;
      const event: BorrowFocusEventLike = {
        target,
        stopImmediatePropagation() {
          stopped = true;
        },
      };
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
      return { stopped };
    },
  };
  return doc;
}

test('cut-text automatically applies title on clipped text and restores on pointerout only when unchanged', () => {
  const hub = makeEventHub();
  const uninstall = installCutTextTooltips({
    target: hub,
    getComputedStyle: () => ({ fontSize: '14px' }),
  });

  const clippedPath = makeElement({
    classes: ['tone-text--truncate', 'truncate'],
    textContent: '/Users/dev/workspace/fdbase/very/long/nested/file/path.tsx',
    scrollHeight: 40,
    clientHeight: 20,
  });

  hub.dispatch('pointerover', clippedPath);
  assert.equal(
    clippedPath.getAttribute('title'),
    '/Users/dev/workspace/fdbase/very/long/nested/file/path.tsx',
  );

  // Pointer out removes title when it still matches what cut-text wrote
  hub.dispatch('pointerout', clippedPath);
  assert.equal(clippedPath.getAttribute('title'), null);

  // If external code replaced title while hovered, pointerout must NOT clobber it
  hub.dispatch('pointerover', clippedPath);
  clippedPath.setAttribute('title', 'Custom author tooltip');
  hub.dispatch('pointerout', clippedPath);
  assert.equal(clippedPath.getAttribute('title'), 'Custom author tooltip');

  // Non-clipped element gets no title
  const shortLabel = makeElement({
    classes: ['truncate'],
    textContent: 'Short',
    scrollHeight: 20,
    clientHeight: 20,
    scrollWidth: 40,
    clientWidth: 100,
  });
  hub.dispatch('pointerover', shortLabel);
  assert.equal(shortLabel.getAttribute('title'), null);

  uninstall();
});

test('cut-text strictly skips password inputs and sensitive elements with zero leakage', () => {
  const hub = makeEventHub();
  const uninstall = installCutTextTooltips({
    target: hub,
    getComputedStyle: () => ({ fontSize: '14px' }),
  });

  const passwordInput = makeElement({
    tagName: 'INPUT',
    type: 'password',
    value: 'super-secret-password-12345',
    scrollWidth: 260,
    clientWidth: 120,
  });
  assert.equal(isSensitiveElement(passwordInput), true);
  assert.equal(getClippedTooltipText(passwordInput), null);
  hub.dispatch('pointerover', passwordInput);
  assert.equal(passwordInput.getAttribute('title'), null);

  const otpInput = makeElement({
    tagName: 'INPUT',
    type: 'text',
    value: '9988776655443322',
    attrs: { autocomplete: 'one-time-code' },
    scrollWidth: 220,
    clientWidth: 100,
  });
  assert.equal(isSensitiveElement(otpInput), true);
  hub.dispatch('pointerover', otpInput);
  assert.equal(otpInput.getAttribute('title'), null);

  const sensitiveContainer = makeElement({
    tagName: 'DIV',
    attrs: { 'data-sensitive': 'true' },
  });
  const nestedSecret = makeElement({
    classes: ['truncate'],
    textContent: 'sk-live-secret-token-value',
    scrollHeight: 40,
    clientHeight: 18,
    parentElement: sensitiveContainer,
  });
  assert.equal(isSensitiveElement(nestedSecret), true);
  hub.dispatch('pointerover', nestedSecret);
  assert.equal(nestedSecret.getAttribute('title'), null);

  // Regular text input that overflows DOES get tooltip
  const normalInput = makeElement({
    tagName: 'INPUT',
    type: 'text',
    value: 'workspace/engineering/very-long-project-directory-name',
    scrollWidth: 320,
    clientWidth: 160,
  });
  hub.dispatch('pointerover', normalInput);
  assert.equal(
    normalInput.getAttribute('title'),
    'workspace/engineering/very-long-project-directory-name',
  );

  uninstall();
});

test('borrowFocus suppresses inline editor blur while menu is open and respects intentional focus moves', () => {
  const doc = makeDocMock();
  let focusCalls = 0;
  const editor: BorrowFocusTargetLike = {
    isConnected: true,
    focus() {
      focusCalls += 1;
      doc.activeElement = editor;
    },
  };
  const menuItem = { id: 'menu-item' };
  const otherButton = { id: 'other-button' };

  doc.activeElement = editor;
  const handle = borrowFocus(editor, {
    doc,
    menuContainer: {
      contains(node) {
        return node === menuItem;
      },
    },
  });

  assert.equal(handle.active, true);
  assert.equal(isBorrowingFocus(editor), true);

  // Opening context menu triggers blur/focusout on editor -> must be intercepted
  assert.equal(doc.dispatch('blur', editor).stopped, true);
  assert.equal(doc.dispatch('focusout', editor).stopped, true);
  // Blur on unrelated element is NOT suppressed
  assert.equal(doc.dispatch('blur', otherButton).stopped, false);

  // Focus is inside menu when menu closes -> focus returns cleanly to editor
  doc.activeElement = menuItem;
  handle.release();
  assert.equal(handle.active, false);
  assert.equal(isBorrowingFocus(editor), false);
  assert.equal(focusCalls, 1);

  // If user intentionally moved focus to another control outside the menu, release must NOT hijack it
  const handle2 = borrowFocus(editor, { doc });
  doc.activeElement = otherButton;
  handle2.release();
  assert.equal(focusCalls, 1);
  assert.equal(doc.activeElement, otherButton);
});

test('closeMenuOnly single-layer guard and fromEnd anchor direction work on real Menu helpers', () => {
  assert.equal(resolveMenuAnchorDirection({ side: 'top', searchable: true }), true);
  assert.equal(resolveMenuAnchorDirection({ side: 'bottom', searchable: true }), false);
  assert.equal(resolveMenuAnchorDirection({ side: 'bottom', fromEnd: true }), true);
  assert.equal(resolveMenuAnchorDirection({ side: 'top', searchable: true, fromEnd: false }), false);

  let menuOpen = true;
  let parentSheetOpen = true;
  const menuNode = { id: 'menu-popup' };
  const outsideNode = { id: 'sheet-backdrop' };

  const guard = createCloseMenuOnlyGuard({
    isOpen: () => menuOpen,
    containsTarget: (target) => target === menuNode,
    closeMenu: () => {
      menuOpen = false;
    },
  });

  // Click inside menu does not close
  let stopped = false;
  assert.equal(
    guard.handleOutsidePointerDown({
      target: menuNode,
      stopPropagation() {
        stopped = true;
      },
    }),
    false,
  );
  assert.equal(menuOpen, true);
  assert.equal(stopped, false);

  // Click outside closes ONLY menu and stops propagation so parent sheet stays open
  assert.equal(
    guard.handleOutsidePointerDown({
      target: outsideNode,
      stopPropagation() {
        stopped = true;
      },
    }),
    true,
  );
  if (!stopped) parentSheetOpen = false;
  assert.equal(menuOpen, false);
  assert.equal(stopped, true);
  assert.equal(parentSheetOpen, true);

  // Reopen menu: IME Escape is ignored; normal Escape closes ONLY menu
  menuOpen = true;
  let escStopped = false;
  assert.equal(
    guard.handleEscapeKeyDown({
      key: 'Escape',
      isComposing: true,
      stopPropagation() {
        escStopped = true;
      },
      preventDefault() {},
    }),
    false,
  );
  assert.equal(menuOpen, true);

  assert.equal(
    guard.handleEscapeKeyDown({
      key: 'Escape',
      isComposing: false,
      stopPropagation() {
        escStopped = true;
      },
      preventDefault() {},
    }),
    true,
  );
  if (!escStopped) parentSheetOpen = false;
  assert.equal(menuOpen, false);
  assert.equal(escStopped, true);
  assert.equal(parentSheetOpen, true);
});

test('isKeyCaptureTarget isolates Escape inside data-captures-keys terminals and descendants', () => {
  const terminalHost = makeElement({
    tagName: 'DIV',
    attrs: { 'data-captures-keys': '' },
  });
  const terminalCanvas = makeElement({
    tagName: 'CANVAS',
    parentElement: terminalHost,
  });
  const normalButton = makeElement({
    tagName: 'BUTTON',
  });

  assert.equal(isKeyCaptureTarget(terminalHost), true);
  assert.equal(isKeyCaptureTarget(terminalCanvas), true);
  assert.equal(isKeyCaptureTarget(normalButton), false);
  assert.equal(isKeyCaptureTarget(null), false);
});
