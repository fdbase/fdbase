import type { ReactNode } from 'react';
import './primitives.css';

export type TextElement = 'span' | 'p' | 'h1' | 'h2' | 'h3' | 'label' | 'div';
export type TextSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export type TextWeight = 400 | 500 | 600;
export type TextTone = 'primary' | 'secondary' | 'muted' | 'danger' | 'accent';

export interface TextProps {
  as?: TextElement;
  size?: TextSize;
  weight?: TextWeight;
  tone?: TextTone;
  tabularNums?: boolean;
  truncate?: boolean;
  htmlFor?: string;
  className?: string;
  children: ReactNode;
}

export function Text({
  as: Component = 'span',
  size = 'md',
  weight = 400,
  tone = 'primary',
  tabularNums = false,
  truncate = false,
  htmlFor,
  className,
  children,
}: TextProps) {
  const classes = [
    'tone-text',
    `tone-text--${size}`,
    `tone-text--w${weight}`,
    `tone-text--${tone}`,
    tabularNums ? 'tone-text--tabular' : '',
    truncate ? 'tone-text--truncate' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  if (Component === 'label') {
    return (
      <label htmlFor={htmlFor} className={classes}>
        {children}
      </label>
    );
  }

  return <Component className={classes}>{children}</Component>;
}
