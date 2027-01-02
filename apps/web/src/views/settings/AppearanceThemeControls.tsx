import type { KeyboardEvent } from 'react';
import {
  ArrowUpRight,
  Blocks,
  Check,
  Palette,
  RotateCcw,
} from 'lucide-react';
import {
  ACCENT_COLOR_OPTIONS,
  DEFAULT_ACCENT_COLOR,
  THEME_PACK_OPTIONS,
  type AccentColorId,
  type ThemePackId,
} from '../../lib/appTheme';
import { SettingsRowIcon } from './SettingsVisualControls';

function handleRadioArrowKey<T extends string>(
  event: KeyboardEvent<HTMLButtonElement>,
  options: readonly { readonly value: T }[],
  index: number,
  onChange: (value: T) => void,
) {
  let nextIdx = -1;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIdx = (index + 1) % options.length;
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIdx = (index - 1 + options.length) % options.length;
  } else if (event.key === 'Home') {
    nextIdx = 0;
  } else if (event.key === 'End') {
    nextIdx = options.length - 1;
  }
  if (nextIdx >= 0) {
    event.preventDefault();
    onChange(options[nextIdx].value);
  }
}

export function ThemePackCard({
  themePack,
  onChange,
  onOpenPlugins,
}: {
  themePack: ThemePackId;
  onChange: (next: ThemePackId) => void;
  onOpenPlugins?: () => void;
}) {
  const activeOption =
    THEME_PACK_OPTIONS.find((item) => item.value === themePack) ??
    THEME_PACK_OPTIONS[0];

  return (
    <div className="settings-card" data-settings-anchor="appearance-theme-pack">
      <div className="settings-row-stack">
        <div className="settings-row-top">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Blocks size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <span className="settings-row-title">当前主题包</span>
            <span
              className="settings-mono-badge"
              data-testid="appearance-theme-pack-value"
            >
              {activeOption.label}
            </span>
            <span className="settings-pill">插件</span>
          </div>
          {onOpenPlugins ? (
            <div className="settings-row-actions">
              <button
                type="button"
                className="settings-action-btn"
                data-testid="appearance-open-plugins-btn"
                onClick={onOpenPlugins}
              >
                管理主题包插件
                <ArrowUpRight size={13} strokeWidth={1.75} />
              </button>
            </div>
          ) : null}
        </div>

        <div
          className="settings-theme-pack-grid"
          role="radiogroup"
          aria-label="当前主题包"
        >
          {THEME_PACK_OPTIONS.map((option, idx) => {
            const selected = option.value === themePack;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                data-testid={`theme-pack-option-${option.value}`}
                data-theme-pack-option={option.value}
                className={`settings-theme-pack-btn${selected ? ' is-active' : ''}`}
                onClick={() => onChange(option.value)}
                onKeyDown={(e) =>
                  handleRadioArrowKey(e, THEME_PACK_OPTIONS, idx, onChange)
                }
              >
                <span
                  className="settings-theme-pack-preview"
                  data-pack-preview={option.value}
                  aria-hidden="true"
                >
                  <span className="settings-theme-pack-chip is-bg" />
                  <span className="settings-theme-pack-chip is-surface" />
                  <span className="settings-theme-pack-chip is-accent" />
                </span>
                <span className="settings-theme-pack-copy">
                  <span className="settings-theme-pack-label">{option.label}</span>
                  <span className="settings-theme-pack-meta">{option.badge}</span>
                </span>
                <span
                  className={`settings-option-card-check${selected ? ' is-active' : ''}`}
                  aria-hidden="true"
                >
                  {selected ? <Check size={12} strokeWidth={2.5} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function AccentColorCard({
  accentColor,
  onChange,
}: {
  accentColor: AccentColorId;
  onChange: (next: AccentColorId) => void;
}) {
  const activeOption =
    ACCENT_COLOR_OPTIONS.find((item) => item.value === accentColor) ??
    ACCENT_COLOR_OPTIONS[0];
  const isDefault = accentColor === DEFAULT_ACCENT_COLOR;

  return (
    <div className="settings-card" data-settings-anchor="appearance-accent-color">
      <div className="settings-row-stack">
        <div className="settings-row-top">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Palette size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <span className="settings-row-title">主题色</span>
            <span
              className="settings-mono-badge"
              data-testid="appearance-accent-value"
            >
              {activeOption.label}
              {isDefault ? ' · 默认' : ''}
            </span>
          </div>
          <div className="settings-row-actions">
            <button
              type="button"
              className="settings-action-btn"
              data-testid="appearance-accent-reset"
              onClick={() => onChange(DEFAULT_ACCENT_COLOR)}
              disabled={isDefault}
              aria-label="恢复跟随主题默认"
            >
              <RotateCcw size={13} strokeWidth={1.75} />
              恢复默认
            </button>
          </div>
        </div>

        <div
          className="settings-accent-swatches"
          role="radiogroup"
          aria-label="主题色"
        >
          {ACCENT_COLOR_OPTIONS.map((option, idx) => {
            const selected = option.value === accentColor;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={option.ariaLabel}
                tabIndex={selected ? 0 : -1}
                data-testid={`accent-swatch-${option.value}`}
                data-accent-swatch={option.value}
                className={`settings-accent-swatch${selected ? ' is-active' : ''}`}
                onClick={() => onChange(option.value)}
                onKeyDown={(e) =>
                  handleRadioArrowKey(e, ACCENT_COLOR_OPTIONS, idx, onChange)
                }
              >
                <span
                  className="settings-accent-dot"
                  data-accent-swatch={option.value}
                  aria-hidden="true"
                >
                  {selected ? <Check size={12} strokeWidth={2.5} /> : null}
                </span>
                <span className="settings-accent-label">{option.shortLabel}</span>
              </button>
            );
          })}
        </div>

        <div
          className="settings-accent-preview"
          aria-live="polite"
          data-testid="appearance-accent-preview"
        >
          <span className="settings-accent-preview-cta">主要操作按钮</span>
          <span className="settings-accent-preview-link">强调链接</span>
          <span className="settings-accent-preview-focus">焦点边框</span>
          <span className="settings-accent-preview-note">
            仅作用于交互强调态，不影响告警、报错与成功语义色
          </span>
        </div>
      </div>
    </div>
  );
}
