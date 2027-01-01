import { Check, Copy } from 'lucide-react';
import type { useSettingsSecurity } from '../../hooks/useSettings';

type SecurityHook = ReturnType<typeof useSettingsSecurity>;

export type SecretRevealBannersProps = Pick<
  SecurityHook,
  | 'revealedToken'
  | 'revealedShare'
  | 'setRevealedToken'
  | 'setRevealedShare'
  | 'handleCopyRevealedToken'
  | 'handleCopyRevealedShareUrl'
>;

export function SecretRevealBanners({
  revealedToken,
  revealedShare,
  setRevealedToken,
  setRevealedShare,
  handleCopyRevealedToken,
  handleCopyRevealedShareUrl,
}: SecretRevealBannersProps) {
  return (
    <>
      {revealedToken ? (
        <div className="settings-secret-reveal" role="status">
          <div className="settings-secret-reveal-head">
            <span className="settings-secret-reveal-title">
              {revealedToken.mode === 'rotated'
                ? `已轮换令牌「${revealedToken.name}」— 仅此一次展示明文`
                : `已创建令牌「${revealedToken.name}」— 仅此一次展示明文`}
            </span>
            <button
              type="button"
              className="settings-action-btn"
              onClick={() => setRevealedToken(null)}
            >
              我已保存
            </button>
          </div>
          <div className="settings-secret-reveal-box">
            <code className="settings-secret-code selectable">
              {revealedToken.token}
            </code>
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={() => void handleCopyRevealedToken()}
            >
              {revealedToken.copied ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  已复制
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  复制令牌
                </>
              )}
            </button>
          </div>
        </div>
      ) : null}

      {revealedShare ? (
        <div className="settings-secret-reveal" role="status">
          <div className="settings-secret-reveal-head">
            <span className="settings-secret-reveal-title">
              {`已创建分享链接「${revealedShare.title}」— 仅此一次展示完整链接`}
            </span>
            <button
              type="button"
              className="settings-action-btn"
              onClick={() => setRevealedShare(null)}
            >
              我已保存
            </button>
          </div>
          <div className="settings-secret-reveal-box">
            <code className="settings-secret-code selectable">
              {revealedShare.url}
            </code>
            <button
              type="button"
              className="settings-action-btn is-primary"
              onClick={() => void handleCopyRevealedShareUrl()}
            >
              {revealedShare.copied ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  已复制
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  复制链接
                </>
              )}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
