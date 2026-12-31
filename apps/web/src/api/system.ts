export interface SystemVersionInfo {
  version: string;
  commit?: string;
  updateAvailable?: boolean;
  latestVersion?: string;
  offline: boolean;
}

const FALLBACK_VERSION: SystemVersionInfo = {
  version: 'v0.1.0-dev',
  updateAvailable: true,
  latestVersion: 'v0.1.1',
  offline: true,
};

export async function fetchSystemVersion(
  signal?: AbortSignal,
): Promise<SystemVersionInfo> {
  try {
    const res = await fetch('/api/v1/system/version', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) {
      return FALLBACK_VERSION;
    }
    const data = (await res.json()) as Partial<SystemVersionInfo>;
    return {
      version:
        typeof data.version === 'string' && data.version.trim().length > 0
          ? data.version
          : FALLBACK_VERSION.version,
      commit: typeof data.commit === 'string' ? data.commit : undefined,
      updateAvailable:
        typeof data.updateAvailable === 'boolean'
          ? data.updateAvailable
          : false,
      latestVersion:
        typeof data.latestVersion === 'string' ? data.latestVersion : undefined,
      offline: false,
    };
  } catch {
    return FALLBACK_VERSION;
  }
}
