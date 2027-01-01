import { useCallback, useEffect, useState } from 'react';
import { humanizeApiError } from '../../api/client';
import { listAuditLogs, listMembers } from '../../api/endpoints';
import type { AuditLogEntry, UserSummary } from '../../api/types';
import { AUDIT_PAGE_SIZE } from './types';

export function useSettingsAudit() {
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [memberMap, setMemberMap] = useState<Record<string, UserSummary>>({});
  const [offset, setOffset] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'loading'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const loadLogs = useCallback(async (nextOffset: number, signal?: AbortSignal) => {
    setPhase('loading');
    setError(null);
    try {
      const list = await listAuditLogs({ limit: AUDIT_PAGE_SIZE, offset: nextOffset }, signal);
      if (!signal?.aborted) setLogs(list);
    } catch (err) {
      if (!signal?.aborted) setError(humanizeApiError(err));
    } finally {
      if (!signal?.aborted) setPhase('idle');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadLogs(offset, controller.signal);
    return () => controller.abort();
  }, [loadLogs, offset]);

  useEffect(() => {
    const controller = new AbortController();
    listMembers(controller.signal)
      .then((list) => {
        const map: Record<string, UserSummary> = {};
        for (const item of list) map[item.id] = item;
        setMemberMap(map);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const hasPrev = offset > 0;
  const hasNext = logs.length === AUDIT_PAGE_SIZE;

  const resolveActor = useCallback(
    (actorId: string | null | undefined): string => {
      if (!actorId) return '系统';
      const member = memberMap[actorId];
      if (member) return member.display_name;
      return actorId.length > 10 ? `${actorId.slice(0, 8)}…` : actorId;
    },
    [memberMap],
  );

  const goPrev = useCallback(() => setOffset((prev) => Math.max(0, prev - AUDIT_PAGE_SIZE)), []);
  const goNext = useCallback(() => setOffset((prev) => prev + AUDIT_PAGE_SIZE), []);
  const toggleExpanded = useCallback((id: number) => {
    setExpandedId((prev) => (prev === id ? null : id));
  }, []);

  return {
    logs, offset, phase, error, expandedId, hasPrev, hasNext,
    loadLogs, resolveActor, goPrev, goNext, toggleExpanded,
  };
}
