import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Clock,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Moon,
  Sun,
} from 'lucide-react';
import { apiClient, humanizeApiError } from '../api/client';
import { login } from '../api/endpoints';
import type { AuthResponse, PublicOidcProvider } from '../api/types';
import { ActionTooltip } from '../primitives/BasePrimitives';
import './auth-views.css';

export interface LoginViewProps {
  siteName?: string | null;
  versionLabel?: string;
  sessionExpired?: boolean;
  initialError?: string | null;
  resolvedTheme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  onComplete: (res: AuthResponse) => void;
}

interface LoginFieldErrors {
  email?: string;
  password?: string;
}

type LoginPhase =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'oidc_redirecting'; slug: string }
  | { status: 'oidc_callback' };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OIDC_SLUG_STORAGE_KEY = 'fdbase.oidcSlug';

export function LoginView({
  siteName,
  versionLabel,
  sessionExpired = false,
  initialError = null,
  resolvedTheme = 'light',
  onToggleTheme,
  onComplete,
}: LoginViewProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [fieldErrors, setFieldErrors] = useState<LoginFieldErrors>({});
  const [serverError, setServerError] = useState<string | null>(initialError);
  const [phase, setPhase] = useState<LoginPhase>({ status: 'idle' });
  const [oidcProviders, setOidcProviders] = useState<PublicOidcProvider[]>([]);

  const isComposingRef = useRef(false);
  const callbackHandledRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  // Silently fetch enabled public OIDC providers (zero UI noise on empty/error).
  useEffect(() => {
    const controller = new AbortController();
    apiClient
      .listPublicOidcProviders(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted && Array.isArray(list)) {
          setOidcProviders(list);
        }
      })
      .catch(() => {
        // Keep SSO section hidden when OIDC is unavailable or unconfigured.
      });
    return () => controller.abort();
  }, []);

  // Exchange OIDC callback (?code=...&state=...) automatically on return.
  useEffect(() => {
    if (callbackHandledRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    if (!code || !state) return;

    let slug: string | null = null;
    try {
      slug = window.sessionStorage.getItem(OIDC_SLUG_STORAGE_KEY);
      window.sessionStorage.removeItem(OIDC_SLUG_STORAGE_KEY);
    } catch {
      slug = null;
    }

    if (!slug) {
      slug = params.get('provider');
    }

    callbackHandledRef.current = true;
    window.history.replaceState({}, '', window.location.pathname);

    if (!slug) {
      setServerError('无法识别单点登录提供方，请重新发起企业登录。');
      return;
    }

    setServerError(null);
    setPhase({ status: 'oidc_callback' });

    apiClient
      .completeOidcCallback(slug, code, state)
      .then((response) => {
        onCompleteRef.current(response);
      })
      .catch((err) => {
        setServerError(humanizeApiError(err));
        setPhase({ status: 'idle' });
      });
  }, []);

  const isBusy = phase.status !== 'idle';

  const validate = (): LoginFieldErrors => {
    const errors: LoginFieldErrors = {};
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      errors.email = '请输入邮箱地址。';
    } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
      errors.email = '请输入有效的邮箱格式。';
    }
    if (!password) {
      errors.password = '请输入登录密码。';
    }
    return errors;
  };

  const clearFieldError = (field: keyof LoginFieldErrors) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
    }
    if (serverError) {
      setServerError(null);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === 'Enter' &&
      (isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229)
    ) {
      event.preventDefault();
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isComposingRef.current || isBusy) return;

    const errors = validate();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setFieldErrors({});
    setServerError(null);
    setPhase({ status: 'submitting' });

    try {
      const response = await login({
        email: email.trim(),
        password,
      });
      onComplete(response);
    } catch (err) {
      setServerError(humanizeApiError(err));
      setPhase({ status: 'idle' });
    }
  };

  const handleStartOidc = async (provider: PublicOidcProvider) => {
    if (isBusy) return;
    setServerError(null);
    setPhase({ status: 'oidc_redirecting', slug: provider.slug });

    try {
      const redirectUri = `${window.location.origin}${window.location.pathname}`;
      const res = await apiClient.startOidcLogin(provider.slug, redirectUri);
      try {
        window.sessionStorage.setItem(OIDC_SLUG_STORAGE_KEY, provider.slug);
      } catch {
        // Ignore sessionStorage restrictions.
      }
      window.location.assign(res.authorization_url);
    } catch (err) {
      setServerError(humanizeApiError(err));
      setPhase({ status: 'idle' });
    }
  };

  const displaySite = siteName?.trim() || 'FDBase';

  return (
    <div className="auth-viewport">
      <div className="auth-topbar">
        <div className="auth-brand-pill">
          <span className="auth-brand-dot" aria-hidden="true" />
          <span>{displaySite}</span>
        </div>

        {onToggleTheme ? (
          <ActionTooltip
            label={resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'}
            side="bottom"
          >
            <button
              type="button"
              className="auth-theme-btn"
              onClick={onToggleTheme}
              aria-label={
                resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'
              }
            >
              {resolvedTheme === 'dark' ? (
                <Sun size={15} strokeWidth={1.75} />
              ) : (
                <Moon size={15} strokeWidth={1.75} />
              )}
            </button>
          </ActionTooltip>
        ) : null}
      </div>

      <main className="auth-card" aria-labelledby="login-title">
        <header className="auth-header">
          <h1 id="login-title" className="auth-title">
            登录 {displaySite}
          </h1>
          <p className="auth-subtitle">使用组织账号继续访问你的工作空间。</p>
        </header>

        {phase.status === 'oidc_callback' ? (
          <div
            className="auth-banner auth-banner-notice"
            role="status"
            aria-live="polite"
          >
            <Loader2
              size={15}
              strokeWidth={1.75}
              className="auth-banner-icon auth-spinner"
            />
            <span>正在完成企业单点登录验证…</span>
          </div>
        ) : null}

        {sessionExpired && !serverError && phase.status !== 'oidc_callback' ? (
          <div
            className="auth-banner auth-banner-notice"
            role="status"
            aria-live="polite"
          >
            <Clock
              size={15}
              strokeWidth={1.75}
              className="auth-banner-icon"
            />
            <span>当前会话已过期，请重新登录以继续操作。</span>
          </div>
        ) : null}

        {serverError ? (
          <div
            className="auth-banner auth-banner-error"
            role="alert"
            aria-live="polite"
          >
            <AlertCircle
              size={15}
              strokeWidth={1.75}
              className="auth-banner-icon"
            />
            <span>{serverError}</span>
          </div>
        ) : null}

        <form
          className="auth-form"
          onSubmit={handleSubmit}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          noValidate
        >
          <div className="auth-field">
            <label htmlFor="login-email" className="auth-label">
              邮箱
            </label>
            <input
              id="login-email"
              type="email"
              className="auth-input"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                clearFieldError('email');
              }}
              placeholder="name@company.com"
              autoComplete="email"
              autoFocus
              disabled={isBusy}
              aria-invalid={Boolean(fieldErrors.email)}
            />
            {fieldErrors.email ? (
              <p className="auth-field-error">{fieldErrors.email}</p>
            ) : null}
          </div>

          <div className="auth-field">
            <label htmlFor="login-password" className="auth-label">
              密码
            </label>
            <div className="auth-input-wrap">
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                className="auth-input auth-input-with-action"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  clearFieldError('password');
                }}
                placeholder="输入登录密码"
                autoComplete="current-password"
                disabled={isBusy}
                aria-invalid={Boolean(fieldErrors.password)}
              />
              <button
                type="button"
                className="auth-input-toggle"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                disabled={isBusy}
              >
                {showPassword ? (
                  <EyeOff size={15} strokeWidth={1.75} />
                ) : (
                  <Eye size={15} strokeWidth={1.75} />
                )}
              </button>
            </div>
            {fieldErrors.password ? (
              <p className="auth-field-error">{fieldErrors.password}</p>
            ) : null}
          </div>

          <button
            type="submit"
            className="auth-submit"
            disabled={isBusy}
          >
            {phase.status === 'submitting' ? (
              <>
                <Loader2
                  size={16}
                  strokeWidth={1.75}
                  className="auth-spinner"
                />
                <span>正在登录...</span>
              </>
            ) : (
              <span>登录</span>
            )}
          </button>
        </form>

        {oidcProviders.length > 0 ? (
          <section className="auth-sso-section" aria-label="企业单点登录">
            <div className="auth-sso-divider" aria-hidden="true">
              <span className="auth-sso-divider-line" />
              <span className="auth-sso-divider-text">或使用单点登录</span>
              <span className="auth-sso-divider-line" />
            </div>
            <div className="auth-sso-list">
              {oidcProviders.map((provider) => {
                const isRedirecting =
                  phase.status === 'oidc_redirecting' &&
                  phase.slug === provider.slug;
                return (
                  <button
                    key={provider.id}
                    type="button"
                    className="auth-sso-btn"
                    disabled={isBusy}
                    onClick={() => void handleStartOidc(provider)}
                  >
                    {isRedirecting ? (
                      <>
                        <Loader2
                          size={15}
                          strokeWidth={1.75}
                          className="auth-spinner"
                        />
                        <span>正在跳转至 {provider.display_name}…</span>
                      </>
                    ) : (
                      <>
                        <KeyRound size={15} strokeWidth={1.75} />
                        <span>使用 {provider.display_name} 登录</span>
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        <footer className="auth-footer">
          <span>会话受 Bearer JWT 保护</span>
          {versionLabel ? (
            <span className="tabular-nums">{versionLabel}</span>
          ) : null}
        </footer>
      </main>
    </div>
  );
}
