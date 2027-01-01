import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { SidePaneContentRenderer } from './SidePaneContentRenderers';
import {
  clampSidePaneWidth,
  useSidePane,
} from './sidePaneStore';
import { SidePaneTabBar } from './SidePaneTabBar';
import { SIDE_PANE_MIN_WIDTH } from './sidePaneTypes';
import './side-pane.css';

export function SidePaneHost() {
  const {
    state,
    visibleTabs,
    activeTab,
    isRenderedOpen,
    setSidePaneWidth,
  } = useSidePane();

  const [dragState, setDragState] = useState<'idle' | 'resizing'>('idle');
  const startXRef = useRef(0);
  const startWidthRef = useRef(state.width);

  useEffect(() => {
    if (!isRenderedOpen || state.fullscreen) {
      setDragState('idle');
      document.body.classList?.remove('col-resizing');
    }
  }, [isRenderedOpen, state.fullscreen]);

  useEffect(() => {
    return () => {
      document.body.classList?.remove('col-resizing');
    };
  }, []);

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (state.fullscreen) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      startXRef.current = event.clientX;
      startWidthRef.current = state.width;
      setDragState('resizing');
      document.body.classList.add('col-resizing');
    },
    [state.fullscreen, state.width],
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragState !== 'resizing') return;
      const delta = startXRef.current - event.clientX;
      const viewportCap =
        typeof window !== 'undefined'
          ? Math.max(SIDE_PANE_MIN_WIDTH, Math.floor(window.innerWidth * 0.68))
          : 960;
      const nextWidth = Math.min(
        viewportCap,
        clampSidePaneWidth(startWidthRef.current + delta),
      );
      setSidePaneWidth(nextWidth);
    },
    [dragState, setSidePaneWidth],
  );

  const finishResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragState !== 'resizing') return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      setDragState('idle');
      document.body.classList.remove('col-resizing');
    },
    [dragState],
  );

  // When zero tabs exist in this Space, render nothing at all so main stage stays clean.
  if (visibleTabs.length === 0) {
    return null;
  }

  return (
    <>
      {isRenderedOpen && !state.fullscreen ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧副屏宽度"
          aria-valuemin={SIDE_PANE_MIN_WIDTH}
          aria-valuenow={state.width}
          tabIndex={0}
          className={`side-pane-resize-gap${dragState === 'resizing' ? ' is-resizing' : ''}`}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              setSidePaneWidth(state.width + 24);
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              setSidePaneWidth(state.width - 24);
            }
          }}
        />
      ) : null}

      <aside
        className={`side-pane-card${state.fullscreen ? ' is-fullscreen' : ''}${
          !isRenderedOpen ? ' is-collapsed' : ''
        }`}
        aria-label="全局右侧多标签副屏"
        aria-hidden={!isRenderedOpen || undefined}
        data-testid="global-side-pane"
        style={
          !state.fullscreen && isRenderedOpen
            ? { width: `${state.width}px` }
            : undefined
        }
      >
        <SidePaneTabBar />

        <div className="side-pane-body">
          {visibleTabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                role="tabpanel"
                className={`side-pane-panel${isActive ? '' : ' is-inactive'}`}
                aria-hidden={!isActive || undefined}
                data-sidepane-panel={tab.id}
              >
                <SidePaneContentRenderer tab={tab} />
              </div>
            );
          })}
        </div>
      </aside>
    </>
  );
}
