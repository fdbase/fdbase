import { act, useCallback, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveSettingsSection } from '../hooks/useSettings';
import { installMiniDom } from '../test/miniDom';
import type { NavSection } from './NavRail';

const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};

vi.mock('../state/app-store', () => {
  const refreshUpdates = vi.fn(async () => {});
  const user = {
    id: 'u-1',
    role: 'owner',
    display_name: 'Admin',
    email: 'a@b.c',
  };
  return {
    useAppSession: () => ({ user, updateCheck: null }),
    useAppActions: () => ({ refreshUpdates }),
    useAppState: () => ({ user, updateCheck: null, refreshUpdates }),
  };
});

import { useSettings } from '../hooks/useSettings';

describe('U1 regression: single mounted SettingsView with lifted activeSettingsSection', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
  });

  it('App.tsx renders a single SettingsView node and lifts activeSettingsSection', () => {
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    const settingsJsxMatches = appSource.match(/<SettingsView\b/g) ?? [];
    expect(settingsJsxMatches).toHaveLength(1);
    expect(appSource).toContain('activeSettingsSection');
    expect(appSource).toContain('handleSelectSettingsSection');
    expect(appSource).not.toContain('pendingApprovalCount={pendingApprovalCount}');
  });

  it('switching from approvals to any other settings sidebar section keeps SettingsView mounted and preserves the clicked section', async () => {
    let mountCount = 0;
    let unmountCount = 0;
    let observedSection: LiveSettingsSection | null = null;
    let triggerSidebarClick: ((next: LiveSettingsSection) => void) | null = null;
    let triggerNavClick: ((next: NavSection) => void) | null = null;
    let observedNav: NavSection = 'approvals';

    function FakeSettingsView({
      section,
      onSectionChange,
    }: {
      section: LiveSettingsSection;
      onSectionChange: (next: LiveSettingsSection) => void;
    }) {
      const { activeSection, handleSelectSection } = useSettings({
        section,
        onSectionChange,
      });
      useEffect(() => {
        mountCount += 1;
        return () => {
          unmountCount += 1;
        };
      }, []);
      observedSection = activeSection;
      triggerSidebarClick = handleSelectSection;
      return null;
    }

    function AppSettingsShellHarness() {
      const [effectiveSection, setEffectiveSection] =
        useState<NavSection>('approvals');
      const [activeSettingsSection, setActiveSettingsSection] =
        useState<LiveSettingsSection>('approvals');

      const handleNavigateSection = useCallback((next: NavSection) => {
        if (next === 'approvals') {
          setActiveSettingsSection('approvals');
        } else if (next === 'settings') {
          setActiveSettingsSection((prev) =>
            prev === 'approvals' ? 'spaces' : prev,
          );
        }
        setEffectiveSection(next);
      }, []);

      const handleSelectSettingsSection = useCallback(
        (next: LiveSettingsSection) => {
          setActiveSettingsSection(next);
          const targetNav: NavSection =
            next === 'approvals' ? 'approvals' : 'settings';
          if (effectiveSection !== targetNav) {
            setEffectiveSection(targetNav);
          }
        },
        [effectiveSection],
      );

      observedNav = effectiveSection;
      triggerNavClick = handleNavigateSection;

      return effectiveSection === 'bots' ? null : (
        <FakeSettingsView
          section={
            effectiveSection === 'approvals'
              ? 'approvals'
              : activeSettingsSection
          }
          onSectionChange={handleSelectSettingsSection}
        />
      );
    }

    await act(async () => {
      root!.render(<AppSettingsShellHarness />);
    });

    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(observedNav).toBe('approvals');
    expect(observedSection).toBe('approvals');

    // Click 'providers' from the Settings sidebar while in 'approvals'
    await act(async () => {
      triggerSidebarClick!('providers');
    });

    // Must NOT unmount/remount and must NOT reset back to 'spaces'!
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(observedNav).toBe('settings');
    expect(observedSection).toBe('providers');

    // Click back to 'approvals' from Settings sidebar
    await act(async () => {
      triggerSidebarClick!('approvals');
    });

    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(observedNav).toBe('approvals');
    expect(observedSection).toBe('approvals');

    // Click Settings nav icon while on 'approvals' -> cleanly switches to 'spaces' without remounting
    await act(async () => {
      triggerNavClick!('settings');
    });

    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(observedNav).toBe('settings');
    expect(observedSection).toBe('spaces');
  });
});

describe('U7 regression: ApprovalInboxPopover, window-bar.css & NavRail contract', () => {
  it('removes --accent-fill from repeated cards, restores cutout border and --morph curve, and removes dead NavRail prop', () => {
    const windowBarCss = readFileSync(
      new URL('./window-bar.css', import.meta.url),
      'utf8',
    );
    const popoverSrc = readFileSync(
      new URL('./ApprovalInboxPopover.tsx', import.meta.url),
      'utf8',
    );
    const navRailSrc = readFileSync(
      new URL('./NavRail.tsx', import.meta.url),
      'utf8',
    );
    const navUserPopoverSrc = readFileSync(
      new URL('./NavUserPopover.tsx', import.meta.url),
      'utf8',
    );

    // No primary --accent-fill CTA inside repeated approval cards
    const approvalInboxCss = windowBarCss.slice(
      windowBarCss.indexOf('.approval-inbox-trigger'),
    );
    expect(approvalInboxCss).not.toContain('--accent-fill');
    expect(approvalInboxCss).not.toContain('--on-accent');
    expect(approvalInboxCss).toMatch(
      /\.approval-inbox-approve-btn\s*\{\s*background-color:\s*var\(--field\);/,
    );

    // Cutout border on bell notification dot
    expect(windowBarCss).toMatch(
      /\.approval-inbox-dot\s+\.notification-dot\s*\{[^}]*1\.5px solid var\(--window-chrome\)/s,
    );

    // Popover transition uses --morph curve
    expect(windowBarCss).toMatch(
      /\.approval-inbox-popover\s*\{[^}]*var\(--morph\)/s,
    );

    // All action buttons disabled when any approval request is in flight (busyId !== null)
    expect(popoverSrc).toContain('busyId !== null');
    expect(popoverSrc).not.toContain('busyId === item.id');

    // Dead prop removed from NavRail
    expect(navRailSrc).not.toContain('pendingApprovalCount');

    // Bottom-left mental model: Settings is folded into the upward user menu (no separate rail button or version clutter)
    expect(navUserPopoverSrc).toContain('side="top" align="start"');
    expect(navRailSrc).not.toContain('aria-label="系统设置"');
    expect(navUserPopoverSrc).not.toContain('nav-user-popover-version');
    expect(navUserPopoverSrc).not.toContain('nav-user-popover-role');
  });
});
