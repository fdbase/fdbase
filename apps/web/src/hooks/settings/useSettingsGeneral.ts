import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { humanizeApiError } from '../../api/client';
import { checkUpdates, fetchSettings, listUpdateJobs, updateSettings } from '../../api/endpoints';
import type { SystemSettingsView, UpdateCheckResponse, UpdateJobSummary } from '../../api/types';
import {
  useAppActions,
  useAppSession,
  type AccentColorId,
  type ThemePackId,
  type ThemePreference,
} from '../../state/app-store';
import { subscribeUpdaterLifecycleEvents } from '../../state/updaterLiveBus';
import {
  formatVersionTag,
  localizeUpdaterMessage,
  normalizeUpdateChannel,
  resolveUpdateCheckStatus,
} from '../../views/settings/updaterHelpers';
import type { SettingsFeedback } from './types';

export type GeneralAsyncPhase = 'idle' | 'loading' | 'saving' | 'checking';

export interface GeneralFormState {
  siteName: string;
  defaultTheme: string;
  updateChannel: string;
  manifestUrl: string;
}

export function useSettingsGeneral(isAdmin: boolean) {
  const { theme, themePack, accentColor, versionInfo, updateCheck } = useAppSession();
  const { setTheme, setThemePack, setAccentColor, refreshUpdates } = useAppActions();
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
        updateChannel: normalizeUpdateChannel(settingsRes.update_channel),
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

  useEffect(() => {
    return subscribeUpdaterLifecycleEvents((event) => {
      if (
        event.type === 'updater.available' ||
        event.type === 'updater.completed' ||
        event.type === 'updater.rolled_back' ||
        event.type === 'updater.failed'
      ) {
        setLiveCheck(null);
      }
    });
  }, []);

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
          update_channel: normalizeUpdateChannel(form.updateChannel),
          update_manifest_url: form.manifestUrl.trim() || null,
        });
        setSettings(updated);
        setForm({
          siteName: updated.site_name,
          defaultTheme: updated.default_theme,
          updateChannel: normalizeUpdateChannel(updated.update_channel),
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
      const status = resolveUpdateCheckStatus(res);
      if (status === 'available') {
        setFeedback({
          kind: 'notice',
          message: `发现新版本 ${formatVersionTag(res.latest_version)}，可在下方查看更新说明并升级。`,
        });
      } else if (status === 'up_to_date') {
        setFeedback({
          kind: 'notice',
          message: `当前版本 ${formatVersionTag(res.current_version)} 已是最新。`,
        });
      } else if (status === 'unconfigured') {
        const reason = localizeUpdaterMessage(res.message);
        setFeedback({
          kind: 'notice',
          message: reason
            ? `未配置更新源：${reason}。`
            : '未配置更新源，请在高级选项中设置更新清单地址。',
        });
      } else {
        const reason = localizeUpdaterMessage(res.message);
        setFeedback({
          kind: 'error',
          message: reason
            ? `检查更新失败：${reason}`
            : '检查更新失败，请稍后重试。',
        });
      }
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
    theme,
    setTheme: setTheme as (next: ThemePreference) => void,
    themePack: themePack as ThemePackId,
    setThemePack: setThemePack as (next: ThemePackId) => void,
    accentColor: accentColor as AccentColorId,
    setAccentColor: setAccentColor as (next: AccentColorId) => void,
    settings,
    form,
    jobs,
    phase,
    feedback,
    effectiveCheck,
    currentVersion,
    updateFormField,
    handleSaveSettings,
    handleCheckUpdates,
  };
}
