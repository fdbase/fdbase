import { Brain } from 'lucide-react';
import type { ReasoningEffort } from '../../api/types';
import { cycleThoughtEffort, getEffortLabel } from './modelCatalog';
import './zcode-chat.css';

export interface ThoughtLevelControlProps {
  readonly value: ReasoningEffort;
  readonly supportedLevels: readonly ReasoningEffort[];
  readonly disabled?: boolean;
  readonly onChange: (next: ReasoningEffort) => void;
}

function activeBarsForEffort(
  effort: ReasoningEffort,
  supportedLevels: readonly ReasoningEffort[],
): number {
  if (effort === 'off') return 0;
  const activeLevels = supportedLevels.filter((lvl) => lvl !== 'off');
  const idx = activeLevels.indexOf(effort);
  if (idx < 0) return effort === 'high' ? 3 : effort === 'medium' ? 2 : 1;
  if (activeLevels.length === 1) return 3;
  if (activeLevels.length === 2) return idx === 0 ? 1 : 3;
  return Math.min(3, idx + 1);
}

/**
 * ZCode-style compact reasoning effort cycle control (`关闭 / 低 / 中 / 高`).
 * Hidden cleanly when the selected model does not support thinking.
 */
export function ThoughtLevelControl({
  value,
  supportedLevels,
  disabled = false,
  onChange,
}: ThoughtLevelControlProps) {
  if (supportedLevels.length === 0) {
    return null;
  }

  const label = getEffortLabel(value);
  const litBars = activeBarsForEffort(value, supportedLevels);
  const isActive = value !== 'off';

  const handleCycle = () => {
    if (disabled || supportedLevels.length < 2) return;
    onChange(cycleThoughtEffort(value, supportedLevels));
  };

  return (
    <button
      type="button"
      className={`zcode-effort-btn tone-focus${isActive ? ' is-active' : ''}`}
      disabled={disabled || supportedLevels.length < 2}
      aria-label={`思考深度：${label}，点击切换档位`}
      title={`思考深度：${label}（点击切换）`}
      onClick={handleCycle}
    >
      <Brain size={12} strokeWidth={1.85} aria-hidden="true" />
      <span>{label}</span>
      <span className="zcode-effort-bars" aria-hidden="true">
        <span className={`zcode-effort-bar is-b1${litBars >= 1 ? ' is-lit' : ''}`} />
        <span className={`zcode-effort-bar is-b2${litBars >= 2 ? ' is-lit' : ''}`} />
        <span className={`zcode-effort-bar is-b3${litBars >= 3 ? ' is-lit' : ''}`} />
      </span>
    </button>
  );
}
