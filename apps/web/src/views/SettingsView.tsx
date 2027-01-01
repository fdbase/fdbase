import {
  Cpu,
  FolderKanban,
  Puzzle,
  RefreshCw,
  ScrollText,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import type { ApprovalId, ConversationId } from '../api/types';
import {
  useSettings,
  useSettingsGeneral,
  type LiveSettingsSection,
} from '../hooks/useSettings';
import { useSettingsBackupUpdater } from '../hooks/useSettingsBackupUpdater';
import { WhatsNewSheet } from '../shell/WhatsNewSheet';
import { ApprovalsView } from './ApprovalsView';
import { AuditLogsSection } from './settings/AuditLogsSection';
import { CorePluginsSection } from './settings/CorePluginsSection';
import { GeneralBackupPanel } from './settings/GeneralBackupPanel';
import { GeneralSystemPanel } from './settings/GeneralSystemPanel';
import { GeneralUpdaterPanel } from './settings/GeneralUpdaterPanel';
import { MembersSection } from './settings/MembersSection';
import { ProvidersSection } from './settings/ProvidersSection';
import { SecurityTokensSection } from './settings/SecuritySection';
import { SpacesSection } from './settings/SpacesSection';
import './settings/provider-align.css';
import './settings-view.css';

/* ==========================================================================
   SettingsView — Declarative Settings Sections backed by useSettings Hooks
   ========================================================================== */

export type { LiveSettingsSection };

export interface LiveSettingsViewProps {
  section?: LiveSettingsSection;
  initialSection?: LiveSettingsSection;
  onSectionChange?: (section: LiveSettingsSection) => void;
  onOpenWhatsNew?: () => void;
  selectedApprovalId?: ApprovalId | null;
  onSelectApproval?: (id: ApprovalId | null) => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
}

/* ==========================================================================
   Section 5: General & Updates
   ========================================================================== */

function GeneralUpdatesSection({
  isAdmin,
  onOpenWhatsNew,
}: {
  isAdmin: boolean;
  onOpenWhatsNew: () => void;
}) {
  const general = useSettingsGeneral(isAdmin);
  const { phase, feedback, handleCheckUpdates } = general;

  const ops = useSettingsBackupUpdater(isAdmin, () => {
    void handleCheckUpdates();
  });

  const isChecking = phase === 'checking';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">常规与更新</h2>
        </div>
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void handleCheckUpdates()}
            disabled={isChecking}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            {isChecking ? '检查中…' : '检查更新'}
          </button>
          <button
            type="button"
            className="settings-action-btn"
            onClick={onOpenWhatsNew}
          >
            查看版本详情
          </button>
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号仅可调整本地主题偏好；站点名称与更新源由组织管理员维护。
        </div>
      ) : null}

      {feedback.kind === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {feedback.message}
        </div>
      ) : null}

      {feedback.kind === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {feedback.message}
        </div>
      ) : null}

      <GeneralSystemPanel isAdmin={isAdmin} general={general} />

      <GeneralUpdaterPanel isAdmin={isAdmin} ops={ops} />

      <GeneralBackupPanel isAdmin={isAdmin} ops={ops} />
    </>
  );
}

/* ==========================================================================
   Main LiveSettingsView Component
   ========================================================================== */

const NAV_ITEMS: Array<{
  id: LiveSettingsSection;
  label: string;
  icon: typeof FolderKanban;
}> = [
  { id: 'spaces', label: '空间管理', icon: FolderKanban },
  { id: 'plugins', label: '核心插件', icon: Puzzle },
  { id: 'members', label: '成员管理', icon: Users },
  { id: 'security', label: '安全与令牌', icon: Shield },
  { id: 'providers', label: '模型网关', icon: Cpu },
  { id: 'approvals', label: '审批记录', icon: ShieldCheck },
  { id: 'audit', label: '审计日志', icon: ScrollText },
  { id: 'general', label: '常规与更新', icon: SlidersHorizontal },
];

export const SettingsView = LiveSettingsView;

export function LiveSettingsView({
  section,
  initialSection = 'spaces',
  onSectionChange,
  onOpenWhatsNew,
  selectedApprovalId,
  onSelectApproval,
  onJumpToConversation,
}: LiveSettingsViewProps = {}) {
  const {
    activeSection,
    isAdmin,
    currentUserId,
    updateCheck,
    refreshUpdates,
    localSheetOpen,
    handleSelectSection,
    handleOpenWhatsNew,
    handleWhatsNewOpenChange,
  } = useSettings({
    section,
    initialSection,
    onSectionChange,
    onOpenWhatsNew,
  });

  return (
    <div className="live-settings-shell">
      <nav className="live-settings-nav" aria-label="设置分组">
        <span className="live-settings-nav-label">系统设置</span>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`live-settings-nav-btn${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => handleSelectSection(item.id)}
            >
              <Icon size={15} strokeWidth={1.75} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="live-settings-content">
        <div className="live-settings-inner">
          {activeSection === 'spaces' ? (
            <SpacesSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'plugins' ? (
            <CorePluginsSection
              isAdmin={isAdmin}
              currentUserId={currentUserId}
            />
          ) : null}
          {activeSection === 'members' ? (
            <MembersSection isAdmin={isAdmin} currentUserId={currentUserId} />
          ) : null}
          {activeSection === 'security' ? (
            <SecurityTokensSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'providers' ? (
            <ProvidersSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'approvals' ? (
            <ApprovalsView
              selectedApprovalId={selectedApprovalId}
              onSelectApproval={onSelectApproval}
              onJumpToConversation={onJumpToConversation}
            />
          ) : null}
          {activeSection === 'audit' ? <AuditLogsSection /> : null}
          {activeSection === 'general' ? (
            <GeneralUpdatesSection
              isAdmin={isAdmin}
              onOpenWhatsNew={handleOpenWhatsNew}
            />
          ) : null}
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
