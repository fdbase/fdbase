import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import {
  borrowFocus,
  createCloseMenuOnlyGuard,
  resolveMenuAnchorDirection,
  type BorrowFocusHandle,
  type CloseMenuOnlyEventLike,
  type CloseMenuOnlyGuardOptions,
  type MenuAnchorOptions,
} from '../lib/borrow-focus';
import { ensureCutTextInstalled } from '../lib/cut-text';
import './primitives.css';

export {
  Menu,
  Popover,
  type CloseMenuOnlyEventLike,
  type CloseMenuOnlyGuardOptions,
  type MenuAnchorOptions,
};

export interface ActionMenuProps {
  trigger: ReactNode;
  triggerLabel?: string;
  triggerClassName?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Pin search box near the trigger and start scrolled to the end when opening upward. */
  fromEnd?: boolean;
  /** Keep outside click / Escape dismissal scoped to this menu without closing parent Sheet/Dialog. */
  closeMenuOnly?: boolean;
  /** Optional inline editor element whose focus is borrowed while this menu is open. */
  borrowFocusTarget?: HTMLElement | null;
  /** Optional anchored search input inside the menu. */
  searchable?: boolean;
  searchPlaceholder?: string;
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  className?: string;
  children: ReactNode;
}

export function ActionMenu({
  trigger,
  triggerLabel,
  triggerClassName,
  side = 'bottom',
  align = 'end',
  sideOffset = 6,
  open,
  onOpenChange,
  fromEnd,
  closeMenuOnly = true,
  borrowFocusTarget,
  searchable = false,
  searchPlaceholder = '搜索…',
  searchValue,
  onSearchChange,
  className,
  children,
}: ActionMenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = typeof open === 'boolean';
  const isOpen = isControlled ? open : uncontrolledOpen;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const borrowHandleRef = useRef<BorrowFocusHandle | null>(null);

  useEffect(() => {
    ensureCutTextInstalled();
  }, []);

  const anchoredFromEnd = resolveMenuAnchorDirection({ side, fromEnd, searchable });

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange],
  );

  // Borrow inline editor focus while menu is open so right-click/menu open never blurs it.
  useEffect(() => {
    if (!isOpen || !borrowFocusTarget) return;
    const handle = borrowFocus(borrowFocusTarget, {
      menuContainer: popupRef.current,
    });
    borrowHandleRef.current = handle;
    return () => {
      handle.release();
      borrowHandleRef.current = null;
    };
  }, [isOpen, borrowFocusTarget]);

  // Single-layer dismissal: prevent outside click or Escape from closing a parent Sheet/Dialog.
  useEffect(() => {
    if (!isOpen || !closeMenuOnly || typeof document === 'undefined') return;
    const guard = createCloseMenuOnlyGuard({
      isOpen: () => isOpen,
      containsTarget: (target) =>
        Boolean(
          target instanceof Node &&
            (popupRef.current?.contains(target) || triggerRef.current?.contains(target)),
        ),
      closeMenu: () => handleOpenChange(false),
    });

    const onPointerDown = (event: PointerEvent) => {
      guard.handleOutsidePointerDown(event);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      guard.handleEscapeKeyDown(event);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen, closeMenuOnly, handleOpenChange]);

  // When opening upward (`fromEnd`), start scrolled to the bottom closest to the trigger.
  useLayoutEffect(() => {
    if (!isOpen || !anchoredFromEnd) return;
    const listEl = listRef.current;
    if (listEl) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }, [isOpen, anchoredFromEnd]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      handleOpenChange(false);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') {
      event.stopPropagation();
    }
  };

  const popupClass = [
    'tone-menu-popup',
    anchoredFromEnd ? 'tone-menu-popup--from-end' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Menu.Root open={isOpen} onOpenChange={handleOpenChange}>
      <Menu.Trigger ref={triggerRef} className={triggerClassName} aria-label={triggerLabel}>
        {trigger}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side={side} align={align} sideOffset={sideOffset}>
          <Menu.Popup ref={popupRef} className={popupClass}>
            {searchable ? (
              <div className="tone-menu-search">
                <input
                  type="text"
                  className="tone-menu-search-input"
                  placeholder={searchPlaceholder}
                  value={searchValue ?? ''}
                  onChange={(event) => onSearchChange?.(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  aria-label={searchPlaceholder}
                />
              </div>
            ) : null}
            <div ref={listRef} className="tone-menu-list">
              {children}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export interface ActionMenuItemProps {
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}

export function ActionMenuItem({
  onSelect,
  danger = false,
  disabled = false,
  className,
  children,
}: ActionMenuItemProps) {
  const classes = [
    'tone-menu-item',
    danger ? 'is-danger' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Menu.Item
      className={classes}
      disabled={disabled}
      onClick={onSelect}
    >
      {children}
    </Menu.Item>
  );
}
