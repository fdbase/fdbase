import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { humanizeApiError, setStoredToken } from '../api/client';
import { createProvider, initSetup, testProvider } from '../api/endpoints';
import type { ProviderKind, SetupInitResponse } from '../api/types';
import { ActionTooltip, Select } from '../primitives';
import {
  PROVIDER_KIND_LABELS,
  PROVIDER_KIND_OPTIONS,
  PROVIDER_URL_PLACEHOLDERS,
  analyzeApiKeyInput,
  analyzePastedBaseUrl,
  formatProviderTestErrorCode,
  resolveProviderEndpointPreview,
  resolveProviderTestRemediation,
  type PastedBaseUrlAssist,
} from './settings/providerUrlAssist';
import './settings/provider-align.css';
import './auth-views.css';

export interface SetupViewProps {
  versionLabel?: string;
  resolvedTheme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  onComplete: (res: SetupInitResponse) => void;
}

type SetupProviderProtocol = ProviderKind;

interface SetupFieldErrors {
  site_name?: string;
  admin_email?: string;
  admin_display_name?: string;
  admin_password?: string;
  default_space_name?: string;
  provider_name?: string;
  provider_base_url?: string;
  provider_default_model?: string;
}

type SetupPhase =
  | { kind: 'idle' }
  | { kind: 'initializing' }
  | { kind: 'creating_provider'; setupRes: SetupInitResponse }
  | {
      kind: 'testing_provider';
      setupRes: SetupInitResponse;
      providerId: string;
    }
  | {
      kind: 'provider_ready';
      setupRes: SetupInitResponse;
      latencyMs: number;
      ttftMs?: number | null;
      message: string;
    }
  | {
      kind: 'provider_failed';
      setupRes: SetupInitResponse;
      providerId?: string;
      reason: string;
      errorBadge?: string | null;
      remediation?: string | null;
    };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PROVIDER_DEFAULTS: Record<
  SetupProviderProtocol,
  { name: string; model: string; apiKind: ProviderKind }
> = {
  openai_compatible: {
    name: 'OpenAI 兼容服务',
    model: 'gpt-4.1',
    apiKind: 'openai_compatible',
  },
  openai_responses: {
    name: 'OpenAI Responses',
    model: 'gpt-5',
    apiKind: 'openai_responses',
  },
  anthropic: {
    name: 'Anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKind: 'anthropic',
  },
  gemini: {
    name: 'Gemini',
    model: 'gemini-2.5-pro',
    apiKind: 'gemini',
  },
  ollama: {
    name: 'Ollama 本地模型',
    model: 'qwen2.5:14b',
    apiKind: 'ollama',
  },
};

