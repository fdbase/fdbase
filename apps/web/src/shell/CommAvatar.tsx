import { Globe, Hash, Mail, MessageCircle } from 'lucide-react';
import type { CommProtocol } from '../api/types';
import { DotMatrixAvatar } from './DotMatrixAvatar';

export type CommAvatarKind = 'human' | 'agent' | 'group' | 'topic';

export interface CommAvatarProps {
  readonly kind: CommAvatarKind;
  readonly seed: string;
  readonly label?: string;
  readonly avatarUrl?: string | null;
  readonly size?: 'sm' | 'md' | 'lg';
  readonly thinking?: boolean;
  readonly className?: string;
}

const GROUP_CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h = Math.imul(h ^ input.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

export function CommAvatar({ kind, seed, label, avatarUrl, size = 'md', thinking = false, className }: CommAvatarProps) {
  const cls = ['comm-avatar', `is-${kind}`, `is-${size}`, thinking && kind === 'agent' ? 'is-thinking' : '', className ?? ''].filter(Boolean).join(' ');

  if (kind === 'topic') {
    return (
      <span className={cls} data-avatar-kind="topic" aria-hidden="true">
        <Hash size={size === 'sm' ? 11 : size === 'lg' ? 18 : 15} strokeWidth={1.9} />
      </span>
    );
  }
  if (kind === 'group') {
    const hash = hashSeed(seed.trim() || 'fdbase');
    return (
      <span className={cls} data-avatar-kind="group" aria-hidden="true">
        <span className="comm-avatar-grid">
          {GROUP_CELLS.map((idx) => (
            <span key={idx} className={`comm-avatar-grid-cell${((hash >>> idx) & 1) === 1 ? ' is-strong' : ''}`} />
          ))}
        </span>
      </span>
    );
  }
  if (kind === 'agent') {
    return (
      <span className={cls} data-avatar-kind="agent" data-thinking={thinking ? 'true' : undefined} aria-hidden="true">
        <DotMatrixAvatar seed={seed} size={size === 'sm' ? 'sm' : 'md'} className="comm-avatar-agent-dots" />
      </span>
    );
  }
  const initial = Array.from((label || seed).trim())[0]?.toUpperCase() ?? '?';
  return (
    <span className={cls} data-avatar-kind="human" aria-hidden="true">
      {avatarUrl ? <img className="comm-avatar-img" src={avatarUrl} alt="" /> : <span className="comm-avatar-initial">{initial}</span>}
    </span>
  );
}

/** Quiet monochrome 10-12px channel glyph for external channels only; native stays blank. */
export function CommChannelGlyph({
  protocol, adapterId, label, size = 11,
}: { readonly protocol?: CommProtocol | string | null; readonly adapterId?: string | null; readonly label?: string | null; readonly size?: number }) {
  if (!protocol || protocol === 'native') return null;
  const adapter = (adapterId ?? '').trim().toLowerCase();
  const tip = label?.trim() || (protocol === 'email' ? '外部邮件通道' : adapter && adapter !== 'native' ? `外部渠道 · ${adapter}` : '外部同步渠道');
  const icon =
    protocol === 'email' || adapter.includes('mail') ? <Mail size={size} strokeWidth={1.75} aria-hidden="true" />
      : adapter.includes('wechat') || adapter.includes('feishu') || adapter.includes('im') ? <MessageCircle size={size} strokeWidth={1.75} aria-hidden="true" />
        : <Globe size={size} strokeWidth={1.75} aria-hidden="true" />;
  return <span className="comm-channel-glyph" data-comm-channel={protocol} title={tip} aria-label={tip}>{icon}</span>;
}
