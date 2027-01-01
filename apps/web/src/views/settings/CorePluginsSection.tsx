import { RefreshCw } from 'lucide-react';
import { ParentChildPluginCards } from '../../components/plugins/ParentChildPluginCards';
import { useSettingsPlugins } from '../../hooks/useSettings';
import { Select } from '../../primitives';
import { SettingsPageHeader } from './SettingsPageHeader';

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
    pluginGroups,
    canEdit,
    pluginAction,
    setScope,
    setSelectedSpaceId,
    loadPlugins,
    handleToggle,
    handleResetOverride,
  } = useSettingsPlugins(isAdmin, currentUserId);

  const isRefreshing = pluginAction.status === 'loading';
  const updatingPluginId =
    pluginAction.status === 'updating' ? pluginAction.pluginId : null;

  return (
    <>
      <div className="live-settings-header">
        <SettingsPageHeader
          title="插件"
          description="按空间或组织粒度启停核心功能插件，关闭时不删除业务数据。"
        />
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

      <div data-settings-anchor="plugins-list">
        <ParentChildPluginCards
          groups={pluginGroups}
          scope={effectiveScope}
          canEdit={canEdit}
          updatingPluginId={updatingPluginId}
          loading={isRefreshing}
          onToggle={(plugin) => void handleToggle(plugin)}
          onResetOverride={(plugin) => void handleResetOverride(plugin)}
        />
      </div>

      <p className="settings-plugin-footnote">
        关闭父插件时，旗下子插件级联静默并保留原始开关状态；重新开启父插件后原样恢复，业务数据零丢失。
      </p>
    </>
  );
}
