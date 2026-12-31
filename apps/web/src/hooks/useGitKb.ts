import { useCallback, useEffect, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  checkGitKbRemote,
  deleteGitKbConfig,
  getGitKbConfig,
  listGitKbRuns,
  pullGitKb,
  pushGitKb,
  upsertGitKbConfig,
  type GitKbAuthKind,
  type GitKbRemoteCheckResponse,
  type GitKbRepoConfigSummary,
  type GitKbSyncResult,
  type GitKbSyncRunSummary,
} from '../api/gitkb';

export type GitKbPhase =
  | 'idle'
  | 'loading'
  | 'saving'
  | 'checking'
  | 'pulling'
  | 'pushing'
  | 'deleting';

export interface GitKbDraft {
  remoteUrl: string;
  branch: string;
  pathPrefix: string;
  authKind: GitKbAuthKind;
  credentialSecret: string;
  allowSsh: boolean;
  requirePushApproval: boolean;
  autoRagSync: boolean;
}

const DEFAULT_DRAFT: GitKbDraft = {
  remoteUrl: '',
  branch: 'main',
  pathPrefix: '',
  authKind: 'none',
  credentialSecret: '',
  allowSsh: false,
  requirePushApproval: false,
  autoRagSync: true,
};

function draftFromConfig(config: GitKbRepoConfigSummary | null): GitKbDraft {
  if (!config) {
    return { ...DEFAULT_DRAFT };
  }
  return {
    remoteUrl: config.remote_url,
    branch: config.branch,
    pathPrefix: config.path_prefix,
    authKind: config.auth_kind,
    credentialSecret: '',
    allowSsh: config.allow_ssh,
    requirePushApproval: config.require_push_approval,
    autoRagSync: config.auto_rag_sync,
  };
}

function mergeRunHistory(
  prev: GitKbSyncRunSummary[],
  nextRun: GitKbSyncRunSummary,
): GitKbSyncRunSummary[] {
  return [nextRun, ...prev.filter((item) => item.id !== nextRun.id)].slice(
    0,
    20,
  );
}

export interface UseGitKbOptions {
  open: boolean;
  spaceId: string | null;
  onSynced?: () => void;
}

