import { Activity, Check, Download, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useSettingsProviders } from '../../hooks/useSettings';
import { BaseSwitch } from '../../primitives';
import { ConfirmDialog } from './ConfirmDialog';
import { ProviderBrandIcon } from './ProviderBrandIcon';
import { ProviderEditorDialog } from './ProviderEditorDialog';
import { ProviderRoleRoutingSection } from './ProviderRoleRoutingSection';
import { ProvidersUsageCard } from './ProvidersUsageCard';
import { SettingsPageHeader } from './SettingsPageHeader';
import { HiddenTechDetail, SettingsAdvancedDetails } from './SettingsVisualControls';
import {
  PROVIDER_KIND_LABELS,
  formatProviderTestErrorCode,
  resolveProviderTestRemediation,
} from './providerUrlAssist';
import { useProviderEditorAssist } from './useProviderEditorAssist';

export function ProvidersSection({ isAdmin }: { isAdmin: boolean }) {
  const ps = useSettingsProviders();
  const assist = useProviderEditorAssist(ps);
  const { handleOpenCreate, handleOpenEdit } = assist;
  const {
    providers,
    usage,
    totalTokens,
    phase,
    feedback,
    testResults,
    fetchedModelsMap,
    roleForm,
    deleteTarget,
    loadData,
    handleToggleProviderEnabled,
    handleTestProvider,
    handleFetchProviderModels,
    toggleFetchedModelSelection,
    dismissFetchedModels,
    handleApplyFetchedModels,
    updateRoleFormField,
    handleSaveRoleRouting,
    setDeleteTarget,
    handleConfirmDelete,
  } = ps;

  const isLoading = phase.status === 'loading';
  const isSaving = phase.status === 'saving';
  const isDeleting = phase.status === 'deleting';
  const isSavingRoles = phase.status === 'saving_roles';

  return (
    <>
      <div className="live-settings-header">
        <SettingsPageHeader title="模型与供应商" />
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadData()}
            disabled={isLoading}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
          {isAdmin ? (
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={handleOpenCreate}
            >
              <Plus size={13} strokeWidth={2} />
              添加供应商
            </button>
          ) : null}
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号为只读权限，仅组织管理员可新增、编辑或删除模型供应商。
        </div>
      ) : null}

      {feedback.kind === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {feedback.message}
        </div>
      ) : null}

      {feedback.kind === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {feedback.message}
        </div>
      ) : null}

      <ProvidersUsageCard usage={usage} totalTokens={totalTokens} />


      {/* Providers List */}
      <h3 className="settings-section-title">已配置供应商</h3>
      <div className="settings-card" data-settings-anchor="providers-list">
        {isLoading && providers.length === 0 ? (
          <div className="settings-empty-state">正在加载模型供应商…</div>
        ) : providers.length === 0 ? (
          <div className="settings-empty-state">
            尚未配置模型供应商，请点击「添加供应商」接入 OpenAI、Anthropic、Gemini 或 Ollama。
          </div>
        ) : (
          providers.map((provider) => {
            const testResult = testResults[provider.id];
            const fetchedEntry = fetchedModelsMap[provider.id];
            const isTesting =
              phase.status === 'testing' && phase.providerId === provider.id;
            const isFetchingModels =
              phase.status === 'fetching_models' &&
              phase.providerId === provider.id;
            const isToggling =
              phase.status === 'toggling' && phase.providerId === provider.id;
            const testErrorBadge = testResult
              ? formatProviderTestErrorCode(testResult)
              : null;
            const testRemediation = testResult
              ? resolveProviderTestRemediation(testResult, provider.kind)
              : null;

            return (
              <div key={provider.id} className="settings-row-stack">
                <div className="settings-row-top">
                  <div className="provider-row-lead">
                    <ProviderBrandIcon
                      name={provider.name}
                      baseUrl={provider.base_url}
                      kind={provider.kind}
                      modelId={provider.default_model}
                      size="md"
                    />
                    <div className="settings-row-info">
                      <div className="settings-badges">
                        <span className="settings-row-title">{provider.name}</span>
                        <span className="settings-pill">
                          {PROVIDER_KIND_LABELS[provider.kind] ?? provider.kind}
                        </span>
                        {provider.is_default ? (
                          <span className="settings-pill">默认</span>
                        ) : null}
                        {!provider.enabled ? (
                          <span className="settings-pill is-warn">已停用</span>
                        ) : null}
                        <span
                          className={`settings-pill${
                            provider.has_api_key ? ' is-ok' : ''
                          }`}
                        >
                          {provider.has_api_key ? '已配置密钥' : '未配置密钥'}
                        </span>
                      </div>
                      <div className="settings-meta-row">
                        <span className="settings-row-sub">
                          默认模型：<code>{provider.default_model}</code>
                        </span>
                        <HiddenTechDetail label="接口地址" value={provider.base_url} />
                      </div>
                    </div>
                  </div>

                  <div className="settings-row-actions">
                    {isAdmin ? (
                      <span
                        className={`provider-row-switch${
                          isToggling ? ' is-busy' : ''
                        }`}
                      >
                        <BaseSwitch
                          checked={provider.enabled}
                          onCheckedChange={() => {
                            if (!isToggling) {
                              void handleToggleProviderEnabled(provider);
                            }
                          }}
                          ariaLabel={`启用或停用 ${provider.name}`}
                        />
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="settings-action-btn"
                      onClick={() => void handleTestProvider(provider)}
                      disabled={isTesting}
                    >
                      <Activity size={13} strokeWidth={1.75} />
                      {isTesting ? '测试中…' : '测试连通性'}
                    </button>
                    {isAdmin ? (
                      <>
                        <button
                          type="button"
                          className="settings-action-btn"
                          onClick={() => void handleFetchProviderModels(provider)}
                          disabled={isFetchingModels}
                        >
                          <Download size={13} strokeWidth={1.75} />
                          {isFetchingModels ? '拉取中…' : '拉取模型列表'}
                        </button>
                        <button
                          type="button"
                          className="settings-action-btn"
                          onClick={() => handleOpenEdit(provider)}
                        >
                          <Pencil size={13} strokeWidth={1.75} />
                          编辑
                        </button>
                        <button
                          type="button"
                          className="settings-action-btn is-danger"
                          onClick={() => setDeleteTarget(provider)}
                        >
                          <Trash2 size={13} strokeWidth={1.75} />
                          删除
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>

                {testResult ? (
                  <div
                    className={`provider-test-card${
                      testResult.ok ? ' is-ok' : ' is-fail'
                    }`}
                    role="status"
                  >
                    <div className="provider-test-head">
                      <span className="provider-test-summary">
                        <span>
                          {testResult.ok ? '连通正常' : '连通失败'}：
                          {testResult.message}
                        </span>
                        {testErrorBadge ? (
                          <span className="settings-mono-badge">
                            {testErrorBadge}
                          </span>
                        ) : null}
                        {testResult.tested_model ? (
                          <span className="settings-mono-badge">
                            {testResult.tested_model}
                          </span>
                        ) : null}
                      </span>
                      <span className="provider-test-metrics">
                        {typeof testResult.ttft_ms === 'number' ? (
                          <span>TTFT {testResult.ttft_ms} ms</span>
                        ) : null}
                        {testResult.latency_ms > 0 || testResult.ok ? (
                          <span>总耗时 {testResult.latency_ms} ms</span>
                        ) : null}
                      </span>
                    </div>

                    {testRemediation ? (
                      <p className="provider-test-remediation">
                        修复建议：{testRemediation}
                      </p>
                    ) : null}

                    {testResult.resolved_url ||
                    testResult.upstream_request_id ? (
                      <SettingsAdvancedDetails summary="技术详情" variant="inline">
                        <div className="provider-test-meta">
                          {testResult.resolved_url ? (
                            <HiddenTechDetail
                              label="探测地址"
                              value={testResult.resolved_url}
                            />
                          ) : null}
                          {testResult.upstream_request_id ? (
                            <HiddenTechDetail
                              label="请求 ID"
                              value={testResult.upstream_request_id}
                            />
                          ) : null}
                        </div>
                      </SettingsAdvancedDetails>
                    ) : null}
                  </div>
                ) : null}

                {fetchedEntry ? (
                  <div className="provider-fetched-tray">
                    <div className="provider-fetched-head">
                      <span className="provider-fetched-title tabular-nums">
                        上游发现 {fetchedEntry.models.length} 个模型 · 已勾选{' '}
                        {fetchedEntry.selected.length} 个
                      </span>
                      <div className="settings-row-actions">
                        {isAdmin && fetchedEntry.models.length > 0 ? (
                          <button
                            type="button"
                            className="settings-action-btn"
                            disabled={
                              isSaving || fetchedEntry.selected.length === 0
                            }
                            onClick={() => void handleApplyFetchedModels(provider)}
                          >
                            <Check size={13} strokeWidth={1.75} />
                            应用所选模型
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="settings-action-btn"
                          onClick={() => dismissFetchedModels(provider.id)}
                        >
                          关闭
                        </button>
                      </div>
                    </div>

                    {fetchedEntry.models.length === 0 ? (
                      <span className="settings-row-sub">
                        上游接口未返回可用模型条目，请在编辑弹窗中手动填写模型名称。
                      </span>
                    ) : (
                      <div className="provider-fetched-chips">
                        {fetchedEntry.models.map((modelId) => {
                          const selected =
                            fetchedEntry.selected.includes(modelId);
                          return (
                            <button
                              key={modelId}
                              type="button"
                              className={`provider-model-chip${
                                selected ? ' is-selected' : ''
                              }`}
                              aria-pressed={selected}
                              onClick={() =>
                                toggleFetchedModelSelection(
                                  provider.id,
                                  modelId,
                                )
                              }
                            >
                              {selected ? (
                                <Check size={12} strokeWidth={2} />
                              ) : null}
                              <span>{modelId}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Collapsible Advanced Section: Per-Role Model Routing (ZC-22) */}
      <ProviderRoleRoutingSection
        isAdmin={isAdmin}
        providers={providers}
        roleForm={roleForm}
        isSaving={isSavingRoles}
        isLoading={isLoading}
        onFieldChange={updateRoleFormField}
        onSave={(e) => void handleSaveRoleRouting(e)}
      />

      <ProviderEditorDialog ps={ps} assist={assist} />

      {/* Delete Provider Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="确认删除模型供应商"
        description={
          deleteTarget
            ? `确定删除供应商「${deleteTarget.name}」吗？关联的加密密钥将一并移除。`
            : ''
        }
        confirmLabel="确认删除"
        busy={isDeleting}
        onConfirm={() => void handleConfirmDelete()}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      />
    </>
  );
}
