import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEB_NAV_ORDER,
  reorderWebNavList,
  sanitizeWebNavOrder,
} from './navOrder';
import { resolveSectionContextTitle } from '../lib/appSectionConfig';

const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};

describe('Web NavRail magnetic order helpers', () => {
  it('sanitizes invalid/duplicate entries and fills missing defaults', () => {
    expect(sanitizeWebNavOrder(['tables', 'nope', 'tables'])).toEqual([
      'tables',
      'chat',
      'kb',
    ]);
    expect(sanitizeWebNavOrder(null)).toEqual([...DEFAULT_WEB_NAV_ORDER]);
  });

  it('reorders immutably across indices', () => {
    expect(reorderWebNavList(['chat', 'kb', 'tables'], 2, 0)).toEqual([
      'tables',
      'chat',
      'kb',
    ]);
    expect(reorderWebNavList(['chat', 'kb', 'tables'], 0, 2)).toEqual([
      'kb',
      'tables',
      'chat',
    ]);
  });
});

describe('ADR-0012 Web two-char primary nav and legacy CommandPalette aliases', () => {
  it('converges primary & secondary NavRail items and section context titles to strict two-char labels', () => {
    const primarySrc = readFileSync(new URL('./NavPrimaryItems.tsx', import.meta.url), 'utf8');
    const railSrc = readFileSync(new URL('./NavRail.tsx', import.meta.url), 'utf8');

    expect(primarySrc).toContain("label: '沟通'");
    expect(primarySrc).toContain("label: '知识'");
    expect(primarySrc).toContain("label: '表格'");
    expect(primarySrc).not.toContain("label: 'AI 中枢'");
    expect(primarySrc).not.toContain("label: '知识工作区'");
    expect(primarySrc).not.toContain("label: '多维表格'");

    expect(railSrc).toContain("label: '日历'");
    expect(railSrc).toContain("label: '会议'");
    expect(railSrc).toContain("label: '插件'");

    for (const [section, expected] of [
      ['chat', '沟通'],
      ['kb', '知识'],
      ['tables', '表格'],
      ['calendar', '日历'],
      ['meetings', '会议'],
      ['extensions', '插件'],
    ] as const) {
      const title = resolveSectionContextTitle(section);
      expect(title).toBe(expected);
      expect([...title]).toHaveLength(2);
    }
  });

  it('retains legacy search keywords (对话 / 插件市场 / 知识库) in CommandPalette', () => {
    const paletteSrc = readFileSync(new URL('./CommandPalette.tsx', import.meta.url), 'utf8');

    expect(paletteSrc).toContain("title: '打开沟通'");
    expect(paletteSrc).toContain("title: '打开知识'");
    expect(paletteSrc).toContain("title: '打开插件'");
    expect(paletteSrc).toContain('沟通 对话');
    expect(paletteSrc).toContain('插件 插件市场');
    expect(paletteSrc).toContain('知识 知识库');
  });
});