export function useGitKb({ open, spaceId, onSynced }: UseGitKbOptions) {
  const [config, setConfig] = useState<GitKbRepoConfigSummary | null>(null);
  const [runs, setRuns] = useState<GitKbSyncRunSummary[]>([]);
  const [remoteCheck, setRemoteCheck] =
    useState<GitKbRemoteCheckResponse | null>(null);
  const [lastResult, setLastResult] = useState<GitKbSyncResult | null>(null);
  const [phase, setPhase] = useState<GitKbPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<GitKbDraft>(DEFAULT_DRAFT);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId) {
        setConfig(null);
        setRuns([]);
        setRemoteCheck(null);
        setLastResult(null);
        setDraft(DEFAULT_DRAFT);
        setPhase('idle');
        return;
      }

      setPhase('loading');
      setError(null);
      try {
        const fetchedConfig = await getGitKbConfig(spaceId, signal);
        if (signal?.aborted) return;

        setConfig(fetchedConfig);
        setDraft(draftFromConfig(fetchedConfig));

        if (fetchedConfig) {
          const fetchedRuns = await listGitKbRuns(spaceId, 20, signal);
          if (signal?.aborted) return;
          setRuns(fetchedRuns);
        } else {
          setRuns([]);
        }
        setPhase('idle');
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
        setPhase('idle');
      }
    },
    [spaceId],
  );

  useEffect(() => {
    if (!open || !spaceId) return;
    const controller = new AbortController();
    setRemoteCheck(null);
    setLastResult(null);
    setNotice(null);
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load, open, spaceId]);

  const setRemoteUrl = useCallback((remoteUrl: string) => {
    setDraft((prev) => ({ ...prev, remoteUrl }));
  }, []);

  const setBranch = useCallback((branch: string) => {
    setDraft((prev) => ({ ...prev, branch }));
  }, []);

  const setPathPrefix = useCallback((pathPrefix: string) => {
    setDraft((prev) => ({ ...prev, pathPrefix }));
  }, []);

  const setAuthKind = useCallback((authKind: GitKbAuthKind) => {
    setDraft((prev) => ({
      ...prev,
      authKind,
      credentialSecret: authKind === 'none' ? '' : prev.credentialSecret,
    }));
  }, []);

  const setCredentialSecret = useCallback((credentialSecret: string) => {
    setDraft((prev) => ({ ...prev, credentialSecret }));
  }, []);

  const setAllowSsh = useCallback((allowSsh: boolean) => {
    setDraft((prev) => ({ ...prev, allowSsh }));
  }, []);

  const setRequirePushApproval = useCallback((requirePushApproval: boolean) => {
    setDraft((prev) => ({ ...prev, requirePushApproval }));
  }, []);

  const setAutoRagSync = useCallback((autoRagSync: boolean) => {
    setDraft((prev) => ({ ...prev, autoRagSync }));
  }, []);

  const resetDraft = useCallback(() => {
    setDraft(draftFromConfig(config));
  }, [config]);

  const saveConfig = useCallback(async (): Promise<boolean> => {
    if (!spaceId) return false;
    const trimmedUrl = draft.remoteUrl.trim();
    if (!trimmedUrl) {
      setError('请先填写远端 Git 仓库地址。');
      return false;
    }

    setPhase('saving');
    setError(null);
    setNotice(null);

    try {
      const trimmedSecret = draft.credentialSecret.trim();
      const saved = await upsertGitKbConfig({
        space_id: spaceId,
        remote_url: trimmedUrl,
        branch: draft.branch.trim() || 'main',
        path_prefix: draft.pathPrefix.trim(),
        auth_kind: draft.authKind,
        credential_secret:
          draft.authKind !== 'none' && trimmedSecret.length > 0
            ? trimmedSecret
            : undefined,
        allow_ssh: draft.allowSsh,
        require_push_approval: draft.requirePushApproval,
        auto_rag_sync: draft.autoRagSync,
      });

      setConfig(saved);
      setDraft(draftFromConfig(saved));
      setRemoteCheck(null);
      setNotice(config ? '仓库同步配置已更新。' : '已成功绑定 Git 仓库。');
      setPhase('idle');
      return true;
    } catch (err) {
      setError(humanizeApiError(err));
      setPhase('idle');
      return false;
    }
  }, [config, draft, spaceId]);

  const clearCredential = useCallback(async (): Promise<boolean> => {
    if (!spaceId || !config) return false;

    setPhase('saving');
    setError(null);
    setNotice(null);

    try {
      const saved = await upsertGitKbConfig({
        space_id: spaceId,
        remote_url: config.remote_url,
        branch: config.branch,
        path_prefix: config.path_prefix,
        auth_kind: config.auth_kind,
        clear_credential: true,
        allow_ssh: config.allow_ssh,
        require_push_approval: config.require_push_approval,
        auto_rag_sync: config.auto_rag_sync,
      });

      setConfig(saved);
      setDraft(draftFromConfig(saved));
      setNotice('已清除已保存的仓库凭据。');
      setPhase('idle');
      return true;
    } catch (err) {
      setError(humanizeApiError(err));
      setPhase('idle');
      return false;
    }
  }, [config, spaceId]);

  const checkRemote = useCallback(async (): Promise<void> => {
    if (!spaceId) return;
    setPhase('checking');
    setError(null);
    setNotice(null);

    try {
      const result = await checkGitKbRemote(spaceId);
      setRemoteCheck(result);
      if (result.ok) {
        setNotice(
          result.diverged
            ? '远端仓库可访问，但检测到远端分支已更新，建议先拉取同步。'
            : '远端仓库连接正常，当前已是最新状态。',
        );
      } else {
        setError(result.message || '远端仓库连通性检查未通过。');
      }
      setPhase('idle');
    } catch (err) {
      setError(humanizeApiError(err));
      setPhase('idle');
    }
  }, [spaceId]);

  const pull = useCallback(
    async (dryRun?: boolean): Promise<GitKbSyncResult | null> => {
      if (!spaceId) return null;
      setPhase('pulling');
      setError(null);
      setNotice(null);

      try {
        const result = await pullGitKb(spaceId, dryRun);
        setLastResult(result);
        setConfig(result.config);
        setRuns((prev) => mergeRunHistory(prev, result.run));
        setRemoteCheck(null);

        if (result.conflict_detected || result.run.status === 'conflict') {
          setNotice(null);
        } else if (result.run.status === 'succeeded') {
          const { files_added, files_updated, files_deleted } = result.run;
          setNotice(
            dryRun
              ? `预演完成：预计新增 ${files_added}、更新 ${files_updated}、删除 ${files_deleted} 篇文档。`
              : `拉取同步完成：新增 ${files_added}、更新 ${files_updated}、删除 ${files_deleted} 篇文档。`,
          );
          if (!dryRun) {
            onSynced?.();
          }
        } else if (result.run.message) {
          setError(result.run.message);
        }

        setPhase('idle');
        return result;
      } catch (err) {
        setError(humanizeApiError(err));
        setPhase('idle');
        return null;
      }
    },
    [onSynced, spaceId],
  );

  const push = useCallback(
    async (
      commitMessage?: string,
      dryRun?: boolean,
    ): Promise<GitKbSyncResult | null> => {
      if (!spaceId) return null;
      setPhase('pushing');
      setError(null);
      setNotice(null);

      try {
        const result = await pushGitKb(spaceId, commitMessage, dryRun);
        setLastResult(result);
        setConfig(result.config);
        setRuns((prev) => mergeRunHistory(prev, result.run));
        setRemoteCheck(null);

        if (result.conflict_detected || result.run.status === 'conflict') {
          setNotice(null);
        } else if (result.requires_approval) {
          setNotice(null);
        } else if (result.run.status === 'succeeded') {
          const { files_added, files_updated, files_deleted } = result.run;
          setNotice(
            dryRun
              ? `预演完成：预计推送新增 ${files_added}、更新 ${files_updated}、删除 ${files_deleted} 个文件。`
              : `推送完成：新增 ${files_added}、更新 ${files_updated}、删除 ${files_deleted} 个文件。`,
          );
        } else if (result.run.message) {
          setError(result.run.message);
        }

        setPhase('idle');
        return result;
      } catch (err) {
        setError(humanizeApiError(err));
        setPhase('idle');
        return null;
      }
    },
    [spaceId],
  );

  const removeBinding = useCallback(async (): Promise<boolean> => {
    if (!spaceId) return false;
    setPhase('deleting');
    setError(null);
    setNotice(null);

    try {
      await deleteGitKbConfig(spaceId);
      setConfig(null);
      setRuns([]);
      setRemoteCheck(null);
      setLastResult(null);
      setDraft(DEFAULT_DRAFT);
      setNotice('已解除当前空间的 Git 仓库绑定。');
      setPhase('idle');
      return true;
    } catch (err) {
      setError(humanizeApiError(err));
      setPhase('idle');
      return false;
    }
  }, [spaceId]);

  const clearFeedback = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  return {
    config,
    runs,
    remoteCheck,
    lastResult,
    phase,
    error,
    notice,
    remoteUrl: draft.remoteUrl,
    setRemoteUrl,
    branch: draft.branch,
    setBranch,
    pathPrefix: draft.pathPrefix,
    setPathPrefix,
    authKind: draft.authKind,
    setAuthKind,
    credentialSecret: draft.credentialSecret,
    setCredentialSecret,
    allowSsh: draft.allowSsh,
    setAllowSsh,
    requirePushApproval: draft.requirePushApproval,
    setRequirePushApproval,
    autoRagSync: draft.autoRagSync,
    setAutoRagSync,
    resetDraft,
    refresh: load,
    saveConfig,
    clearCredential,
    checkRemote,
    pull,
    push,
    removeBinding,
    clearFeedback,
  };
}