export function SetupView({
  versionLabel,
  resolvedTheme = 'light',
  onToggleTheme,
  onComplete,
}: SetupViewProps) {
  const [siteName, setSiteName] = useState('FDBase');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminDisplayName, setAdminDisplayName] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [defaultSpaceName, setDefaultSpaceName] = useState('默认空间');
  const [passwordVisibility, setPasswordVisibility] = useState<
    'hidden' | 'visible'
  >('hidden');

  const [providerSection, setProviderSection] = useState<
    'collapsed' | 'expanded'
  >('collapsed');
  const [providerName, setProviderName] = useState(
    PROVIDER_DEFAULTS.openai_compatible.name,
  );
  const [providerProtocol, setProviderProtocol] =
    useState<SetupProviderProtocol>('openai_compatible');
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerDefaultModel, setProviderDefaultModel] = useState(
    PROVIDER_DEFAULTS.openai_compatible.model,
  );
  const [providerApiKey, setProviderApiKey] = useState('');
  const [urlPasteAssist, setUrlPasteAssist] =
    useState<PastedBaseUrlAssist | null>(null);
  const [keyKindHint, setKeyKindHint] = useState<ProviderKind | null>(null);

  const [fieldErrors, setFieldErrors] = useState<SetupFieldErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [setupPhase, setSetupPhase] = useState<SetupPhase>({ kind: 'idle' });

  const isComposingRef = useRef(false);
  const redirectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
      }
    };
  }, []);

  const isBusy =
    setupPhase.kind === 'initializing' ||
    setupPhase.kind === 'creating_provider' ||
    setupPhase.kind === 'testing_provider';

  const setupCompleted =
    setupPhase.kind === 'creating_provider' ||
    setupPhase.kind === 'testing_provider' ||
    setupPhase.kind === 'provider_ready' ||
    setupPhase.kind === 'provider_failed';

  const providerEnabled = providerSection === 'expanded';

  const validate = (): SetupFieldErrors => {
    const errors: SetupFieldErrors = {};
    if (!siteName.trim()) {
      errors.site_name = '请输入站点名称。';
    }
    const email = adminEmail.trim();
    if (!email) {
      errors.admin_email = '请输入管理员邮箱。';
    } else if (!EMAIL_PATTERN.test(email)) {
      errors.admin_email = '请输入有效的邮箱地址。';
    }
    if (!adminDisplayName.trim()) {
      errors.admin_display_name = '请输入管理员显示名。';
    }
    if (adminPassword.length < 8) {
      errors.admin_password = '密码至少需要 8 位字符。';
    }
    if (!defaultSpaceName.trim()) {
      errors.default_space_name = '请输入默认空间名称。';
    }
    if (providerEnabled) {
      if (!providerName.trim()) {
        errors.provider_name = '请输入模型服务名称。';
      }
      if (!providerBaseUrl.trim()) {
        errors.provider_base_url = '请输入模型服务 Base URL。';
      }
      if (!providerDefaultModel.trim()) {
        errors.provider_default_model = '请输入默认模型标识。';
      }
    }
    return errors;
  };

  const clearFieldError = (field: keyof SetupFieldErrors) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
    }
    if (serverError) {
      setServerError(null);
    }
  };

  const handleProtocolChange = (nextProtocol: SetupProviderProtocol) => {
    const prevDefaults = PROVIDER_DEFAULTS[providerProtocol];
    const nextDefaults = PROVIDER_DEFAULTS[nextProtocol];
    setProviderProtocol(nextProtocol);
    setKeyKindHint(null);
    if (!providerName.trim() || providerName === prevDefaults.name) {
      setProviderName(nextDefaults.name);
    }
    if (
      !providerDefaultModel.trim() ||
      providerDefaultModel === prevDefaults.model
    ) {
      setProviderDefaultModel(nextDefaults.model);
    }
  };

  const handleBaseUrlPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzePastedBaseUrl(pasted, providerProtocol);
    if (!assist.strippedSuffix && !assist.suggestedKind) return;
    event.preventDefault();
    setProviderBaseUrl(assist.normalizedUrl);
    if (assist.extractedModel && !providerDefaultModel.trim()) {
      setProviderDefaultModel(assist.extractedModel);
    }
    clearFieldError('provider_base_url');
    setUrlPasteAssist(assist);
  };

  const handleApiKeyPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const assist = analyzeApiKeyInput(pasted, providerProtocol);
    if (assist.wasCleaned) {
      event.preventDefault();
      setProviderApiKey(assist.cleanedKey);
    }
    setKeyKindHint(assist.suggestedKind);
  };

  const endpointPreview = resolveProviderEndpointPreview(
    providerProtocol,
    providerBaseUrl,
    providerDefaultModel,
  );

  const runProviderVerification = async (
    setupRes: SetupInitResponse,
    existingProviderId?: string,
  ) => {
    let providerId = existingProviderId;

    if (!providerId) {
      setSetupPhase({ kind: 'creating_provider', setupRes });
      try {
        const created = await createProvider({
          name: providerName.trim(),
          kind: PROVIDER_DEFAULTS[providerProtocol].apiKind,
          base_url: providerBaseUrl.trim(),
          default_model: providerDefaultModel.trim(),
          models: [providerDefaultModel.trim()],
          api_key: providerApiKey.trim() || null,
          is_default: true,
          enabled: true,
        });
        providerId = created.id;
      } catch (err) {
        setSetupPhase({
          kind: 'provider_failed',
          setupRes,
          reason: humanizeApiError(err),
        });
        return;
      }
    }

    setSetupPhase({ kind: 'testing_provider', setupRes, providerId });
    try {
      const testRes = await testProvider(providerId);
      if (testRes.ok) {
        setSetupPhase({
          kind: 'provider_ready',
          setupRes,
          latencyMs: testRes.latency_ms,
          ttftMs: testRes.ttft_ms ?? null,
          message: testRes.message,
        });
        redirectTimerRef.current = window.setTimeout(() => {
          onComplete(setupRes);
        }, 900);
      } else {
        setSetupPhase({
          kind: 'provider_failed',
          setupRes,
          providerId,
          reason: testRes.message || '模型服务连通性验证未通过。',
          errorBadge: formatProviderTestErrorCode(testRes),
          remediation: resolveProviderTestRemediation(
            testRes,
            providerProtocol,
          ),
        });
      }
    } catch (err) {
      setSetupPhase({
        kind: 'provider_failed',
        setupRes,
        providerId,
        reason: humanizeApiError(err),
      });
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

    if (setupPhase.kind === 'provider_failed') {
      await runProviderVerification(setupPhase.setupRes, setupPhase.providerId);
      return;
    }

    if (setupPhase.kind === 'provider_ready') {
      onComplete(setupPhase.setupRes);
      return;
    }

    const errors = validate();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setFieldErrors({});
    setServerError(null);
    setSetupPhase({ kind: 'initializing' });

    try {
      const response = await initSetup({
        site_name: siteName.trim(),
        admin_email: adminEmail.trim(),
        admin_display_name: adminDisplayName.trim(),
        admin_password: adminPassword,
        default_space_name: defaultSpaceName.trim(),
      });

      if (!providerEnabled) {
        setSetupPhase({ kind: 'idle' });
        onComplete(response);
        return;
      }

      setStoredToken(response.token);
      await runProviderVerification(response);
    } catch (err) {
      setServerError(humanizeApiError(err));
      setSetupPhase({ kind: 'idle' });
    }
  };

  const submitLabel =
    setupPhase.kind === 'initializing'
      ? '正在初始化管理员账号…'
      : setupPhase.kind === 'creating_provider'
        ? '正在保存模型服务…'
        : setupPhase.kind === 'testing_provider'
          ? '正在测试模型连通性…'
          : setupPhase.kind === 'provider_ready'
            ? '立即进入工作台'
            : providerEnabled
              ? '完成初始化并测试连通性'
              : '完成初始化并进入';

  return (
    <div className="auth-viewport">
      <div className="auth-topbar">
        <div className="auth-brand-pill">
          <span className="auth-brand-dot" aria-hidden="true" />
          <span>FDBase</span>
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

      <main className="auth-card auth-card-setup" aria-labelledby="setup-title">
        <header className="auth-header">
          <span className="auth-badge">
            <ShieldCheck size={13} strokeWidth={1.75} />
            <span>首次初始化</span>
          </span>
          <h1 id="setup-title" className="auth-title">
            配置你的工作台
          </h1>
          <p className="auth-subtitle">
            创建首个管理员账号与默认隔离空间，完成后即刻进入 FDBase。
          </p>
        </header>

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

        {setupPhase.kind === 'provider_ready' ? (
          <div
            className="auth-banner auth-banner-success"
            role="status"
            aria-live="polite"
          >
            <CheckCircle2
              size={15}
              strokeWidth={1.75}
              className="auth-banner-icon"
            />
            <span>
              模型服务连通测试通过（
              <span className="tabular-nums">
                {typeof setupPhase.ttftMs === 'number'
                  ? `TTFT ${setupPhase.ttftMs}ms · 总耗时 ${setupPhase.latencyMs}ms`
                  : `${setupPhase.latencyMs}ms`}
              </span>
              ），正在进入工作台…
            </span>
          </div>
        ) : null}

        {setupPhase.kind === 'provider_failed' ? (
          <div
            className="auth-provider-result is-failed"
            role="alert"
            aria-live="polite"
          >
            <div className="auth-provider-result-head">
              <AlertCircle
                size={15}
                strokeWidth={1.75}
                className="auth-banner-icon"
              />
              <span>
                管理员与默认空间已初始化成功，但模型服务连通测试失败：
                {setupPhase.errorBadge ? `[${setupPhase.errorBadge}] ` : ''}
                {setupPhase.reason}
              </span>
            </div>
            {setupPhase.remediation ? (
              <p className="provider-setup-remediation">
                修复建议：{setupPhase.remediation}
              </p>
            ) : null}
            <div className="auth-provider-result-actions">
              <button
                type="button"
                className="auth-secondary-btn"
                onClick={() =>
                  void runProviderVerification(
                    setupPhase.setupRes,
                    setupPhase.providerId,
                  )
                }
              >
                <RefreshCw size={13} strokeWidth={1.75} />
                <span>重试测试</span>
              </button>
              <button
                type="button"
                className="auth-continue-btn"
                onClick={() => onComplete(setupPhase.setupRes)}
              >
                仍进入工作台，稍后在设置调整
              </button>
            </div>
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
          <div className="auth-field-row">
            <div className="auth-field">
              <label htmlFor="setup-site-name" className="auth-label">
                站点名称
              </label>
              <input
                id="setup-site-name"
                type="text"
                className="auth-input"
                value={siteName}
                onChange={(e) => {
                  setSiteName(e.target.value);
                  clearFieldError('site_name');
                }}
                placeholder="FDBase"
                autoComplete="organization"
                disabled={isBusy || setupCompleted}
                aria-invalid={Boolean(fieldErrors.site_name)}
              />
              {fieldErrors.site_name ? (
                <p className="auth-field-error">{fieldErrors.site_name}</p>
              ) : null}
            </div>

            <div className="auth-field">
              <label htmlFor="setup-space-name" className="auth-label">
                默认空间名称
              </label>
              <input
                id="setup-space-name"
                type="text"
                className="auth-input"
                value={defaultSpaceName}
                onChange={(e) => {
                  setDefaultSpaceName(e.target.value);
                  clearFieldError('default_space_name');
                }}
                placeholder="默认空间"
                disabled={isBusy || setupCompleted}
                aria-invalid={Boolean(fieldErrors.default_space_name)}
              />
              {fieldErrors.default_space_name ? (
                <p className="auth-field-error">
                  {fieldErrors.default_space_name}
                </p>
              ) : null}
            </div>
          </div>

          <div className="auth-field">
            <label htmlFor="setup-email" className="auth-label">
              管理员邮箱
            </label>
            <input
              id="setup-email"
              type="email"
              className="auth-input"
              value={adminEmail}
              onChange={(e) => {
                setAdminEmail(e.target.value);
                clearFieldError('admin_email');
              }}
              placeholder="admin@company.com"
              autoComplete="email"
              autoFocus
              disabled={isBusy || setupCompleted}
              aria-invalid={Boolean(fieldErrors.admin_email)}
            />
            {fieldErrors.admin_email ? (
              <p className="auth-field-error">{fieldErrors.admin_email}</p>
            ) : null}
          </div>

          <div className="auth-field">
            <label htmlFor="setup-display-name" className="auth-label">
              管理员显示名
            </label>
            <input
              id="setup-display-name"
              type="text"
              className="auth-input"
              value={adminDisplayName}
              onChange={(e) => {
                setAdminDisplayName(e.target.value);
                clearFieldError('admin_display_name');
              }}
              placeholder="例如：陈明"
              autoComplete="name"
              disabled={isBusy || setupCompleted}
              aria-invalid={Boolean(fieldErrors.admin_display_name)}
            />
            {fieldErrors.admin_display_name ? (
              <p className="auth-field-error">
                {fieldErrors.admin_display_name}
              </p>
            ) : null}
          </div>

          <div className="auth-field">
            <div className="auth-label-row">
              <label htmlFor="setup-password" className="auth-label">
                管理员密码
              </label>
              <span className="auth-hint tabular-nums">至少 8 位字符</span>
            </div>
            <div className="auth-input-wrap">
              <input
                id="setup-password"
                type={passwordVisibility === 'visible' ? 'text' : 'password'}
                className="auth-input auth-input-with-action"
                value={adminPassword}
                onChange={(e) => {
                  setAdminPassword(e.target.value);
                  clearFieldError('admin_password');
                }}
                placeholder="输入高强度密码"
                autoComplete="new-password"
                disabled={isBusy || setupCompleted}
                aria-invalid={Boolean(fieldErrors.admin_password)}
              />
              <button
                type="button"
                className="auth-input-toggle"
                onClick={() =>
                  setPasswordVisibility((prev) =>
                    prev === 'visible' ? 'hidden' : 'visible',
                  )
                }
                aria-label={
                  passwordVisibility === 'visible' ? '隐藏密码' : '显示密码'
                }
                disabled={isBusy || setupCompleted}
              >
                {passwordVisibility === 'visible' ? (
                  <EyeOff size={15} strokeWidth={1.75} />
                ) : (
                  <Eye size={15} strokeWidth={1.75} />
                )}
              </button>
            </div>
            {fieldErrors.admin_password ? (
              <p className="auth-field-error">{fieldErrors.admin_password}</p>
            ) : null}
          </div>

          <div className="auth-optional-panel">
            <button
              type="button"
              className="auth-optional-toggle"
              aria-expanded={providerEnabled}
              disabled={isBusy || setupCompleted}
              onClick={() =>
                setProviderSection((prev) =>
                  prev === 'expanded' ? 'collapsed' : 'expanded',
                )
              }
            >
              <span className="auth-optional-toggle-title">
                {providerEnabled ? (
                  <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>配置首个模型服务（可选）</span>
              </span>
              <span className="auth-optional-toggle-meta">
                {providerEnabled ? '初始化后自动测试连通' : '稍后配置'}
              </span>
            </button>

            {providerEnabled ? (
              <div className="auth-optional-body">
                <div className="auth-field-row">
                  <div className="auth-field">
                    <label htmlFor="setup-provider-name" className="auth-label">
                      服务名称
                    </label>
                    <input
                      id="setup-provider-name"
                      type="text"
                      className="auth-input"
                      value={providerName}
                      onChange={(e) => {
                        setProviderName(e.target.value);
                        clearFieldError('provider_name');
                      }}
                      placeholder="例如：OpenAI"
                      disabled={isBusy}
                      aria-invalid={Boolean(fieldErrors.provider_name)}
                    />
                    {fieldErrors.provider_name ? (
                      <p className="auth-field-error">
                        {fieldErrors.provider_name}
                      </p>
                    ) : null}
                  </div>

                  <div className="auth-field">
                    <label
                      htmlFor="setup-provider-protocol"
                      className="auth-label"
                    >
                      协议类型
                    </label>
                    <Select
                      id="setup-provider-protocol"
                      ariaLabel="协议类型"
                      className="auth-select"
                      value={providerProtocol}
                      onChange={(val) =>
                        handleProtocolChange(val as SetupProviderProtocol)
                      }
                      disabled={isBusy}
                      options={[...PROVIDER_KIND_OPTIONS]}
                    />
                  </div>
                </div>

                <div className="auth-field">
                  <label
                    htmlFor="setup-provider-base-url"
                    className="auth-label"
                  >
                    Base URL
                  </label>
                  <input
                    id="setup-provider-base-url"
                    type="url"
                    className="auth-input"
                    value={providerBaseUrl}
                    onPaste={handleBaseUrlPaste}
                    onChange={(e) => {
                      setUrlPasteAssist(null);
                      setProviderBaseUrl(e.target.value);
                      clearFieldError('provider_base_url');
                    }}
                    placeholder={PROVIDER_URL_PLACEHOLDERS[providerProtocol]}
                    disabled={isBusy}
                    aria-invalid={Boolean(fieldErrors.provider_base_url)}
                  />
                  {fieldErrors.provider_base_url ? (
                    <p className="auth-field-error">
                      {fieldErrors.provider_base_url}
                    </p>
                  ) : null}

                  {urlPasteAssist ? (
                    <div className="provider-assist-banner" role="status">
                      <span>
                        {urlPasteAssist.strippedSuffix
                          ? `已自动剥离尾路径 ${urlPasteAssist.strippedSuffix}`
                          : '已识别粘贴地址格式'}
                      </span>
                      <div className="provider-assist-actions">
                        {urlPasteAssist.suggestedKind ? (
                          <button
                            type="button"
                            className="provider-assist-btn"
                            onClick={() => {
                              if (urlPasteAssist.suggestedKind) {
                                handleProtocolChange(
                                  urlPasteAssist.suggestedKind,
                                );
                              }
                              setUrlPasteAssist((prev) =>
                                prev ? { ...prev, suggestedKind: null } : null,
                              );
                            }}
                          >
                            切换为{' '}
                            {PROVIDER_KIND_LABELS[urlPasteAssist.suggestedKind]}
                          </button>
                        ) : null}
                        {urlPasteAssist.strippedSuffix ? (
                          <button
                            type="button"
                            className="provider-assist-btn"
                            onClick={() => {
                              setProviderBaseUrl(urlPasteAssist.originalUrl);
                              setUrlPasteAssist(null);
                            }}
                          >
                            还原原址
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {endpointPreview ? (
                    <div className="provider-url-preview">
                      <div className="provider-url-preview-head">
                        <span className="provider-url-preview-label">
                          最终请求路径预览
                        </span>
                        <span className="provider-url-preview-tag">
                          {endpointPreview.mode === 'version_preserved'
                            ? '保留自定义版本前缀'
                            : endpointPreview.mode === 'exact'
                              ? '原址直连（#）'
                              : endpointPreview.mode === 'mock'
                                ? '本地模拟'
                                : endpointPreview.mode === 'already_complete'
                                  ? '完整端点（防双拼）'
                                  : '自动补齐默认版本段'}
                        </span>
                      </div>
                      <code className="provider-url-preview-code">
                        {endpointPreview.endpointUrl}
                      </code>
                    </div>
                  ) : null}
                </div>

                <div className="auth-field-row">
                  <div className="auth-field">
                    <label
                      htmlFor="setup-provider-model"
                      className="auth-label"
                    >
                      默认模型
                    </label>
                    <input
                      id="setup-provider-model"
                      type="text"
                      className="auth-input"
                      value={providerDefaultModel}
                      onChange={(e) => {
                        setProviderDefaultModel(e.target.value);
                        clearFieldError('provider_default_model');
                      }}
                      placeholder={PROVIDER_DEFAULTS[providerProtocol].model}
                      disabled={isBusy}
                      aria-invalid={Boolean(fieldErrors.provider_default_model)}
                    />
                    {fieldErrors.provider_default_model ? (
                      <p className="auth-field-error">
                        {fieldErrors.provider_default_model}
                      </p>
                    ) : null}
                  </div>

                  <div className="auth-field">
                    <label
                      htmlFor="setup-provider-key"
                      className="auth-label"
                    >
                      API Key
                    </label>
                    <input
                      id="setup-provider-key"
                      type="password"
                      className="auth-input"
                      value={providerApiKey}
                      onPaste={handleApiKeyPaste}
                      onChange={(e) => {
                        const value = e.target.value;
                        setProviderApiKey(value);
                        setKeyKindHint(
                          analyzeApiKeyInput(value, providerProtocol)
                            .suggestedKind,
                        );
                      }}
                      placeholder={
                        providerProtocol === 'ollama' ? '本地可留空' : 'sk-...'
                      }
                      autoComplete="off"
                      disabled={isBusy}
                    />
                    {keyKindHint ? (
                      <div className="provider-assist-banner" role="status">
                        <span>
                          检测到密钥前缀更符合{' '}
                          {PROVIDER_KIND_LABELS[keyKindHint]} 协议
                        </span>
                        <button
                          type="button"
                          className="provider-assist-btn"
                          onClick={() => {
                            handleProtocolChange(keyKindHint);
                            setKeyKindHint(null);
                          }}
                        >
                          切换协议
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          {setupPhase.kind !== 'provider_failed' ? (
            <button type="submit" className="auth-submit" disabled={isBusy}>
              {isBusy ? (
                <>
                  <Loader2
                    size={16}
                    strokeWidth={1.75}
                    className="auth-spinner"
                  />
                  <span>{submitLabel}</span>
                </>
              ) : (
                <span>{submitLabel}</span>
              )}
            </button>
          ) : null}
        </form>

        <footer className="auth-footer">
          <span>单实例安全底座 · Argon2id</span>
          {versionLabel ? (
            <span className="tabular-nums">{versionLabel}</span>
          ) : null}
        </footer>
      </main>
    </div>
  );
}
