import type { ReactNode } from 'react';
import './primitives.css';

export interface PageFrameProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  sidebar?: ReactNode;
  footer?: ReactNode;
  scrollEdges?: boolean;
  className?: string;
  children: ReactNode;
}

export function PageFrame({
  title,
  subtitle,
  actions,
  sidebar,
  footer,
  scrollEdges = true,
  className,
  children,
}: PageFrameProps) {
  const frameClass = className
    ? `tone-page-frame ${className}`
    : 'tone-page-frame';
  const showHeader = Boolean(title || subtitle || actions);
  const sidebarClass = scrollEdges
    ? 'tone-page-frame-sidebar scroll-edges'
    : 'tone-page-frame-sidebar';
  const bodyClass = scrollEdges
    ? 'tone-page-frame-body scroll-edges'
    : 'tone-page-frame-body';

  return (
    <div className={frameClass}>
      {showHeader ? (
        <header className="tone-page-frame-header">
          <div className="tone-page-frame-heading">
            {title ? <h1 className="tone-page-frame-title">{title}</h1> : null}
            {subtitle ? (
              <div className="tone-page-frame-subtitle">{subtitle}</div>
            ) : null}
          </div>
          {actions ? (
            <div className="tone-page-frame-actions">{actions}</div>
          ) : null}
        </header>
      ) : null}

      <div className="tone-page-frame-content">
        {sidebar ? (
          <aside className={sidebarClass}>
            {scrollEdges ? (
              <div className="scroll-edge scroll-edge--top" aria-hidden="true" />
            ) : null}
            {sidebar}
            {scrollEdges ? (
              <div className="scroll-edge scroll-edge--bottom" aria-hidden="true" />
            ) : null}
          </aside>
        ) : null}
        <div className={bodyClass}>
          {scrollEdges ? (
            <div className="scroll-edge scroll-edge--top" aria-hidden="true" />
          ) : null}
          {children}
          {scrollEdges ? (
            <div className="scroll-edge scroll-edge--bottom" aria-hidden="true" />
          ) : null}
        </div>
      </div>

      {footer ? (
        <footer className="tone-page-frame-footer">{footer}</footer>
      ) : null}
    </div>
  );
}
