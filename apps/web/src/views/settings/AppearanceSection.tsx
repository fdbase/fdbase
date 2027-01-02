import { Check, Minus, Monitor, Moon, Palette, Plus, RotateCcw, Sun, Type } from 'lucide-react';
import { useSettingsGeneral } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { UI_FONT_SIZE_PRESETS, UI_FONT_SIZE_STEP } from '../../lib/uiFontSize';
import type { ThemePreference } from '../../state/app-store';
import { useUiFontPreset } from '../../state/useUiFontPreset';
import { useUiFontSize } from '../../state/useUiFontSize';
import { SettingsPageHeader } from './SettingsPageHeader';
import {
  SettingsOptionCards,
  SettingsRowIcon,
  type SettingsOptionCardItem,
} from './SettingsVisualControls';

const THEME_CARD_OPTIONS: ReadonlyArray<SettingsOptionCardItem<ThemePreference>> = [
  {
    value: 'system',
    title: '跟随系统',
    icon: <Monitor size={14} strokeWidth={1.75} />,
    thumbnailSrc: '/settings/theme-system.png',
    thumbnailAlt: '跟随系统主题预览',
  },
  {
    value: 'light',
    title: '浅色',
    icon: <Sun size={14} strokeWidth={1.75} />,
    thumbnailSrc: '/settings/theme-light.png',
    thumbnailAlt: '浅色主题预览',
  },
  {
    value: 'dark',
    title: '深色',
    icon: <Moon size={14} strokeWidth={1.75} />,
    thumbnailSrc: '/settings/theme-dark.png',
    thumbnailAlt: '深色主题预览',
  },
];

