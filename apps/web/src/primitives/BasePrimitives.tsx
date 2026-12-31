import type { ReactNode } from 'react';
import { Tooltip } from '@base-ui/react/tooltip';
import { Switch } from '@base-ui/react/switch';
import './primitives.css';

export function TooltipProvider({ children }: { children: ReactNode }) {
  return <Tooltip.Provider delay={280}>{children}</Tooltip.Provider>;
}

interface ActionTooltipProps {
  label: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  children: ReactNode;
}

export function ActionTooltip({
  label,
  side = 'right',
  children,
}: ActionTooltipProps) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={(props) => (
          <span {...props} className="base-tooltip-trigger">
            {children}
          </span>
        )}
      />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={8}>
          <Tooltip.Popup className="base-tooltip-popup">{label}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

interface BaseSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  ariaLabel: string;
}

export function BaseSwitch({
  checked,
  onCheckedChange,
  ariaLabel,
}: BaseSwitchProps) {
  return (
    <Switch.Root
      className="base-switch-root"
      checked={checked}
      onCheckedChange={onCheckedChange}
      aria-label={ariaLabel}
    >
      <Switch.Thumb className="base-switch-thumb" />
    </Switch.Root>
  );
}
