import { useSettingsGeneral } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { Select } from '../../primitives';
import type { ThemePreference } from '../../state/app-store';
import { SettingsPageHeader } from './SettingsPageHeader';

const THEME_OPTIONS: ReadonlyArray<{ readonly value: ThemePreference; readonly label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

export function AppearanceSection({ isAdmin }: { isAdmin: boolean }) {
  const { theme, setTheme, settings, form, phase, feedback, updateFormField, handleSaveSettings } =
    useSettingsGeneral(isAdmin);
  const isLoading = phase === 'loading';
  const isSaving = phase === 'saving';

  return (
    <>
      <SettingsPageHeader title="外观" description="调整当前设备的配色主题与组织默认外观方案。" />

      {!isAdmin ? (
        <div className="settings-notice">当前账号仅可调整本机设备主题；组织默认主题由组织管理员维护。</div>
      ) : null}
      {feedback.kind === 'error' ? <div className="settings-notice is-error" role="alert">{feedback.message}</div> : null}
      {feedback.kind === 'notice' ? <div className="settings-notice is-success" role="status">{feedback.message}</div> : null}

      <h3 className="settings-section-title">本机偏好</h3>
      <div className="settings-card" data-settings-anchor="appearance-device-theme">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">当前设备主题</span>
            <span className="settings-row-sub">仅保存在当前浏览器与设备，切换后即时生效。</span>
          </div>
          <div className="settings-segmented" role="group" aria-label="当前设备主题">
            {THEME_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`settings-seg-btn${theme === opt.value ? ' is-active' : ''}`}
                aria-pressed={theme === opt.value}
                onClick={() => setTheme(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <h3 className="settings-section-title">组织默认设置</h3>
      <form
        className="settings-card"
        data-settings-anchor="appearance-org-theme"
        onSubmit={(e) => void handleSaveSettings(e)}
        onKeyDown={guardFormImeEnter}
      >
        <div className="settings-row">
          <div className="settings-row-info">
            <label className="settings-row-title" htmlFor="settings-default-theme">组织默认主题</label>
            <span className="settings-row-sub">成员未手动指定设备主题时，默认采用此配色方案。</span>
          </div>
          <div className="settings-control-col">
            <Select
              id="settings-default-theme"
              ariaLabel="组织默认主题"
              value={form.defaultTheme}
              onChange={(val) => updateFormField('defaultTheme', val)}
              disabled={!isAdmin || isLoading}
              options={[
                { value: 'system', label: '跟随系统' },
                { value: 'light', label: '浅色' },
                { value: 'dark', label: '深色' },
              ]}
            />
          </div>
        </div>
        {isAdmin ? (
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-sub">保存后将作为组织默认外观偏好同步给新会话。</span>
            </div>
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
