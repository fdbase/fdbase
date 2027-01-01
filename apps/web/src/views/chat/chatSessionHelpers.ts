import type { NavSection } from '../../shell/NavRail';
import {
  applyLocalRunEventToTurn,
  type LocalRunTurn,
  type RawLocalRunEvent,
} from '../chat-local-harness';

export const VALID_NAV_SECTIONS: ReadonlySet<NavSection> = new Set([
  'chat',
  'approvals',
  'bots',
  'kb',
  'tables',
  'calendar',
  'meetings',
  'workflows',
  'extensions',
  'settings',
]);

export const DEFAULT_TITLES = new Set([
  '',
  '新对话',
  '未命名对话',
  'New Conversation',
]);

export function deriveAutoTitle(rawText: string): string {
  const cleaned = rawText
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

/**
 * Pure state transition for applying a local harness run event to `localTurns`
 * without triggering side effects or nested `setState` calls inside updaters.
 */
export function applyLocalRunEventToTurns(
  prev: readonly LocalRunTurn[],
  runId: string,
  ev: RawLocalRunEvent,
): LocalRunTurn[] {
  let matched = false;
  const next = prev.map((turn) => {
    if (turn.runId !== runId) return turn;
    matched = true;
    return applyLocalRunEventToTurn(turn, ev);
  });
  return matched ? next : (prev as LocalRunTurn[]);
}
