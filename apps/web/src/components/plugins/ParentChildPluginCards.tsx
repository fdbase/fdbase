import { useState } from 'react';
import { ChevronDown, ChevronRight, CornerDownRight } from 'lucide-react';
import type { PluginSummary } from '../../api/types';
import type {
  PluginHierarchyGroup,
  PluginToggleScope,
} from '../../plugins/pluginHierarchy';
import './parent-child-plugins.css';

export interface ParentChildPluginCardsProps {
  readonly groups: readonly PluginHierarchyGroup[];
  readonly scope: PluginToggleScope;
  readonly canEdit: boolean;
  readonly updatingPluginId?: string | null;
  readonly loading?: boolean;
  readonly onToggle: (plugin: PluginSummary) => void;
  readonly onResetOverride?: (plugin: PluginSummary) => void;
}

export function ParentChildPluginCards({
  groups,
  scope,
  canEdit,
  updatingPluginId = null,
  loading = false,
  onToggle,
  onResetOverride,
}: ParentChildPluginCardsProps) {
  const [collapsedParents, setCollapsedParents] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleGroupExpand = (parentId: string) => {
    setCollapsedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  if (loading && groups.length === 0) {
    return (
      <div className="settings-card">
        <div className="settings-empty-state">正在加载核心插件…</div>
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <div className="settings-card">
        <div className="settings-empty-state">暂无可配置的核心插件。</div>
      </div>
    );
  }

  return (
    <div className="pcp-group-list" role="list" aria-label="核心插件父子层级列表">
      {groups.map((group) => {
        const { parent, children } = group;
        const isParentUpdating = updatingPluginId === parent.id;
        const parentOrgDisabledInSpace =
          scope === 'space' && !parent.org_enabled;
        const parentHasSpaceOverride =
          scope === 'space' &&
          parent.org_enabled &&
          parent.space_override !== null &&
          parent.space_override !== undefined;
        const parentChecked = group.selfEnabled;
        const parentSwitchDisabled =
          !canEdit || isParentUpdating || parentOrgDisabledInSpace;
        const isCollapsed = collapsedParents.has(parent.id);

        return (
          <section
            key={parent.id}
            role="listitem"
            className={`pcp-card${!group.effectiveEnabled ? ' is-parent-off' : ''}`}
            data-plugin-parent={parent.id}
          >
            <div className="pcp-parent-row">
              <div className="pcp-parent-main">
                {children.length > 0 ? (
                  <button
                    type="button"
                    className="pcp-collapse-btn"
                    aria-expanded={!isCollapsed}
                    aria-label={
                      isCollapsed
                        ? `展开 ${group.displayName} 的子插件`
                        : `收起 ${group.displayName} 的子插件`
                    }
                    onClick={() => toggleGroupExpand(parent.id)}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={14} strokeWidth={1.75} />
                    ) : (
                      <ChevronDown size={14} strokeWidth={1.75} />
                    )}
                  </button>
                ) : null}

                <div className="settings-row-info">
                  <div className="settings-badges">
                    <span className="pcp-parent-title">{group.displayName}</span>
                    <span className="settings-mono-badge">{parent.id}</span>
                    {children.length > 0 ? (
                      <span className="pcp-meta-count tabular-nums">
                        {children.length} 个子插件
                      </span>
                    ) : null}
                    {parentOrgDisabledInSpace ? (
                      <span className="settings-pill is-warn">组织级已关闭</span>
                    ) : parentHasSpaceOverride ? (
                      <span className="settings-pill">空间覆盖</span>
                    ) : null}
                  </div>
                  <span className="settings-row-sub">
                    {group.displayDescription}
                  </span>
                </div>
              </div>

              <div className="settings-row-actions">
                {parentHasSpaceOverride && canEdit && onResetOverride ? (
                  <button
                    type="button"
                    className="settings-action-btn"
                    disabled={isParentUpdating}
                    onClick={() => onResetOverride(parent)}
                  >
                    恢复继承
                  </button>
                ) : null}
                <button
                  type="button"
                  role="switch"
                  aria-checked={parentChecked}
                  aria-label={`${parentChecked ? '关闭' : '开启'}${group.displayName}`}
                  disabled={parentSwitchDisabled}
                  className={`settings-plugin-switch${parentChecked ? ' is-checked' : ''}`}
                  onClick={() => onToggle(parent)}
                >
                  <span
                    className="settings-plugin-switch-thumb"
                    aria-hidden="true"
                  />
                </button>
              </div>
            </div>

            {children.length > 0 && !isCollapsed ? (
              <div
                className="pcp-children-list"
                role="group"
                aria-label={`${group.displayName} 子插件`}
              >
                {children.map((child) => {
                  const item = child.plugin;
                  const isChildUpdating = updatingPluginId === item.id;
                  const childOrgDisabledInSpace =
                    scope === 'space' && !item.org_enabled;
                  const childHasSpaceOverride =
                    scope === 'space' &&
                    item.org_enabled &&
                    item.space_override !== null &&
                    item.space_override !== undefined;
                  const inheritedOff = child.inheritedOff;
                  const switchDisabled =
                    !canEdit ||
                    isChildUpdating ||
                    childOrgDisabledInSpace ||
                    inheritedOff;

                  return (
                    <div
                      key={item.id}
                      className={`pcp-child-row${inheritedOff ? ' is-inherited-off' : ''}`}
                      data-plugin-child={item.id}
                      data-inherited-off={inheritedOff ? 'true' : 'false'}
                    >
                      <div className="pcp-child-main">
                        <CornerDownRight
                          size={13}
                          strokeWidth={1.75}
                          className="pcp-child-branch-icon"
                          aria-hidden="true"
                        />
                        <div className="settings-row-info">
                          <div className="settings-badges">
                            <span className="settings-row-title">
                              {child.displayName}
                            </span>
                            <span className="settings-mono-badge">{item.id}</span>
                            {inheritedOff ? (
                              <span className="pcp-inherited-hint">
                                随父插件「{group.displayName}」关闭
                                {child.selfEnabled ? '（子配置已保留）' : ''}
                              </span>
                            ) : childOrgDisabledInSpace ? (
                              <span className="settings-pill is-warn">
                                组织级已关闭
                              </span>
                            ) : childHasSpaceOverride ? (
                              <span className="settings-pill">空间覆盖</span>
                            ) : null}
                          </div>
                          <span className="settings-row-sub">
                            {child.displayDescription}
                          </span>
                        </div>
                      </div>

                      <div className="settings-row-actions">
                        {childHasSpaceOverride &&
                        canEdit &&
                        !inheritedOff &&
                        onResetOverride ? (
                          <button
                            type="button"
                            className="settings-action-btn"
                            disabled={isChildUpdating}
                            onClick={() => onResetOverride(item)}
                          >
                            恢复继承
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="switch"
                          aria-checked={child.selfEnabled}
                          aria-label={`${child.selfEnabled ? '关闭' : '开启'}${child.displayName}`}
                          title={
                            inheritedOff
                              ? `父插件「${group.displayName}」已关闭；重新开启父插件后将自动恢复当前子开关状态`
                              : undefined
                          }
                          disabled={switchDisabled}
                          className={`settings-plugin-switch${child.selfEnabled ? ' is-checked' : ''}${inheritedOff ? ' is-inherited-dim' : ''}`}
                          onClick={() => onToggle(item)}
                        >
                          <span
                            className="settings-plugin-switch-thumb"
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
