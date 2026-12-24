import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneBadge } from "@/components/ui/badge";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { useI18n } from "@/lib/i18n";
import type { ClusterVersionParity } from "@/lib/system-update";
import type { ClusterPeerNode } from "@/types";

import { resolveDeployModeLabel, stripLeadingV } from "./system-version-utils";

export interface SystemClusterParitySectionProps {
  clusterNodes: ClusterPeerNode[];
  clusterParity: ClusterVersionParity;
}

export function SystemClusterParitySection({
  clusterNodes,
  clusterParity,
}: SystemClusterParitySectionProps) {
  const { t } = useI18n();

  return (
    <ToneSettingsSection
      title={t("update.cluster.title")}
      hint={t("update.cluster.hint")}
      bordered
      surface={false}
      status={
        clusterParity.isConsistent ? (
          <ToneBadge tone="success" className="tone-tabular">
            {t("update.cluster.allAligned", {
              count: clusterParity.alignedCount,
              total: clusterParity.total,
            })}
          </ToneBadge>
        ) : (
          <ToneBadge tone="warning" className="tone-tabular">
            {t("update.cluster.drifted", {
              drifted: clusterParity.driftedCount + clusterParity.unknownCount,
            })}
          </ToneBadge>
        )
      }
    >
      <ToneTable density="compact" bordered>
        <ToneTableHeader>
          <ToneTableRow>
            <ToneTableHead>{t("update.cluster.colNode")}</ToneTableHead>
            <ToneTableHead>{t("update.cluster.colVersion")}</ToneTableHead>
            <ToneTableHead>{t("update.cluster.colMode")}</ToneTableHead>
            <ToneTableHead>{t("update.cluster.colStatus")}</ToneTableHead>
            <ToneTableHead>{t("update.cluster.colParity")}</ToneTableHead>
          </ToneTableRow>
        </ToneTableHeader>
        <ToneTableBody>
          {clusterNodes.map((node) => {
            const nodeVer = stripLeadingV(node.version);
            const isAligned =
              Boolean(nodeVer) &&
              (!clusterParity.expectedVersion || nodeVer === clusterParity.expectedVersion);
            return (
              <ToneTableRow key={node.node_id}>
                <ToneTableCell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-medium text-[var(--tone-ink)]">
                      {node.node_id}
                    </span>
                    {node.self && (
                      <ToneBadge tone="info">{t("update.cluster.selfBadge")}</ToneBadge>
                    )}
                  </div>
                </ToneTableCell>
                <ToneTableCell className="tone-tabular font-mono">
                  {nodeVer ? `v${nodeVer}` : "—"}
                </ToneTableCell>
                <ToneTableCell>
                  {node.deploy_mode ? resolveDeployModeLabel(node.deploy_mode, t) : "—"}
                </ToneTableCell>
                <ToneTableCell>
                  <ToneBadge tone={node.status === "online" ? "success" : "warning"}>
                    {node.status}
                  </ToneBadge>
                </ToneTableCell>
                <ToneTableCell>
                  {!nodeVer ? (
                    <ToneBadge tone="neutral">{t("update.cluster.parityUnknown")}</ToneBadge>
                  ) : isAligned ? (
                    <ToneBadge tone="success">{t("update.cluster.parityAligned")}</ToneBadge>
                  ) : (
                    <ToneBadge tone="warning">{t("update.cluster.parityDrifted")}</ToneBadge>
                  )}
                </ToneTableCell>
              </ToneTableRow>
            );
          })}
        </ToneTableBody>
      </ToneTable>
    </ToneSettingsSection>
  );
}
