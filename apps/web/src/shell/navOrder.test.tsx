import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEB_NAV_ORDER,
  reorderWebNavList,
  sanitizeWebNavOrder,
} from './navOrder';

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
