import { RefreshCw } from 'lucide-react';
import { useSettingsPlugins } from '../../hooks/useSettings';
import { Select } from '../../primitives';

export function CorePluginsSection({
  isAdmin,
  currentUserId,
}: {
  isAdmin: boolean;
  currentUserId: string | null;
}) {
  const {
    spaces,
    effectiveScope,
    effectiveSpaceId,
    corePlugins,
    canEdit,
    pluginAction,
    setScope,
    setSelectedSpaceId,
    loadPlugins,
    handleToggle,
    handleResetOverride,
  } = useSettingsPlugins(isAdmin, currentUserId);

  const isRefreshing = pluginAction.status === 'loading';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">核心插件</h2>
        </div>
        <div className="live-settings-header-actions">
          {isAdmin ? (
            <div
              className="settings-segmented"
              role="group"
              aria-label="插件配置作用域"
            >
              <button
                type="button"
                className={`settings-seg-btn${effectiveScope === 'space' ? ' is-active' : ''}`}
                onClick={() => setScope('space')}
              >
                当前空间
              </button>
              <button
                type="button"
                className={`settings-seg-btn${effectiveScope === 'org' ? ' is-active' : ''}`}
                onClick={() => setScope('org')}
              >
                整个组织
              </button>
            </div>
          ) : null}
          {effectiveScope === 'space' && spaces.length > 0 ? (
            <Select
              className="settings-select-compact"
              ariaLabel="选择配置空间"
              value={effectiveSpaceId ?? ''}
              onChange={(val) => setSelectedSpaceId(val || null)}
              options={spaces.map((space) => ({
                value: space.id,
                label: space.name,
              }))}
            />
          ) : null}
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void loadPlugins()}
            disabled={isRefreshing}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        </div>
      </div>

      {!canEdit ? (
        <div className="settings-notice">
          当前账号为只读权限，仅组织管理员或空间管理员可启停核心插件。
        </div>
      ) : null}

      {pluginAction.status === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {pluginAction.message}
        </div>
      ) : null}

      {pluginAction.status === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {pluginAction.message}
        </div>
      ) : null}

      <div className="settings-card">
        {isRefreshing && corePlugins.length === 0 ? (
          <div className="settings-empty-state">正在加载核心插件…</div>
        ) : corePlugins.length === 0 ? (
          <div className="settings-empty-state">暂无可配置的核心插件。</div>
        ) : (
          corePlugins.map((plugin) => {
            const isRowUpdating =
              pluginAction.status === 'updating' &&
              pluginAction.pluginId === plugin.id;
            const orgDisabledInSpace =
              effectiveScope === 'space' && !plugin.org_enabled;
            const hasSpaceOverride =
              effectiveScope === 'space' &&
              plugin.org_enabled &&
              plugin.space_override !== null;
            const checked =
              effectiveScope === 'org' ? plugin.org_enabled : plugin.enabled;
            const switchDisabled =
              !canEdit || isRowUpdating || orgDisabledInSpace;

            return (
              <div key={plugin.id} className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-badges">
                    <span className="settings-row-title">{plugin.name}</span>
                    <span className="settings-mono-badge">{plugin.id}</span>
                    {orgDisabledInSpace ? (
                      <span className="settings-pill is-warn">
                        组织级已关闭
                      </span>
                    ) : hasSpaceOverride ? (
                      <span className="settings-pill">空间覆盖</span>
                    ) : null}
                  </div>
                  <span className="settings-row-sub">{plugin.description}</span>
                </div>

                <div className="settings-row-actions">
                  {hasSpaceOverride && canEdit ? (
                    <button
                      type="button"
                      className="settings-action-btn"
                      disabled={isRowUpdating}
                      onClick={() => void handleResetOverride(plugin)}
                    >
                      恢复继承
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    aria-label={`${checked ? '关闭' : '开启'}${plugin.name}`}
                    disabled={switchDisabled}
                    className={`settings-plugin-switch${checked ? ' is-checked' : ''}`}
                    onClick={() => void handleToggle(plugin)}
                  >
                    <span
                      className="settings-plugin-switch-thumb"
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <p className="settings-plugin-footnote">
        关闭后仅隐藏入口，已有数据保留。
      </p>
    </>
  );
}
