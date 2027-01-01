import { describe, expect, it } from 'vitest';
import {
  useSettingsAudit as barrelAudit,
  useSettingsGeneral as barrelGeneral,
  useSettingsSecurity as barrelSecurity,
} from '../useSettings';
import { buildSecurityConfirmMeta } from './securityHelpers';
import { useSettingsAudit } from './useSettingsAudit';
import { useSettingsGeneral } from './useSettingsGeneral';
import { useSettingsSecurity } from './useSettingsSecurity';

describe('Wave 2 Slice 1c: useSettings complete barrel & security helpers', () => {
  it('re-exports useSettingsAudit, useSettingsGeneral, and useSettingsSecurity identically from useSettings barrel', () => {
    expect(barrelAudit).toBe(useSettingsAudit);
    expect(barrelGeneral).toBe(useSettingsGeneral);
    expect(barrelSecurity).toBe(useSettingsSecurity);
  });

  it('builds localized confirmation metadata for all security confirm targets', () => {
    expect(buildSecurityConfirmMeta(null)).toEqual({
      title: '',
      description: '',
      confirmLabel: '确认',
    });

    expect(
      buildSecurityConfirmMeta({
        kind: 'session',
        item: {
          id: 's1',
          is_current: true,
          user_agent: 'Safari',
          ip_addr: '127.0.0.1',
          created_at: '2026-01-01T00:00:00Z',
          expires_at: '2026-02-01T00:00:00Z',
        },
      }).description,
    ).toContain('退出登录');

    expect(
      buildSecurityConfirmMeta({
        kind: 'token_rotate',
        item: {
          id: 't1',
          org_id: 'org-1',
          user_id: 'u1',
          name: 'CI Bot',
          token_prefix: 'fdb_',
          scopes: ['read'],
          expires_at: '2026-02-01T00:00:00Z',
          created_at: '2026-01-01T00:00:00Z',
        },
      }),
    ).toMatchObject({ title: '轮换 API 令牌', confirmLabel: '确认轮换' });

    expect(
      buildSecurityConfirmMeta({
        kind: 'oidc_delete',
        item: {
          id: 'o1',
          org_id: 'org-1',
          slug: 'okta',
          display_name: 'Okta SSO',
          issuer_url: 'https://okta.example.com',
          client_id: 'cid',
          has_client_secret: true,
          allow_private: false,
          scopes: 'openid email profile',
          auto_provision: true,
          enabled: true,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      }),
    ).toMatchObject({ title: '删除 OIDC 登录源', confirmLabel: '确认删除' });
  });
});
