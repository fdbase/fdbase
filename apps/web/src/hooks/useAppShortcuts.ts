import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { NavSection } from '../shell/NavRail';
import type { BootState } from '../state/app-store';

interface DesktopOsCommandBridge {
  onOsCommand?: (
    listener: (ev: { command?: string }) => void,
  ) => (() => void) | void;
}

export interface UseAppShortcutsOptions {
  readonly bootState: BootState;
  readonly effectiveSection: NavSection;
  readonly showRosterToggle: boolean;
  readonly onToggleCommandPalette: () => void;
  readonly onGoBack: () => void;
  readonly onGoForward: () => void;
  readonly onNavigateSection: (section: NavSection) => void;
  readonly onToggleRoster: () => void;
  readonly onExpandRosterAndFocusSearch: () => void;
}

export function useAppShortcuts({
  bootState,
  effectiveSection,
  showRosterToggle,
  onToggleCommandPalette,
  onGoBack,
  onGoForward,
  onNavigateSection,
  onToggleRoster,
  onExpandRosterAndFocusSearch,
}: UseAppShortcutsOptions) {
  useEffect(() => {
    if (bootState !== 'ready') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        onToggleCommandPalette();
        return;
      }
      if (key === '[' && !event.shiftKey) {
        event.preventDefault();
        onGoBack();
        return;
      }
      if (key === ']' && !event.shiftKey) {
        event.preventDefault();
        onGoForward();
        return;
      }
      if (key === ',' && !event.shiftKey) {
        event.preventDefault();
        onNavigateSection('settings');
        return;
      }
      if (key === 's' && event.shiftKey && showRosterToggle) {
        event.preventDefault();
        onToggleRoster();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    bootState,
    onGoBack,
    onGoForward,
    onNavigateSection,
    onToggleCommandPalette,
    onToggleRoster,
    showRosterToggle,
  ]);

  useEffect(() => {
    if (bootState !== 'ready' || typeof window === 'undefined') return;
    const g = window as unknown as {
      fdbaseDesktop?: DesktopOsCommandBridge;
      fdbaseRemote?: DesktopOsCommandBridge;
    };
    const onOsCommand =
      g.fdbaseDesktop?.onOsCommand ?? g.fdbaseRemote?.onOsCommand;
    if (typeof onOsCommand !== 'function') return;

    const unsubscribe = onOsCommand((ev) => {
      switch (ev?.command) {
        case 'toggle-command-palette':
          onToggleCommandPalette();
          break;
        case 'go-home':
          onNavigateSection('chat');
          break;
        case 'focus-search':
          if (effectiveSection === 'chat') onExpandRosterAndFocusSearch();
          else onToggleCommandPalette();
          break;
        case 'nav-back':
          onGoBack();
          break;
        case 'nav-forward':
          onGoForward();
          break;
        case 'toggle-zen-mode':
          onToggleRoster();
          break;
        default:
          break;
      }
    });

    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [
    bootState,
    effectiveSection,
    onExpandRosterAndFocusSearch,
    onGoBack,
    onGoForward,
    onNavigateSection,
    onToggleCommandPalette,
    onToggleRoster,
  ]);
}

export type AppOverlaySetter = Dispatch<SetStateAction<unknown>>;
