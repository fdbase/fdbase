import { useState } from 'react';
import type { AuthResponse, SetupInitResponse } from '../api/types';
import { TooltipProvider } from '../primitives';
import { LoginView } from '../views/LoginView';
import { SetupView } from '../views/SetupView';
import { isStaticRemoteShellOrigin } from '../api/connectApi';
import { RemoteHostConnectShell } from './RemoteHostConnectShell';

export interface AppBootGateProps {
  bootState: string;
  siteName?: string | null;
  versionLabel: string;
  sessionExpired: boolean;
  bootError: string | null;
  resolvedTheme: 'light' | 'dark';
  onToggleTheme: () => void;
  onCompleteSetup: (res: SetupInitResponse) => void;
  onCompleteLogin: (res: AuthResponse) => void;
  onRetryLocalWorkspace: () => Promise<unknown>;
  onOpenTeamServerLauncher: () => Promise<unknown>;
}

export function AppBootGate({
  bootState,
  siteName,
  versionLabel,
  sessionExpired,
  bootError,
  resolvedTheme,
  onToggleTheme,
  onCompleteSetup,
  onCompleteLogin,
  onRetryLocalWorkspace,
  onOpenTeamServerLauncher,
}: AppBootGateProps) {
  const [remoteShellMode, setRemoteShellMode] = useState<'auto' | 'dismissed'>('auto');
  const initialPairUri =
    typeof window !== 'undefined' && window.location?.search
      ? new URLSearchParams(window.location.search).get('pair') ?? ''
      : '';

  if (
    remoteShellMode === 'auto' &&
    (bootState === 'unauthenticated' || bootState === 'setup') &&
    isStaticRemoteShellOrigin()
  ) {
    return (
      <TooltipProvider>
        <RemoteHostConnectShell
          initialPairUri={initialPairUri}
          onConnected={() => setRemoteShellMode('dismissed')}
          onCancel={() => setRemoteShellMode('dismissed')}
        />
      </TooltipProvider>
    );
  }

  if (bootState === 'loading' || bootState === 'local_starting') {
    return (
      <div className="app-boot-loading" role="status" aria-live="polite">
        <span className="app-boot-mark" aria-hidden="true">
          F
        </span>
        <p className="app-boot-text">
          {bootState === 'local_starting'
            ? '正在准备本机工作区…'
            : '正在连接 FDBase…'}
        </p>
      </div>
    );
  }

  if (bootState === 'local_failed') {
    return (
      <div className="app-boot-loading" role="alert" aria-live="assertive">
        <div className="app-boot-retry-card">
          <span className="app-boot-mark" aria-hidden="true">
            F
          </span>
          <h1 className="app-boot-retry-title">无法启动本机工作区</h1>
          <p className="app-boot-retry-desc">
            请稍后重试，或直接连接团队服务器继续工作。
          </p>
          <div className="app-boot-retry-actions">
            <button
              type="button"
              className="app-boot-retry-btn is-primary"
              onClick={() => void onRetryLocalWorkspace()}
            >
              重试
            </button>
            <button
              type="button"
              className="app-boot-retry-btn"
              onClick={() => void onOpenTeamServerLauncher()}
            >
              连接团队服务器
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (bootState === 'setup') {
    return (
      <TooltipProvider>
        <SetupView
          versionLabel={versionLabel}
          resolvedTheme={resolvedTheme}
          onToggleTheme={onToggleTheme}
          onComplete={onCompleteSetup}
        />
      </TooltipProvider>
    );
  }

  if (bootState === 'unauthenticated') {
    return (
      <TooltipProvider>
        <LoginView
          siteName={siteName}
          versionLabel={versionLabel}
          sessionExpired={sessionExpired}
          initialError={bootError}
          resolvedTheme={resolvedTheme}
          onToggleTheme={onToggleTheme}
          onComplete={onCompleteLogin}
        />
      </TooltipProvider>
    );
  }

  return null;
}
