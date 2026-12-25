import { Users } from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useI18n } from "@/lib/i18n";
import type { TableField } from "@/types";
import { resolveCollaboratorColor } from "./table-realtime-utils";
import type { TableRealtimeSyncState } from "./useTableRealtimeSync";

export function TablesRealtimeBanner({
  fields,
  realtimeSync,
}: {
  fields: ReadonlyArray<TableField>;
  realtimeSync?: TableRealtimeSyncState;
}) {
  const { toneLocale, t } = useI18n();
  if (!realtimeSync) return null;

  return (
    <>
      {realtimeSync.peers.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          <Users className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{t("tables.realtime.onlinePeers", { count: realtimeSync.peers.length })}</span>
          {realtimeSync.peers.slice(0, 4).map((peer) => {
            const peerColor = resolveCollaboratorColor(peer.actor_id);
            return (
              <ToneBadge key={peer.actor_id} tone="neutral" size="sm" className="gap-1.5">
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: peerColor.border }}
                  className="inline-block h-2 w-2 rounded-full"
                />
                <span>{peer.display_name}</span>
              </ToneBadge>
            );
          })}
        </div>
      )}

      {realtimeSync.conflict && (
        <ToneAlert tone="warning" locale={toneLocale} title={t("tables.realtime.conflictTitle")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {t("tables.realtime.conflictDesc", {
                actor: realtimeSync.conflict.remoteActorName || t("tables.realtime.collaborator"),
                field:
                  fields.find((f) => f.field_key === realtimeSync.conflict?.fieldKey)?.name ??
                  realtimeSync.conflict.fieldKey,
              })}
            </span>
            <div className="flex items-center gap-1.5">
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => realtimeSync.resolveConflict("keep_local")}
              >
                {t("tables.realtime.keepMine")}
              </ToneButton>
              <ToneButton
                variant="primary"
                size="xs"
                onClick={() => realtimeSync.resolveConflict("accept_remote")}
              >
                {t("tables.realtime.acceptRemote")}
              </ToneButton>
            </div>
          </div>
        </ToneAlert>
      )}
    </>
  );
}
