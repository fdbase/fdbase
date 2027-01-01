import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { humanizeApiError } from '../../api/client';
import { checkUpdates, fetchSettings, listUpdateJobs, updateSettings } from '../../api/endpoints';
import type { SystemSettingsView, UpdateCheckResponse, UpdateJobSummary } from '../../api/types';
import { useAppActions, useAppSession, type ThemePreference } from '../../state/app-store';
import type { SettingsFeedback } from './types';

export type GeneralAsyncPhase = 'idle' | 'loading' | 'saving' | 'checking';

export interface GeneralFormState {
  siteName: string;
  defaultTheme: string;
  updateChannel: string;
  manifestUrl: string;
}

export function useSettingsGeneral(isAdmin: boolean) {
  const { theme, versionInfo, updateCheck } = useAppSession();
  const { setTheme, refreshUpdates } = useAppActions();
  const [settings, setSettings] = useState<SystemSettingsView | null>(null);
  const [form, setForm] = useState<GeneralFormState>({
    siteName: '',
    defaultTheme: 'system',
    updateChannel: 'stable',
    manifestUrl: '',
  });
  const [jobs, setJobs] = useState<UpdateJobSummary[]>([]);
  const [liveCheck, setLiveCheck] = useState<UpdateCheckResponse | null>(null);
  const [phase, setPhase] = useState<GeneralAsyncPhase>('loading');
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setPhase('loading');
    setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
    try {
      const [settingsRes, jobsRes] = await Promise.all([
        fetchSettings(signal),
        listUpdateJobs(20, signal).catch(() => []),
      ]);
      if (signal?.aborted) return;
      setSettings(settingsRes);
      setForm({
        siteName: settingsRes.site_name,
        defaultTheme: settingsRes.default_theme || 'system',
        updateChannel: settingsRes.update_channel || 'stable',
        manifestUrl: settingsRes.update_manifest_url ?? '',
      });
      setJobs(jobsRes);
    } catch (err) {
      if (signal?.aborted) return;
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      if (!signal?.aborted) setPhase('idle');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const updateFormField = useCallback(
    (field: keyof GeneralFormState, value: string) => {
      setForm((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleSaveSettings = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!isAdmin) return;
      setPhase('saving');
      setFeedback({ kind: 'none' });
      try {
        const updated = await updateSettings({
          site_name: form.siteName.trim() || null,
          default_theme: form.defaultTheme,
          update_channel: form.updateChannel,
          update_manifest_url: form.manifestUrl.trim() || null,
        });
        setSettings(updated);
        setForm({
          siteName: updated.site_name,
          defaultTheme: updated.default_theme,
          updateChannel: updated.update_channel,
          manifestUrl: updated.update_manifest_url ?? '',
        });
        setFeedback({ kind: 'notice', message: '系统设置已保存。' });
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase('idle');
      }
    },
    [form, isAdmin],
  );

  const handleCheckUpdates = useCallback(async () => {
    setPhase('checking');
    setFeedback({ kind: 'none' });
    try {
      const res = await checkUpdates();
      setLiveCheck(res);
      await refreshUpdates();
      setJobs(await listUpdateJobs(20).catch(() => jobs));
      setFeedback({
        kind: 'notice',
        message: res.update_available
          ? `检测到新版本 ${res.latest_version ?? ''}，可点击「查看版本详情」获取升级命令。`
          : `当前版本 ${res.current_version} 已是最新。`,
      });
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setPhase('idle');
    }
  }, [jobs, refreshUpdates]);

  const effectiveCheck = liveCheck ?? updateCheck;
  const currentVersion =
    effectiveCheck?.current_version ?? versionInfo?.version ?? '0.1.0';

  return {
    theme, setTheme: setTheme as (next: ThemePreference) => void, settings, form,
    jobs, phase, feedback, effectiveCheck, currentVersion,
    updateFormField, handleSaveSettings, handleCheckUpdates,
  };
}
