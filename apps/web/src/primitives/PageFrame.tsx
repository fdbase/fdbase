import type { ReactNode } from 'react';
import './primitives.css';

export interface PageFrameProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  sidebar?: ReactNode;
  footer?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function PageFrame({
  title,
  subtitle,
  actions,
  sidebar,
  footer,
  className,
  children,
}: PageFrameProps) {
  const frameClass = className
    ? `tone-page-frame ${className}`
    : 'tone-page-frame';
  const showHeader = Boolean(title || subtitle || actions);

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
          <aside className="tone-page-frame-sidebar">{sidebar}</aside>
        ) : null}
        <div className="tone-page-frame-body">{children}</div>
      </div>

      {footer ? (
        <footer className="tone-page-frame-footer">{footer}</footer>
      ) : null}
    </div>
  );
}
