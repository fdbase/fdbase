import { useEffect, type ReactNode } from 'react';
import { PanelLeft, PanelRight } from 'lucide-react';
import { ActionTooltip } from '../../primitives';
import { SidePaneHost } from './SidePaneHost';
import { useSidePane } from './sidePaneStore';

export interface SidePaneAppFrameProps {
  readonly isSettingsMode?: boolean;
  readonly showRosterToggle?: boolean;
  readonly rosterCollapsed?: boolean;
  readonly onToggleRoster?: () => void;
  readonly navRail: ReactNode;
  readonly mainStage: ReactNode;
}

/**
 * Frameless full-height 3-column shell with fixed-anchor [◫左] & [◫右] toggles
 * (0px jump across collapsed/expanded/fullscreen states), global ⌘J hotkey, and
 * independent dual-panel layout (Main stage card + 4px gap + SidePane card).
 */
export function SidePaneAppFrame({
  isSettingsMode = false,
  showRosterToggle = false,
  rosterCollapsed = false,
  onToggleRoster,
  navRail,
  mainStage,
}: SidePaneAppFrameProps) {
  const { state, suspended, isRenderedOpen, toggleSidePane } = useSidePane();

  useEffect(() => {
    if (isSettingsMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (event.key.toLowerCase() === 'j') {
        event.preventDefault();
        toggleSidePane();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isSettingsMode, toggleSidePane]);

  const sidePaneOpen = !isSettingsMode && isRenderedOpen;
  const sidePaneDisabled = isSettingsMode || suspended;

  return (
    <>
      {!isSettingsMode && showRosterToggle && onToggleRoster ? (
        <div className="shell-fixed-anchor-left">
          <ActionTooltip
            label={rosterCollapsed ? '展开侧边栏 (⌘⇧S)' : '收起侧边栏 (⌘⇧S)'}
            side="right"
          >
            <button
              type="button"
              className={`shell-anchor-btn${!rosterCollapsed ? ' is-active' : ''}`}
              onClick={onToggleRoster}
              aria-label={rosterCollapsed ? '展开侧边栏' : '收起侧边栏'}
              aria-pressed={!rosterCollapsed}
              data-testid="shell-fixed-left-toggle"
            >
              <PanelLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </ActionTooltip>
        </div>
      ) : null}

      {!isSettingsMode ? (
        <div className="shell-fixed-anchor-right">
          <ActionTooltip
            label={sidePaneOpen ? '收起副屏 (⌘J)' : '打开副屏 (⌘J)'}
            side="bottom"
          >
            <button
              type="button"
              className={`shell-anchor-btn${sidePaneOpen ? ' is-active' : ''}`}
              onClick={toggleSidePane}
              disabled={sidePaneDisabled}
              aria-label={sidePaneOpen ? '收起右侧副屏' : '打开右侧副屏'}
              aria-pressed={sidePaneOpen}
              data-testid="shell-fixed-right-toggle"
            >
              <PanelRight size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </ActionTooltip>
        </div>
      ) : null}

      <div className={`app-body${isSettingsMode ? ' is-settings-mode' : ''}`}>
        {navRail}
        <div
          className={`app-workspace-panels${
            sidePaneOpen ? ' is-sidepane-open' : ''
          }${
            sidePaneOpen && state.fullscreen ? ' is-sidepane-fullscreen' : ''
          }`}
        >
          {mainStage}
          {!isSettingsMode ? <SidePaneHost /> : null}
        </div>
      </div>
    </>
  );
}
