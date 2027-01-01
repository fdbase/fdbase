import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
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
import type {
  ProviderKind,
  ProviderTestResponse,
  SetupInitResponse,
} from '../api/types';
import {
  analyzeSmartPasteBaseUrl,
  buildDesensitizedProviderDiagnostic,
  detectApiKeyProtocolMismatch,
  findProviderPreset,
  PROVIDER_KIND_LABELS,
  PROVIDER_MODEL_PLACEHOLDERS,
  PROVIDER_PRESETS,
  PROVIDER_PROTOCOLS,
  PROVIDER_URL_PLACEHOLDERS,
  resolveProviderEndpointPreview,
  sanitizeApiKeyInput,
  type SmartPasteAssist,
} from '../hooks/providerPresets';
import { ActionTooltip, Select } from '../primitives';
import './auth-views.css';

export interface SetupViewProps {
  versionLabel?: string;
  resolvedTheme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  onComplete: (res: SetupInitResponse) => void;
}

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
      testResult?: ProviderTestResponse;
    };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PROTOCOL_DEFAULTS: Record<
  ProviderKind,
  { name: string; model: string; baseUrl: string }
> = {
  openai_compatible: {
    name: 'OpenAI 兼容服务',
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
  },
  openai_responses: {
    name: 'OpenAI Responses',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
  },
  anthropic: {
    name: 'Anthropic Claude',
    model: 'claude-sonnet-4-20250514',
    baseUrl: 'https://api.anthropic.com',
  },
  gemini: {
    name: 'Google Gemini',
    model: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  ollama: {
    name: 'Ollama 本地模型',
    model: 'qwen2.5:14b',
    baseUrl: 'http://localhost:11434',
  },
};

const QUICK_SETUP_PRESETS = PROVIDER_PRESETS.slice(0, 8);

async function copyDiagnosticText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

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
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [providerName, setProviderName] = useState(
    PROTOCOL_DEFAULTS.openai_compatible.name,
  );
  const [providerProtocol, setProviderProtocol] =
    useState<ProviderKind>('openai_compatible');
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerDefaultModel, setProviderDefaultModel] = useState(
    PROTOCOL_DEFAULTS.openai_compatible.model,
  );
  const [providerApiKey, setProviderApiKey] = useState('');
  const [smartPasteAssist, setSmartPasteAssist] =
    useState<SmartPasteAssist | null>(null);
  const [keySanitizeNotice, setKeySanitizeNotice] = useState<string | null>(
    null,
  );
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);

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

  const endpointPreview = useMemo(
    () =>
      resolveProviderEndpointPreview(
        providerBaseUrl,
        providerProtocol,
        providerDefaultModel,
      ),
    [providerBaseUrl, providerDefaultModel, providerProtocol],
  );

  const keyMismatchWarning = useMemo(
    () => detectApiKeyProtocolMismatch(providerApiKey, providerProtocol),
    [providerApiKey, providerProtocol],
  );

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

  const handleApplyPreset = (presetId: string) => {
    const preset = findProviderPreset(presetId);
    if (!preset) return;
    setSelectedPresetId(preset.id);
    setProviderName(preset.label);
    setProviderProtocol(preset.kind);
    setProviderBaseUrl(preset.baseUrl);
    setProviderDefaultModel(preset.defaultModel);
    setSmartPasteAssist(null);
    clearFieldError('provider_name');
    clearFieldError('provider_base_url');
    clearFieldError('provider_default_model');
  };

  const handleProtocolChange = (nextProtocol: ProviderKind) => {
    const prevDefaults = PROTOCOL_DEFAULTS[providerProtocol];
    const nextDefaults = PROTOCOL_DEFAULTS[nextProtocol];
    setProviderProtocol(nextProtocol);
    if (!providerName.trim() || providerName === prevDefaults.name) {
      setProviderName(nextDefaults.name);
    }
    if (
      !providerDefaultModel.trim() ||
      providerDefaultModel === prevDefaults.model
    ) {
      setProviderDefaultModel(nextDefaults.model);
    }
    if (!providerBaseUrl.trim() || providerBaseUrl === prevDefaults.baseUrl) {
      setProviderBaseUrl(nextDefaults.baseUrl);
    }
  };

  const handleBaseUrlChange = (rawValue: string) => {
    const assist = analyzeSmartPasteBaseUrl(rawValue, providerProtocol);
    if (assist.didStrip) {
      setProviderBaseUrl(assist.cleanedBaseUrl);
      setSmartPasteAssist(assist);
    } else {
      setProviderBaseUrl(rawValue);
      setSmartPasteAssist((prev) =>
        prev && rawValue === prev.originalUrl
          ? { ...prev, restored: true }
          : null,
      );
    }
    clearFieldError('provider_base_url');
  };

  const handleRestoreOriginalUrl = () => {
    if (!smartPasteAssist) return;
    const rawOriginal = smartPasteAssist.originalUrl;
    setProviderBaseUrl(
      rawOriginal.endsWith('#') ? rawOriginal : `${rawOriginal}#`,
    );
    setSmartPasteAssist((prev) => (prev ? { ...prev, restored: true } : null));
  };

  const handleApiKeyChange = (rawValue: string) => {
    const sanitized = sanitizeApiKeyInput(rawValue);
    setProviderApiKey(sanitized.cleaned);
    setKeySanitizeNotice(
      sanitized.wasSanitized
        ? `已本地清洗 ${sanitized.reasons.join('、')}（零外发）。`
        : null,
    );
  };

  const handleCopyFailedDiagnostic = async () => {
    if (setupPhase.kind !== 'provider_failed') return;
    const result: ProviderTestResponse = setupPhase.testResult ?? {
      ok: false,
      latency_ms: 0,
      message: setupPhase.reason,
    };
    const text = buildDesensitizedProviderDiagnostic(
      {
        name: providerName.trim() || PROTOCOL_DEFAULTS[providerProtocol].name,
        kind: providerProtocol,
        base_url: providerBaseUrl.trim(),
        default_model: providerDefaultModel.trim(),
      },
      result,
    );
    const ok = await copyDiagnosticText(text);
    if (ok) {
      setDiagnosticCopied(true);
      window.setTimeout(() => setDiagnosticCopied(false), 1800);
    }
  };

  const runProviderVerification = async (
    setupRes: SetupInitResponse,
    existingProviderId?: string,
  ) => {
    let providerId = existingProviderId;
    const cleanedKey = sanitizeApiKeyInput(providerApiKey).cleaned;

    if (!providerId) {
      setSetupPhase({ kind: 'creating_provider', setupRes });
      try {
        const created = await createProvider({
          name: providerName.trim(),
          kind: providerProtocol,
          base_url: providerBaseUrl.trim(),
          default_model: providerDefaultModel.trim(),
          models: [providerDefaultModel.trim()],
          api_key: cleanedKey || null,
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
          ttftMs: testRes.ttft_ms,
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
          testResult: testRes,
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
              {typeof setupPhase.ttftMs === 'number' ? (
                <>
                  <span className="tabular-nums">
                    TTFT {setupPhase.ttftMs}ms
                  </span>
                  {' · '}
                </>
              ) : null}
              <span className="tabular-nums">{setupPhase.latencyMs}ms</span>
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
                {setupPhase.reason}
              </span>
            </div>
            <div className="auth-provider-result-actions">
              <button
                type="button"
                className="auth-secondary-btn"
                onClick={() => void handleCopyFailedDiagnostic()}
              >
                {diagnosticCopied ? (
                  <>
                    <Check size={13} strokeWidth={2} />
                    <span>已复制诊断</span>
                  </>
                ) : (
                  <>
                    <Copy size={13} strokeWidth={1.75} />
                    <span>复制脱敏诊断</span>
                  </>
                )}
              </button>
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
                {providerEnabled ? '初始化后自动流式探针' : '稍后配置'}
              </span>
            </button>

            {providerEnabled ? (
              <div className="auth-optional-body">
                <div className="auth-preset-strip" role="group" aria-label="快速供应商预设">
                  {QUICK_SETUP_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`auth-preset-chip${
                        selectedPresetId === preset.id ? ' is-active' : ''
                      }`}
                      disabled={isBusy}
                      onClick={() => handleApplyPreset(preset.id)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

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
                        handleProtocolChange(val as ProviderKind)
                      }
                      disabled={isBusy}
                      options={PROVIDER_PROTOCOLS.map((proto) => ({
                        value: proto.kind,
                        label: proto.label,
                      }))}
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
                    onChange={(e) => handleBaseUrlChange(e.target.value)}
                    placeholder={PROVIDER_URL_PLACEHOLDERS[providerProtocol]}
                    disabled={isBusy}
                    aria-invalid={Boolean(fieldErrors.provider_base_url)}
                  />
                  {endpointPreview.resolvedUrl ? (
                    <div className="auth-url-preview" role="status">
                      <span>实际请求地址：</span>
                      <code className="selectable">
                        {endpointPreview.resolvedUrl}
                      </code>
                    </div>
                  ) : null}
                  {smartPasteAssist && !smartPasteAssist.restored ? (
                    <div className="auth-smart-assist" role="status">
                      <span>
                        已自动剥离尾路径{' '}
                        <code>{smartPasteAssist.strippedSuffix}</code>
                      </span>
                      <div className="auth-smart-assist-actions">
                        <button
                          type="button"
                          className="auth-secondary-btn"
                          onClick={handleRestoreOriginalUrl}
                        >
                          还原原址
                        </button>
                        {smartPasteAssist.suggestedKind ? (
                          <button
                            type="button"
                            className="auth-secondary-btn"
                            onClick={() => {
                              if (smartPasteAssist.suggestedKind) {
                                handleProtocolChange(
                                  smartPasteAssist.suggestedKind,
                                );
                                setSmartPasteAssist((prev) =>
                                  prev ? { ...prev, suggestedKind: null } : null,
                                );
                              }
                            }}
                          >
                            切换为{' '}
                            {PROVIDER_KIND_LABELS[smartPasteAssist.suggestedKind]}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {fieldErrors.provider_base_url ? (
                    <p className="auth-field-error">
                      {fieldErrors.provider_base_url}
                    </p>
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
                      placeholder={PROVIDER_MODEL_PLACEHOLDERS[providerProtocol]}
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
                      onChange={(e) => handleApiKeyChange(e.target.value)}
                      placeholder={
                        providerProtocol === 'ollama' ? '本地可留空' : 'sk-...'
                      }
                      autoComplete="off"
                      disabled={isBusy}
                    />
                  </div>
                </div>

                {keySanitizeNotice ? (
                  <span className="auth-hint" role="status">
                    {keySanitizeNotice}
                  </span>
                ) : null}

                {keyMismatchWarning ? (
                  <div className="auth-smart-assist is-warn" role="status">
                    <span>{keyMismatchWarning.message}</span>
                    <button
                      type="button"
                      className="auth-secondary-btn"
                      onClick={() =>
                        handleProtocolChange(keyMismatchWarning.suggestedKind)
                      }
                    >
                      切换为{' '}
                      {PROVIDER_KIND_LABELS[keyMismatchWarning.suggestedKind]}
                    </button>
                  </div>
                ) : null}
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
