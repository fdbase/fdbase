import type { ReactNode } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import './primitives.css';

export { Menu, Popover };

export interface ActionMenuProps {
  trigger: ReactNode;
  triggerLabel?: string;
  triggerClassName?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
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
  className,
  children,
}: ActionMenuProps) {
  const popupClass = className
    ? `tone-menu-popup ${className}`
    : 'tone-menu-popup';

  return (
    <Menu.Root open={open} onOpenChange={onOpenChange}>
      <Menu.Trigger className={triggerClassName} aria-label={triggerLabel}>
        {trigger}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side={side} align={align} sideOffset={sideOffset}>
          <Menu.Popup className={popupClass}>{children}</Menu.Popup>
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