export function AppearanceSection({ isAdmin }: { isAdmin: boolean }) {
  const { theme, setTheme, settings, form, phase, feedback, updateFormField, handleSaveSettings } =
    useSettingsGeneral(isAdmin);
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
  const isLoading = phase === 'loading';
  const isSaving = phase === 'saving';
  const orgTheme = (form.defaultTheme || 'system') as ThemePreference;

  return (
    <>
      <SettingsPageHeader title="外观" />

      {!isAdmin ? (
        <div className="settings-notice">当前账号仅可调整本机设备主题；组织默认主题由组织管理员维护。</div>
      ) : null}
      {feedback.kind === 'error' ? <div className="settings-notice is-error" role="alert">{feedback.message}</div> : null}
      {feedback.kind === 'notice' ? <div className="settings-notice is-success" role="status">{feedback.message}</div> : null}

      <div className="settings-card" data-settings-anchor="appearance-device-theme">
        <div className="settings-row-stack">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Monitor size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <span className="settings-row-title">当前设备主题</span>
          </div>
          <SettingsOptionCards
            ariaLabel="当前设备主题"
            value={theme}
            options={THEME_CARD_OPTIONS}
            onChange={setTheme}
            columns={3}
          />
        </div>
      </div>

      <div className="settings-card" data-settings-anchor="appearance-font-preset">
        <div className="settings-row-stack">
          <div className="settings-row-top">
            <div className="settings-row-title-wrap">
              <SettingsRowIcon>
                <Type size={15} strokeWidth={1.75} />
              </SettingsRowIcon>
              <span className="settings-row-title">字体方案</span>
              <span className="settings-mono-badge" data-testid="ui-font-preset-value">
                {activeFontPresetOption.label}
                {isDefaultFontPreset ? ' · 默认' : ''}
              </span>
            </div>
            <div className="settings-row-actions">
              <button
                type="button"
                className="settings-action-btn"
                onClick={resetUiFontPreset}
                disabled={isDefaultFontPreset}
                aria-label="恢复默认字体方案"
              >
                <RotateCcw size={13} strokeWidth={1.75} />
                恢复默认
              </button>
            </div>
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
                  <span
                    className="settings-font-family-specimen"
                    style={{ fontFamily: option.fontStack }}
                    aria-hidden="true"
                  >
                    {option.specimen}
                  </span>
                  <span className="settings-font-family-copy">
                    <span className="settings-font-family-label">
                      {option.label}
                    </span>
                    <span className="settings-font-family-sub">
                      {option.subtitle}
                    </span>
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

      <div className="settings-card" data-settings-anchor="appearance-font-size">
        <div className="settings-row-stack">
          <div className="settings-row-top">
            <div className="settings-row-title-wrap">
              <SettingsRowIcon>
                <Type size={15} strokeWidth={1.75} />
              </SettingsRowIcon>
              <span className="settings-row-title">全局界面字号</span>
              <span className="settings-mono-badge tabular-nums" data-testid="ui-font-size-value">
                {uiFontSize}px{isDefaultFontSize ? ' · 默认' : ''}
              </span>
            </div>
            <div className="settings-row-actions">
              <button
                type="button"
                className="settings-action-btn"
                onClick={resetUiFontSize}
                disabled={isDefaultFontSize}
                aria-label="恢复默认字号"
              >
                <RotateCcw size={13} strokeWidth={1.75} />
                恢复默认
              </button>
            </div>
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
              <Minus size={14} strokeWidth={1.75} />
            </button>
            <input
              id="settings-ui-font-size"
              type="range"
              className="settings-font-slider"
              min={minFontSize}
              max={maxFontSize}
              step={UI_FONT_SIZE_STEP}
              value={uiFontSize}
              aria-label="全局界面字号"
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
              <Plus size={14} strokeWidth={1.75} />
            </button>
          </div>

          <div className="settings-font-presets" role="group" aria-label="快捷字号档位">
            {UI_FONT_SIZE_PRESETS.map((preset) => {
              const active = uiFontSize === preset.value;
              return (
                <button
                  key={preset.value}
                  type="button"
                  aria-pressed={active}
                  className={`settings-font-preset-btn${active ? ' is-active' : ''}`}
                  onClick={() => setUiFontSize(preset.value)}
                >
                  <span>{preset.label}</span>
                  <span className="settings-font-preset-px tabular-nums">
                    {preset.value}px
                  </span>
                </button>
              );
            })}
          </div>

          <div className="settings-font-preview" aria-live="polite" data-testid="ui-font-size-preview">
            <div className="settings-font-preview-heading">
              实时预览 · 工作区标题与设置分区
            </div>
            <div className="settings-font-preview-body">
              正文、按钮与列表项将按当前基准字号（{uiFontSize}px，范围 {minFontSize}–{maxFontSize}px，默认 {defaultFontSize}px）线性缩放，同时保持图标与间距稳定。
            </div>
            <div className="settings-font-preview-callout">
              辅助说明：次级描述与表单提示随全局字号同步调节，并自动在多标签页之间保持一致。
            </div>
            <div className="settings-font-preview-meta tabular-nums">
              元数据与时间戳 · 10:45 · --ui-font-size: {uiFontSize}px
            </div>
          </div>
        </div>
      </div>

      <form
        className="settings-card"
        data-settings-anchor="appearance-org-theme"
        onSubmit={(e) => void handleSaveSettings(e)}
        onKeyDown={guardFormImeEnter}
      >
        <div className="settings-row-stack">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Palette size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <span className="settings-row-title">组织默认主题</span>
          </div>
          <SettingsOptionCards
            id="settings-default-theme"
            ariaLabel="组织默认主题"
            value={orgTheme}
            options={THEME_CARD_OPTIONS}
            onChange={(val) => updateFormField('defaultTheme', val)}
            disabled={!isAdmin || isLoading}
            columns={3}
          />
        </div>
        {isAdmin ? (
          <div className="settings-row">
            <div className="settings-row-info" />
            <div className="settings-row-actions">
              <button type="submit" className="settings-action-btn is-primary" disabled={isSaving || isLoading || !settings}>
                {isSaving ? '保存中…' : '保存默认主题'}
              </button>
            </div>
          </div>
        ) : null}
      </form>
    </>
  );
}
