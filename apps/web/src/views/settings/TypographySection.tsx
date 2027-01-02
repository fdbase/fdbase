import { Check, Minus, Plus, RotateCcw, Type } from 'lucide-react';
import { UI_FONT_SIZE_STEP } from '../../lib/uiFontSize';
import { useUiFontPreset } from '../../state/useUiFontPreset';
import { useUiFontSize } from '../../state/useUiFontSize';
import { SettingsPageHeader } from './SettingsPageHeader';
import { SettingsRowIcon } from './SettingsVisualControls';

const QUICK_FONT_SIZE_PRESETS: readonly number[] = [13, 14, 16, 18];

export function TypographySection() {
  const {
    uiFontPreset,
    setUiFontPreset,
    resetUiFontPreset,
    isDefault: isDefaultFontPreset,
    options: fontPresetOptions,
  } = useUiFontPreset();
  const {
    uiFontSize,
    setUiFontSize,
    resetUiFontSize,
    isDefault: isDefaultFontSize,
    min: minFontSize,
    max: maxFontSize,
    defaultSize: defaultFontSize,
  } = useUiFontSize();

  const activeFontPresetOption =
    fontPresetOptions.find((option) => option.value === uiFontPreset) ??
    fontPresetOptions[0];
  const isDefaultAll = isDefaultFontPreset && isDefaultFontSize;

  const handleResetAll = () => {
    resetUiFontPreset();
    resetUiFontSize();
  };

  return (
    <>
      <SettingsPageHeader
        title="字体与排版"
        actions={
          !isDefaultAll ? (
            <button
              type="button"
              className="settings-action-btn"
              onClick={handleResetAll}
              aria-label="恢复默认字体与排版"
              data-testid="typography-reset-btn"
            >
              <RotateCcw size={13} strokeWidth={1.75} aria-hidden="true" />
              恢复默认
            </button>
          ) : null
        }
      />

      {/* Top Editorial Live Preview Card — calm bilingual reading specimen, zero jargon */}
      <section
        className="settings-card settings-typo-preview-card"
        data-settings-anchor="typography-preview"
        aria-label="排版实时预览"
      >
        <div
          className="settings-typo-preview"
          aria-live="polite"
          data-testid="typography-live-preview"
          data-font-preset={activeFontPresetOption.value}
          style={{ fontFamily: activeFontPresetOption.fontStack }}
        >
          <div className="settings-typo-preview-bar">
            <span className="settings-typo-preview-eyebrow">实时预览</span>
            <span
              className="settings-typo-preview-summary tabular-nums"
              data-testid="typography-preview-summary"
            >
              {activeFontPresetOption.label} · {uiFontSize}px
            </span>
          </div>

          <h3 className="settings-typo-preview-heading">
            清晰的层级，让长文与界面同样从容
          </h3>

          <p className="settings-typo-preview-body">
            好的排版会自然退居幕后。无论是阅读团队文档、处理日常协作，还是对照中英文说明（FDBase Workspace 2.4），字形、行距与字号都保持均衡耐读。
          </p>

          <p className="settings-typo-preview-caption tabular-nums">
            工作区笔记 · 更新于今天 10:45 · 所有界面文字随设置即时调整
          </p>

          <div className="settings-typo-preview-code">
            <code>fdbase sync --space product-design</code>
          </div>
        </div>
      </section>

      {/* Section 1: 界面字号 */}
      <section
        className="settings-card"
        data-settings-anchor="typography-font-size"
        aria-labelledby="typography-font-size-heading"
      >
        <div className="settings-typo-section">
          <div className="settings-row-top">
            <div className="settings-row-title-wrap">
              <SettingsRowIcon>
                <Type size={15} strokeWidth={1.75} aria-hidden="true" />
              </SettingsRowIcon>
              <span
                id="typography-font-size-heading"
                className="settings-row-title"
              >
                界面字号
              </span>
            </div>
            <span
              className="settings-typo-size-readout tabular-nums"
              data-testid="ui-font-size-value"
            >
              {uiFontSize}px{isDefaultFontSize ? ' · 默认' : ''}
            </span>
          </div>

          <div className="settings-font-size-controls">
            <button
              type="button"
              className="settings-font-step-btn"
              onClick={() => setUiFontSize(uiFontSize - UI_FONT_SIZE_STEP)}
              disabled={uiFontSize <= minFontSize}
              aria-label="减小字号"
              title="减小字号"
            >
              <Minus size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <input
              id="settings-ui-font-size"
              type="range"
              className="settings-font-slider"
              min={minFontSize}
              max={maxFontSize}
              step={UI_FONT_SIZE_STEP}
              value={uiFontSize}
              aria-label="界面字号"
              onChange={(event) => setUiFontSize(Number(event.target.value))}
            />
            <button
              type="button"
              className="settings-font-step-btn"
              onClick={() => setUiFontSize(uiFontSize + UI_FONT_SIZE_STEP)}
              disabled={uiFontSize >= maxFontSize}
              aria-label="增大字号"
              title="增大字号"
            >
              <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>

          <div
            className="settings-font-presets"
            role="group"
            aria-label="常用字号"
          >
            {QUICK_FONT_SIZE_PRESETS.map((size) => {
              const active = uiFontSize === size;
              return (
                <button
                  key={size}
                  type="button"
                  aria-pressed={active}
                  aria-label={
                    size === defaultFontSize ? `${size}px（默认）` : `${size}px`
                  }
                  data-testid={`ui-font-size-preset-${size}`}
                  className={`settings-font-preset-btn tabular-nums${active ? ' is-active' : ''}`}
                  onClick={() => setUiFontSize(size)}
                >
                  {size}px
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Section 2: 字体方案 — Generous 2x2 Grid */}
      <section
        className="settings-card"
        data-settings-anchor="typography-font-preset"
        aria-labelledby="typography-font-preset-heading"
      >
        <div className="settings-typo-section">
          <div className="settings-row-top">
            <div className="settings-row-title-wrap">
              <SettingsRowIcon>
                <Type size={15} strokeWidth={1.75} aria-hidden="true" />
              </SettingsRowIcon>
              <span
                id="typography-font-preset-heading"
                className="settings-row-title"
              >
                字体方案
              </span>
            </div>
            <span
              className="settings-typo-size-readout"
              data-testid="ui-font-preset-value"
            >
              {activeFontPresetOption.label}
              {isDefaultFontPreset ? ' · 默认' : ''}
            </span>
          </div>

          <div
            className="settings-font-family-grid"
            role="radiogroup"
            aria-label="字体方案"
          >
            {fontPresetOptions.map((option) => {
              const selected = uiFontPreset === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`ui-font-preset-${option.value}`}
                  className={`settings-font-family-card${selected ? ' is-active' : ''}`}
                  onClick={() => setUiFontPreset(option.value)}
                >
                  <div className="settings-font-family-head">
                    <span
                      className="settings-font-family-specimen"
                      data-font-preset={option.value}
                      style={{ fontFamily: option.fontStack }}
                      aria-hidden="true"
                    >
                      {option.specimen}
                    </span>
                    <span
                      className={`settings-option-card-check${selected ? ' is-active' : ''}`}
                      aria-hidden="true"
                    >
                      {selected ? <Check size={12} strokeWidth={2.5} /> : null}
                    </span>
                  </div>
                  <div className="settings-font-family-copy">
                    <span className="settings-font-family-label">
                      {option.label}
                    </span>
                    <span className="settings-font-family-sub">
                      {option.subtitle}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </section>
    </>
  );
}
