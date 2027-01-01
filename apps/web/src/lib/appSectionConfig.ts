import type { NavSection } from '../shell/NavRail';

const PUBLIC_SHARE_PATH_RE = /^\/share\/([^/]+)$/;
const PUBLIC_FORM_SHARE_PATH_RE = /^\/share\/([^/]+)\/form$/;
const SPACE_PATH_RE = /^\/spaces\/([^/]+)(?:\/|$)/;

export function matchRouteSpaceSegment(pathname: string): string | null {
  const match = SPACE_PATH_RE.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function matchPublicFormShareToken(pathname: string): string | null {
  const match = PUBLIC_FORM_SHARE_PATH_RE.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function matchPublicShareToken(pathname: string): string | null {
  const match = PUBLIC_SHARE_PATH_RE.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export const SECTION_PLUGIN_MAP: Partial<Record<NavSection, string>> = {
  chat: 'core.chat',
  bots: 'core.bots',
  kb: 'core.workspace',
  tables: 'core.tables',
  meetings: 'core.meetings',
  workflows: 'core.workflows',
  calendar: 'core.calendar',
};

export const CORE_PLUGIN_SECTIONS: NavSection[] = [
  'chat',
  'bots',
  'kb',
  'tables',
  'meetings',
  'workflows',
  'calendar',
];

export const MAX_NAV_HISTORY = 50;

export function resolveSectionContextTitle(
  effectiveSection: NavSection,
  selectedConversationTitle?: string | null,
): string {
  switch (effectiveSection) {
    case 'chat':
      return selectedConversationTitle || 'AI 中枢';
    case 'approvals':
      return '系统设置 · 审批记录';
    case 'bots':
      return 'AI 中枢 · 专职岗位';
    case 'kb':
      return '知识工作区';
    case 'tables':
      return '多维表格';
    case 'calendar':
      return '日程日历';
    case 'meetings':
      return '会议录音与纪要';
    case 'workflows':
      return 'AI 中枢 · 自动化与工作流';
    case 'extensions':
      return '扩展中心';
    default:
      return '系统设置';
  }
}
