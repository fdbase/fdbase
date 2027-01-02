import { useEffect } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ApprovalId, ConversationId } from '../api/types';
import { useSettings, useSettingsGeneral, type LiveSettingsSection } from '../hooks/useSettings';
import { useSettingsBackupUpdater } from '../hooks/useSettingsBackupUpdater';
import { isImeComposingKeyEvent } from '../lib/ime';
import { WhatsNewSheet } from '../shell/WhatsNewSheet';
import { ApprovalsView } from './ApprovalsView';
import { AppearanceSection } from './settings/AppearanceSection';
import { AuditLogsSection } from './settings/AuditLogsSection';
import { BackupSection } from './settings/BackupSection';
import { CorePluginsSection } from './settings/CorePluginsSection';
import { GeneralSystemPanel } from './settings/GeneralSystemPanel';
import { GeneralUpdaterPanel } from './settings/GeneralUpdaterPanel';
import { resolveUpdateCheckStatus } from './settings/updaterHelpers';
import { MembersSection } from './settings/MembersSection';
import { ProvidersSection } from './settings/ProvidersSection';
import { RemoteConnectSection } from './settings/RemoteConnectSection';
import { SecurityTokensSection } from './settings/SecuritySection';
import { SettingsPageHeader } from './settings/SettingsPageHeader';
import { SettingsSidebar } from './settings/SettingsSidebar';
import { WIDE_SETTINGS_SECTIONS } from './settings/settingsSearch';
import { SpacesSection } from './settings/SpacesSection';
import { TypographySection } from './settings/TypographySection';
import './settings/provider-align.css';
import './settings-view.css';

export type { LiveSettingsSection };

export interface LiveSettingsViewProps {
  section?: LiveSettingsSection | (string & {});
  initialSection?: LiveSettingsSection | (string & {});
  onSectionChange?: (section: LiveSettingsSection) => void;
  onBackToWorkspace?: () => void;
  onOpenExtensions?: () => void;
  onOpenWhatsNew?: () => void;
  selectedApprovalId?: ApprovalId | null;
  onSelectApproval?: (id: ApprovalId | null) => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
}

function isInteractiveTextTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    ),
  );
}

function hasOpenOverlayInDocument(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  return Boolean(document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-open]'));
}

function GeneralUpdatesSection({ isAdmin, onOpenWhatsNew }: { isAdmin: boolean; onOpenWhatsNew: () => void }) {
  const general = useSettingsGeneral(isAdmin);
  const { phase, feedback, effectiveCheck, currentVersion, handleCheckUpdates } = general;
  const ops = useSettingsBackupUpdater(isAdmin, () => { void handleCheckUpdates(); });
  const isChecking = phase === 'checking';
  const hasOneClickUpgrade =
    resolveUpdateCheckStatus(effectiveCheck) === 'available' &&
    effectiveCheck?.deployment_mode !== 'docker' &&
    isAdmin;

  return (
    <>
      <SettingsPageHeader
        title="常规"
        actions={
          <>
            <button type="button" className="settings-action-btn" onClick={onOpenWhatsNew}>
              查看版本详情
            </button>
            <button
              type="button"
              className={`settings-action-btn${hasOneClickUpgrade ? '' : ' is-primary'}`}
              onClick={() => void handleCheckUpdates()}
              disabled={isChecking}
            >
              <RefreshCw size={13} strokeWidth={1.75} />
              {isChecking ? '检查中…' : '检查更新'}
            </button>
          </>
        }
      />
      {!isAdmin ? (
        <div className="settings-notice">当前账号为只读权限，站点名称与更新源由组织管理员维护。</div>
      ) : null}
      {feedback.kind === 'error' ? <div className="settings-notice is-error" role="alert">{feedback.message}</div> : null}
      {feedback.kind === 'notice' ? <div className="settings-notice is-success" role="status">{feedback.message}</div> : null}
      <GeneralSystemPanel isAdmin={isAdmin} general={general} />
      <GeneralUpdaterPanel
        isAdmin={isAdmin}
        ops={ops}
        updateCheck={effectiveCheck}
        currentVersion={currentVersion}
      />
    </>
  );
}

export const SettingsView = LiveSettingsView;

export function LiveSettingsView({
  section,
  initialSection = 'general',
  onSectionChange,
  onBackToWorkspace,
  onOpenExtensions,
  onOpenWhatsNew,
  selectedApprovalId,
  onSelectApproval,
  onJumpToConversation,
}: LiveSettingsViewProps = {}) {
  const {
    activeSection, isAdmin, currentUserId, updateCheck, refreshUpdates,
    localSheetOpen, handleSelectSection, handleOpenWhatsNew, handleWhatsNewOpenChange,
  } = useSettings({ section, initialSection, onSectionChange, onOpenWhatsNew });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingKeyEvent(event) || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        if (isInteractiveTextTarget(event.target) || hasOpenOverlayInDocument()) return;
        if (onBackToWorkspace) {
          event.preventDefault();
          onBackToWorkspace();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onBackToWorkspace]);

  const isWideSection = WIDE_SETTINGS_SECTIONS.has(activeSection);

  return (
    <div className="live-settings-shell">
      <SettingsSidebar
        activeSection={activeSection}
        onSelectSection={handleSelectSection}
        onBackToWorkspace={onBackToWorkspace}
      />

      <div className="live-settings-content">
        <div
          className={`live-settings-inner${isWideSection ? ' is-wide' : ''}`}
          data-settings-section={activeSection}
        >
          {activeSection === 'spaces' ? <SpacesSection isAdmin={isAdmin} /> : null}
          {activeSection === 'plugins' ? (
            <CorePluginsSection isAdmin={isAdmin} currentUserId={currentUserId} />
          ) : null}
          {activeSection === 'members' ? (
            <MembersSection isAdmin={isAdmin} currentUserId={currentUserId} />
          ) : null}
          {activeSection === 'security' ? <SecurityTokensSection isAdmin={isAdmin} /> : null}
          {activeSection === 'connect' ? <RemoteConnectSection isAdmin={isAdmin} /> : null}
          {activeSection === 'providers' ? <ProvidersSection isAdmin={isAdmin} /> : null}
          {activeSection === 'approvals' ? (
            <>
              <SettingsPageHeader title="审批记录" />
              <div className="settings-approvals-frame" data-settings-anchor="approvals-center">
                <ApprovalsView
                  selectedApprovalId={selectedApprovalId}
                  onSelectApproval={onSelectApproval}
                  onJumpToConversation={onJumpToConversation}
                />
              </div>
            </>
          ) : null}
          {activeSection === 'audit' ? <AuditLogsSection /> : null}
          {activeSection === 'general' ? (
            <GeneralUpdatesSection isAdmin={isAdmin} onOpenWhatsNew={handleOpenWhatsNew} />
          ) : null}
          {activeSection === 'appearance' ? (
            <AppearanceSection
              isAdmin={isAdmin}
              onOpenTypography={() => handleSelectSection('typography')}
              onOpenPlugins={
                onOpenExtensions ?? (() => handleSelectSection('plugins'))
              }
            />
          ) : null}
          {activeSection === 'typography' ? <TypographySection /> : null}
          {activeSection === 'backup' ? <BackupSection isAdmin={isAdmin} /> : null}
        </div>
      </div>

      {!onOpenWhatsNew ? (
        <WhatsNewSheet
          open={localSheetOpen}
          onOpenChange={handleWhatsNewOpenChange}
          updateCheck={updateCheck}
          onRefreshCheck={refreshUpdates}
        />
      ) : null}
    </div>
  );
}
