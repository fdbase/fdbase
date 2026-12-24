import { Plus, UserMinus, Users } from "lucide-react";

import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTextarea } from "@/components/ui/textarea";
import { type OrgUserSummary, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ProjectMember } from "@/types";

import { getMemberRoleKey } from "./project-utils";

export interface ProjectOverviewTabProps {
  briefMode: "preview" | "edit";
  briefDraft: string;
  briefDirty: boolean;
  savingBrief: boolean;
  members: ProjectMember[];
  orgUsers: OrgUserSummary[];
  orgUsersUnavailable: boolean;
  newMemberUserId: string;
  newMemberRole: string;
  addingMember: boolean;
  updatingMemberId: string | null;
  removingMemberId: string | null;
  memberRoleOptions: ReadonlyArray<ToneSelectOption>;
  onNavigateUri?: FdbNavigateHandler;
  onChangeBriefDraft: (draft: string) => void;
  onChangeBriefMode: (mode: "preview" | "edit") => void;
  onSaveBrief: () => void;
  onChangeNewMemberUserId: (userId: string) => void;
  onChangeNewMemberRole: (role: string) => void;
  onAddMember: () => void;
  onChangeMemberRole: (member: ProjectMember, role: string) => void;
  onRemoveMember: (member: ProjectMember) => void;
}

export function ProjectOverviewTab({
  briefMode,
  briefDraft,
  briefDirty,
  savingBrief,
  members,
  orgUsers,
  orgUsersUnavailable,
  newMemberUserId,
  newMemberRole,
  addingMember,
  updatingMemberId,
  removingMemberId,
  memberRoleOptions,
  onNavigateUri,
  onChangeBriefDraft,
  onChangeBriefMode,
  onSaveBrief,
  onChangeNewMemberUserId,
  onChangeNewMemberRole,
  onAddMember,
  onChangeMemberRole,
  onRemoveMember,
}: ProjectOverviewTabProps) {
  const { t } = useI18n();
  const td = useDataT();

  return (
    <div className="space-y-6">
      {briefMode === "edit" ? (
        <ToneTextarea
          value={briefDraft}
          onChange={(e) => onChangeBriefDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              if (briefDirty && !savingBrief) onSaveBrief();
            }
          }}
          rows={10}
          aria-label={t("projects.briefTitle")}
          placeholder={t("projects.briefPlaceholder")}
          className="tn-prose-cjk"
        />
      ) : briefDraft.trim() ? (
        <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
          <SafeMarkdown content={briefDraft} onNavigateUri={onNavigateUri} />
        </div>
      ) : (
        <ToneEmptyState
          compact
          illustration="empty"
          title={t("projects.briefPlaceholder")}
          action={
            <ToneButton variant="secondary" size="sm" onClick={() => onChangeBriefMode("edit")}>
              {td("projects.ext.editBrief")}
            </ToneButton>
          }
        />
      )}

      <ToneSeparator />

      {/* Compact Project Members */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            <Users
              className="h-4 w-4 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {td("projects.ext.membersTitle")}
          </span>
          <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {members.length}
          </span>
        </div>

        {orgUsers.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1 basis-[160px]">
              <ToneSelect
                size="sm"
                value={newMemberUserId}
                onValueChange={onChangeNewMemberUserId}
                placeholder={td("projects.ext.selectUserPlaceholder")}
                aria-label={td("projects.ext.selectUserPlaceholder")}
                options={orgUsers
                  .filter((u) => !members.some((m) => m.user_id === u.id))
                  .map((u) => ({
                    value: u.id,
                    label: u.display_name || u.username,
                    description: u.username,
                  }))}
              />
            </div>
            <div className="w-28">
              <ToneSelect
                size="sm"
                value={newMemberRole}
                onValueChange={onChangeNewMemberRole}
                aria-label={td("projects.ext.membersTitle")}
                options={memberRoleOptions}
              />
            </div>
            <ToneButton
              variant="secondary"
              size="sm"
              loading={addingMember}
              disabled={!newMemberUserId}
              onClick={onAddMember}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {td("projects.ext.addMember")}
            </ToneButton>
          </div>
        ) : (
          orgUsersUnavailable && (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {td("projects.ext.membersDirectoryUnavailable")}
            </p>
          )
        )}

        {members.length === 0 ? (
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {td("projects.ext.membersEmpty")}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
            {members.map((member) => {
              const user = orgUsers.find((u) => u.id === member.user_id);
              const displayName =
                member.display_name ||
                user?.display_name ||
                member.username ||
                user?.username ||
                member.user_id;
              const username = member.username || user?.username;
              const roleKey = getMemberRoleKey(member.role);
              return (
                <div key={member.user_id} className="flex items-center justify-between gap-2 py-2">
                  <div className="min-w-0 truncate">
                    <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                      {displayName}
                    </span>
                    {username && (
                      <span className="ml-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        @{username}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <div className="w-24">
                      <ToneSelect
                        size="sm"
                        value={member.role}
                        disabled={updatingMemberId === member.user_id}
                        onValueChange={(nextRole) => onChangeMemberRole(member, nextRole)}
                        aria-label={roleKey ? td(roleKey) : member.role}
                        options={memberRoleOptions}
                      />
                    </div>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      loading={removingMemberId === member.user_id}
                      aria-label={t("projects.removeMemberAria")}
                      onClick={() => onRemoveMember(member)}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    >
                      <UserMinus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
