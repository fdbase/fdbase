import { useEffect, type ReactNode } from 'react';
import { ensureCutTextInstalled } from '../lib/cut-text';
import './primitives.css';

export type TextElement = 'span' | 'p' | 'h1' | 'h2' | 'h3' | 'label' | 'div';
export type TextSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export type TextWeight = 400 | 500 | 600;
export type TextTone = 'primary' | 'secondary' | 'muted' | 'danger' | 'accent';
export type TextTruncateMode = boolean | 'first' | 'whole';

export interface TextProps {
  as?: TextElement;
  size?: TextSize;
  weight?: TextWeight;
  tone?: TextTone;
  tabularNums?: boolean;
  truncate?: TextTruncateMode;
  growWords?: boolean;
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
  growWords = false,
  htmlFor,
  className,
  children,
}: TextProps) {
  useEffect(() => {
    ensureCutTextInstalled();
  }, []);

  const truncateClass =
    truncate === 'first'
      ? 'truncate-first'
      : truncate === 'whole'
        ? 'truncate-whole'
        : truncate
          ? 'tone-text--truncate truncate'
          : '';

  const classes = [
    'tone-text',
    `tone-text--${size}`,
    `tone-text--w${weight}`,
    `tone-text--${tone}`,
    tabularNums ? 'tone-text--tabular' : '',
    truncateClass,
    growWords ? 'grow-words' : '',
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
