import { useEffect, type ReactNode } from 'react';
import { WindowBar, type WindowBarProps } from '../WindowBar';
import { SidePaneHost } from './SidePaneHost';
import { useSidePane } from './sidePaneStore';

export interface SidePaneAppFrameProps {
  readonly windowBarProps: Omit<
    WindowBarProps,
    'sidePaneOpen' | 'onToggleSidePane' | 'sidePaneDisabled'
  >;
  readonly navRail: ReactNode;
  readonly mainStage: ReactNode;
}

/**
 * Connects WindowBar's single global ⌘J toggle, the global ⌘J/Ctrl+J hotkey,
 * and the independent dual-panel layout (Main stage card + 4px gap + SidePane card)
 * inside SidePaneProvider without bloating App.tsx.
 */
export function SidePaneAppFrame({
  windowBarProps,
  navRail,
  mainStage,
}: SidePaneAppFrameProps) {
  const { state, suspended, isRenderedOpen, toggleSidePane } = useSidePane();

  useEffect(() => {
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
  }, [toggleSidePane]);

  return (
    <>
      <WindowBar
        {...windowBarProps}
        sidePaneOpen={isRenderedOpen}
        sidePaneDisabled={suspended}
        onToggleSidePane={toggleSidePane}
      />
      <div className="app-body">
        {navRail}
        <div
          className={`app-workspace-panels${
            isRenderedOpen && state.fullscreen ? ' is-sidepane-fullscreen' : ''
          }`}
        >
          {mainStage}
          <SidePaneHost />
        </div>
      </div>
    </>
  );
}
