import { Check, Download } from 'lucide-react';
import type { ProviderKind } from '../../api/types';
import { BaseSwitch, Select } from '../../primitives';
import { ProviderBrandIcon } from './ProviderBrandIcon';
import { PROVIDER_KIND_LABELS, PROVIDER_KIND_OPTIONS, PROVIDER_MODEL_PLACEHOLDERS, PROVIDER_PRESETS, PROVIDER_URL_PLACEHOLDERS, analyzeApiKeyInput } from './providerUrlAssist';
import type { ProviderEditorAssist, ProvidersHook } from './useProviderEditorAssist';

export function ProviderEditorFields({ ps, assist }: { ps: ProvidersHook; assist: ProviderEditorAssist }) {
  const { phase, editor, showDevMockHint, updateEditorField, applyPresetToEditor, fillMockLocal, handleFetchProviderModels } = ps;
  const { urlPasteAssist, keyKindHint, setUrlPasteAssist, setKeyKindHint, endpointPreview, editingProviderFetched, editorSelectedModelSet, handleBaseUrlPaste, handleApiKeyPaste, toggleEditorFetchedModel } = assist;
  return (
    <>
              <div className="settings-dialog-body">
                {!editor.editingProvider ? (
                  <div className="provider-presets-bar">
                    <span className="settings-label">常用预设</span>
                    <div className="provider-presets-list">
                      {PROVIDER_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={`provider-preset-chip${
                            editor.baseUrl === preset.baseUrl &&
                            editor.kind === preset.kind
                              ? ' is-active'
                              : ''
                          }`}
                          onClick={() => {
                            setUrlPasteAssist(null);
                            setKeyKindHint(null);
                            applyPresetToEditor(preset);
                          }}
                        >
                          <ProviderBrandIcon
                            name={preset.label}
                            baseUrl={preset.baseUrl}
                            kind={preset.kind}
                            modelId={preset.defaultModel}
                            size="sm"
                          />
                          <span>{preset.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {!editor.editingProvider && showDevMockHint ? (
                  <div className="settings-tip-box">
                    <span>
                      本地开发提示：将 Base URL 设为 <code>mock://local</code>{' '}
                      即可免密钥验证流式对话。
                    </span>
                    <button
                      type="button"
                      className="settings-action-btn"
                      onClick={() => {
                        setUrlPasteAssist(null);
                        fillMockLocal();
                      }}
                    >
                      一键填充
                    </button>
                  </div>
                ) : null}

                <div className="settings-form-grid">
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="provider-name-input"
                    >
                      显示名称
                    </label>
                    <input
                      id="provider-name-input"
                      className="settings-input"
                      value={editor.name}
                      onChange={(e) => updateEditorField('name', e.target.value)}
                      placeholder="例如：OpenAI 主力"
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="provider-kind-select"
                    >
                      协议类型
                    </label>
                    <Select
                      id="provider-kind-select"
                      ariaLabel="协议类型"
                      value={editor.kind}
                      onChange={(val) => {
                        const nextKind = val as ProviderKind;
                        updateEditorField('kind', nextKind);
                        setKeyKindHint(null);
                      }}
                      options={[...PROVIDER_KIND_OPTIONS]}
                    />
                  </div>
                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="provider-url-input"
                    >
                      Base URL
                    </label>
                    <input
                      id="provider-url-input"
                      className="settings-input"
                      value={editor.baseUrl}
                      onPaste={handleBaseUrlPaste}
                      onChange={(e) => {
                        setUrlPasteAssist(null);
                        updateEditorField('baseUrl', e.target.value);
                      }}
                      placeholder={PROVIDER_URL_PLACEHOLDERS[editor.kind]}
                      required
                    />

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
                                  updateEditorField(
                                    'kind',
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
                                updateEditorField(
                                  'baseUrl',
                                  urlPasteAssist.originalUrl,
                                );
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
                  <div className="settings-field">
                    <label
                      className="settings-label"
                      htmlFor="provider-model-input"
                    >
                      默认模型
                    </label>
                    <input
                      id="provider-model-input"
                      className="settings-input"
                      value={editor.defaultModel}
                      onChange={(e) =>
                        updateEditorField('defaultModel', e.target.value)
                      }
                      placeholder={PROVIDER_MODEL_PLACEHOLDERS[editor.kind]}
                      required
                    />
                  </div>
                  <div className="settings-field">
                    <div className="provider-field-label-row">
                      <label
                        className="settings-label"
                        htmlFor="provider-models-input"
                      >
                        可用模型列表（逗号分隔）
                      </label>
                      {editor.editingProvider ? (
                        <button
                          type="button"
                          className="provider-inline-action"
                          disabled={
                            phase.status === 'fetching_models' &&
                            phase.providerId === editor.editingProvider.id
                          }
                          onClick={() => {
                            if (editor.editingProvider) {
                              void handleFetchProviderModels(
                                editor.editingProvider,
                              );
                            }
                          }}
                        >
                          <Download size={12} strokeWidth={1.75} />
                          {phase.status === 'fetching_models' &&
                          phase.providerId === editor.editingProvider.id
                            ? '拉取中…'
                            : '拉取模型列表'}
                        </button>
                      ) : null}
                    </div>
                    <input
                      id="provider-models-input"
                      className="settings-input"
                      value={editor.modelsText}
                      onChange={(e) =>
                        updateEditorField('modelsText', e.target.value)
                      }
                      placeholder="留空则默认使用默认模型"
                    />
                  </div>

                  {editingProviderFetched &&
                  editingProviderFetched.models.length > 0 ? (
                    <div className="settings-field is-full">
                      <span className="settings-label tabular-nums">
                        已拉取模型（点击勾选加入列表，共{' '}
                        {editingProviderFetched.models.length} 个）
                      </span>
                      <div className="provider-fetched-chips">
                        {editingProviderFetched.models.map((modelId) => {
                          const selected = editorSelectedModelSet.has(modelId);
                          return (
                            <button
                              key={modelId}
                              type="button"
                              className={`provider-model-chip${
                                selected ? ' is-selected' : ''
                              }`}
                              aria-pressed={selected}
                              onClick={() => toggleEditorFetchedModel(modelId)}
                            >
                              {selected ? (
                                <Check size={12} strokeWidth={2} />
                              ) : null}
                              <span>{modelId}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  <div className="settings-field is-full">
                    <label
                      className="settings-label"
                      htmlFor="provider-key-input"
                    >
                      API Key（
                      {editor.editingProvider ? '留空保持原密钥不变' : '可选'}）
                    </label>
                    <input
                      id="provider-key-input"
                      type="password"
                      className="settings-input"
                      value={editor.apiKey}
                      onPaste={handleApiKeyPaste}
                      onChange={(e) => {
                        const value = e.target.value;
                        updateEditorField('apiKey', value);
                        const hint = analyzeApiKeyInput(
                          value,
                          editor.kind,
                        ).suggestedKind;
                        setKeyKindHint(hint);
                      }}
                      placeholder={
                        editor.editingProvider?.has_api_key
                          ? '••••••••（已配置密钥）'
                          : showDevMockHint
                            ? '输入 API Key（本地 Ollama 或 mock://local 可留空）'
                            : '输入 API Key（本地 Ollama 可留空）'
                      }
                      autoComplete="new-password"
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
                            updateEditorField('kind', keyKindHint);
                            setKeyKindHint(null);
                          }}
                        >
                          切换协议
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="settings-inline-switch">
                  <span className="settings-row-sub">设为组织默认模型供应商</span>
                  <BaseSwitch
                    checked={editor.isDefault}
                    onCheckedChange={(checked) =>
                      updateEditorField('isDefault', checked)
                    }
                    ariaLabel="设为默认模型供应商"
                  />
                </div>
                <div className="settings-inline-switch">
                  <span className="settings-row-sub">启用该供应商</span>
                  <BaseSwitch
                    checked={editor.enabled}
                    onCheckedChange={(checked) =>
                      updateEditorField('enabled', checked)
                    }
                    ariaLabel="启用该供应商"
                  />
                </div>
              </div>
    </>
  );
}
