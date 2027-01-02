import { Box, Cpu, Download, ShieldCheck } from 'lucide-react';
import type { UpdateMode } from '../../api/types';
import type { useSettingsBackupUpdater } from '../../hooks/useSettingsBackupUpdater';
import { guardFormImeEnter } from '../../lib/ime';
import {
  SettingsAdvancedDetails,
  SettingsOptionCards,
  type SettingsOptionCardItem,
} from './SettingsVisualControls';
import { formatVersionTag } from './updaterHelpers';

const UPDATE_MODE_OPTIONS: ReadonlyArray<SettingsOptionCardItem<UpdateMode>> = [
  {
    value: 'binary',
    title: '原生二进制',
    icon: <Cpu size={15} strokeWidth={1.75} />,
  },
  {
    value: 'docker',
    title: '容器镜像',
    icon: <Box size={15} strokeWidth={1.75} />,
  },
];

type BackupUpdaterState = ReturnType<typeof useSettingsBackupUpdater>;

export interface GeneralUpdaterAdvancedDisclosureProps {
  isAdmin: boolean;
  ops: BackupUpdaterState;
}

export function GeneralUpdaterAdvancedDisclosure({
  isAdmin,
  ops,
}: GeneralUpdaterAdvancedDisclosureProps) {
  const patchVerify = (patch: Partial<typeof ops.verifyForm>) =>
    ops.setVerifyForm((prev) => ({ ...prev, ...patch }));
  const patchApply = (patch: Partial<typeof ops.applyForm>) =>
    ops.setApplyForm((prev) => ({ ...prev, ...patch }));

  return (
    <div className="settings-row-stack">
      <SettingsAdvancedDetails
        summary="高级 / 离线手动验签与升级"
        badge={
          ops.verifyResult ? (
            <span
              className={`settings-pill${
                ops.verifyResult.verified ? ' is-ok' : ' is-danger'
              }`}
            >
              {ops.verifyResult.verified
                ? `验签通过 · ${formatVersionTag(ops.verifyResult.manifest.version)}`
                : '验签失败'}
            </span>
          ) : null
        }
      >
        {ops.releases.length > 0 ? (
          <div className="settings-badges">
            <span className="settings-row-sub">已缓存签名版本：</span>
            {ops.releases.slice(0, 4).map((rel) => (
              <button
                key={`${rel.version}-${rel.channel}`}
                type="button"
                className="settings-action-btn"
                disabled={!isAdmin}
                onClick={() => ops.selectReleaseForApply(rel)}
              >
                <Download size={12} strokeWidth={1.75} />
                {formatVersionTag(rel.version)} ({rel.channel})
              </button>
            ))}
          </div>
        ) : null}

        {/* Manual Ed25519 Manifest Signature Verification */}
        <form
          className="settings-updater-subform"
          onSubmit={(e) => void ops.handleVerifyManifest(e)}
          onKeyDown={guardFormImeEnter}
        >
          <span className="settings-label">Ed25519 离线清单验签</span>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="updater-manifest-b64">
                清单原文 (Base64)
              </label>
              <input
                id="updater-manifest-b64"
                className="settings-input"
                value={ops.verifyForm.manifestRawB64}
                disabled={!isAdmin || ops.verifyBusy}
                onChange={(e) =>
                  patchVerify({ manifestRawB64: e.target.value })
                }
                placeholder="粘贴 release.json 的 Base64 编码"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="updater-sig-b64">
                Ed25519 分离签名 (Base64)
              </label>
              <input
                id="updater-sig-b64"
                className="settings-input"
                value={ops.verifyForm.detachedSignatureB64}
                disabled={!isAdmin || ops.verifyBusy}
                onChange={(e) =>
                  patchVerify({ detachedSignatureB64: e.target.value })
                }
                placeholder="粘贴 release.json.sig 的 Base64 签名"
              />
            </div>
          </div>
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.verifyBusy}
              >
                <ShieldCheck size={13} strokeWidth={1.75} />
                {ops.verifyBusy ? '验签中…' : '校验 Ed25519 签名'}
              </button>
            </div>
          ) : null}
        </form>

        {/* Manual Apply Update / Path & Digest Overrides */}
        <form
          className="settings-updater-subform"
          onSubmit={ops.requestApplyUpdate}
          onKeyDown={guardFormImeEnter}
        >
          <span className="settings-label">手动指定版本与参数覆盖</span>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-target-version">
                目标版本
              </label>
              <input
                id="apply-target-version"
                className="settings-input"
                value={ops.applyForm.targetVersion}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) => patchApply({ targetVersion: e.target.value })}
                placeholder="例如：1.0.0"
              />
            </div>
            <div className="settings-field">
              <span className="settings-label">更新模式</span>
              <SettingsOptionCards
                id="apply-mode-select"
                ariaLabel="更新模式"
                value={ops.applyForm.mode}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(val) => patchApply({ mode: val })}
                options={UPDATE_MODE_OPTIONS}
                columns={2}
              />
            </div>
            <div className="settings-field is-full">
              <label className="settings-label" htmlFor="apply-artifact-url">
                增量安装包地址（可选，留空自动匹配缓存发布）
              </label>
              <input
                id="apply-artifact-url"
                className="settings-input"
                value={ops.applyForm.artifactUrl}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) => patchApply({ artifactUrl: e.target.value })}
                placeholder="留空自动使用缓存发布清单中的安装包地址"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-sha256">
                预期 SHA-256（可选）
              </label>
              <input
                id="apply-sha256"
                className="settings-input"
                value={ops.applyForm.expectedSha256}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) => patchApply({ expectedSha256: e.target.value })}
                placeholder="64 位十六进制摘要"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-signature">
                Ed25519 签名 (Base64)（可选）
              </label>
              <input
                id="apply-signature"
                className="settings-input"
                value={ops.applyForm.signatureB64}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) => patchApply({ signatureB64: e.target.value })}
                placeholder="对应安装包的 Ed25519 签名"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-binary-path">
                目标二进制路径（可选）
              </label>
              <input
                id="apply-binary-path"
                className="settings-input"
                value={ops.applyForm.targetBinaryPath}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  patchApply({ targetBinaryPath: e.target.value })
                }
                placeholder="留空自动解析当前运行程序路径"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-healthz-url">
                探活地址（可选）
              </label>
              <input
                id="apply-healthz-url"
                className="settings-input"
                value={ops.applyForm.healthzUrl}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) => patchApply({ healthzUrl: e.target.value })}
                placeholder="留空则跳过 HTTP 健康探活"
              />
            </div>
          </div>
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.applyBusy}
              >
                <Download size={13} strokeWidth={1.75} />
                {ops.applyBusy ? '升级执行中…' : '手动执行安全升级'}
              </button>
            </div>
          ) : null}
        </form>
      </SettingsAdvancedDetails>
    </div>
  );
}
