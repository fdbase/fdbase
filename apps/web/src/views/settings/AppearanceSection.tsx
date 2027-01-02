import { ChevronRight, Monitor, Moon, Palette, Sun, Type } from 'lucide-react';
import { useSettingsGeneral } from '../../hooks/useSettings';
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_THEME_PACK,
} from '../../lib/appTheme';
import { guardFormImeEnter } from '../../lib/ime';
import type { ThemePreference } from '../../state/app-store';
import { useUiFontPreset } from '../../state/useUiFontPreset';
import { useUiFontSize } from '../../state/useUiFontSize';
import { AccentColorCard, ThemePackCard } from './AppearanceThemeControls';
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

const NOOP = () => {};

export interface AppearanceSectionProps {
  isAdmin: boolean;
  onOpenTypography?: () => void;
  onOpenPlugins?: () => void;
}

export function AppearanceSection({
  isAdmin,
  onOpenTypography,
  onOpenPlugins,
}: AppearanceSectionProps) {
  const {
    theme,
    setTheme,
    themePack = DEFAULT_THEME_PACK,
    setThemePack = NOOP,
    accentColor = DEFAULT_ACCENT_COLOR,
    setAccentColor = NOOP,
    settings,
    form,
    phase,
    feedback,
    updateFormField,
    handleSaveSettings,
  } = useSettingsGeneral(isAdmin);
  const { uiFontPreset, options: fontPresetOptions } = useUiFontPreset();
  const { uiFontSize } = useUiFontSize();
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

      <ThemePackCard
        themePack={themePack}
        onChange={setThemePack}
        onOpenPlugins={onOpenPlugins}
      />

      <AccentColorCard
        accentColor={accentColor}
        onChange={setAccentColor}
      />

      <div className="settings-card" data-settings-anchor="appearance-typography-link">
        <button
          type="button"
          className="settings-drilldown-row"
          onClick={onOpenTypography}
          data-testid="appearance-typography-drilldown"
          aria-label={`字体与排版，当前 ${activeFontPresetOption.label} ${uiFontSize}px`}
        >
          <span className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Type size={15} strokeWidth={1.75} aria-hidden="true" />
            </SettingsRowIcon>
            <span className="settings-row-title">字体与排版</span>
          </span>
          <span className="settings-drilldown-trailing">
            <span
              className="settings-drilldown-value tabular-nums"
              data-testid="appearance-typography-summary"
            >
              {activeFontPresetOption.label} · {uiFontSize}px
            </span>
            <ChevronRight
              size={16}
              strokeWidth={1.75}
              className="settings-drilldown-arrow"
              aria-hidden="true"
            />
          </span>
        </button>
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
