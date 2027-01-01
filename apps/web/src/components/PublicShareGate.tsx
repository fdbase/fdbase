import { lazy, Suspense } from 'react';
import {
  matchPublicFormShareToken,
  matchPublicShareToken,
} from '../lib/appSectionConfig';

const PublicShareView = lazy(() =>
  import('../views/PublicShareView').then((m) => ({
    default: m.PublicShareView,
  })),
);
const PublicFormShareView = lazy(() =>
  import('../views/PublicFormShareView').then((m) => ({
    default: m.PublicFormShareView,
  })),
);

export function resolvePublicShareGate(pathname: string) {
  const formToken = matchPublicFormShareToken(pathname);
  if (formToken) {
    return (
      <Suspense
        fallback={
          <div className="app-boot-loading" role="status" aria-live="polite">
            <span className="app-boot-mark" aria-hidden="true">F</span>
            <p className="app-boot-text">正在加载公开表单…</p>
          </div>
        }
      >
        <PublicFormShareView token={formToken} />
      </Suspense>
    );
  }
  const shareToken = matchPublicShareToken(pathname);
  if (shareToken) {
    return (
      <Suspense
        fallback={
          <div className="app-boot-loading" role="status" aria-live="polite">
            <span className="app-boot-mark" aria-hidden="true">F</span>
            <p className="app-boot-text">正在加载分享内容…</p>
          </div>
        }
      >
        <PublicShareView token={shareToken} />
      </Suspense>
    );
  }
  return null;
}
