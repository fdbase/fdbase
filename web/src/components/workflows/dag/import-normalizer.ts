import type {
  DifyImportResult,
  DifyMissingKnowledgeBase,
  N8nImportResult,
} from "@/lib/api-workflows-studio";

export type ImportSourceMode = "dify" | "n8n";

export interface NormalizedCredItem {
  key: string;
  label: string;
  kind: string;
}

export interface NormalizedUnsupportedItem {
  key: string;
  name: string;
  nodeType: string;
  reason?: string;
}

export interface NormalizedImportPreview {
  source: ImportSourceMode;
  dslVersion?: string;
  workflowName: string;
  triggerType: string;
  mappedNodes: number;
  totalNodes: number;
  coveragePercent: number;
  missingKnowledgeBases: DifyMissingKnowledgeBase[];
  missingCredentials: NormalizedCredItem[];
  unsupportedNodes: NormalizedUnsupportedItem[];
  hasLangchainNodes: boolean;
  warnings: string[];
}

export function normalizeDifyPreview(res: DifyImportResult): NormalizedImportPreview {
  return {
    source: "dify",
    dslVersion: res.dsl_version,
    workflowName: res.workflow_name,
    triggerType: res.trigger_type,
    mappedNodes: res.mapped_nodes,
    totalNodes: res.total_nodes,
    coveragePercent: res.coverage_percent,
    missingKnowledgeBases: res.missing_knowledge_bases || [],
    missingCredentials: (res.missing_credentials || []).map((c, idx) => ({
      key: `${c.node_id || c.provider}-${idx}`,
      label: c.node_name ? `${c.node_name} · ${c.provider}` : c.provider,
      kind: c.kind,
    })),
    unsupportedNodes: (res.unsupported_nodes || []).map((u) => ({
      key: u.node_id,
      name: u.node_name,
      nodeType: u.dify_type,
      reason: u.reason,
    })),
    hasLangchainNodes: false,
    warnings: res.warnings || [],
  };
}

export function normalizeN8nPreview(res: N8nImportResult): NormalizedImportPreview {
  const total = res.total_nodes || 0;
  const mapped = res.mapped_nodes || 0;
  const coverage =
    typeof res.coverage_percent === "number"
      ? res.coverage_percent
      : total > 0
        ? Math.round((mapped / total) * 100)
        : 100;

  const missingCredentials: NormalizedCredItem[] = (res.missing_credentials || []).map((c, idx) => {
    if (typeof c === "string") {
      return { key: `cred-${idx}`, label: c, kind: "credential" };
    }
    const provider = c.credential_type || c.provider || c.credential_name || "credential";
    return {
      key: `${c.node_id || provider}-${idx}`,
      label: c.node_name ? `${c.node_name} · ${provider}` : provider,
      kind: c.kind || c.credential_type || "oauth2",
    };
  });

  let hasLangchain = false;
  const unsupportedNodes: NormalizedUnsupportedItem[] = (res.unsupported_nodes || []).map(
    (u, idx) => {
      if (typeof u === "string") {
        if (/langchain|ai_/i.test(u)) hasLangchain = true;
        return { key: `u-${idx}`, name: u, nodeType: u };
      }
      const nType = u.n8n_type || u.node_type || u.type || "unknown";
      if (u.is_langchain || /langchain|ai_/i.test(nType) || /langchain|ai_/i.test(u.reason || "")) {
        hasLangchain = true;
      }
      return {
        key: u.node_id || `u-${idx}`,
        name: u.node_name || nType,
        nodeType: nType,
        reason: u.reason,
      };
    },
  );

  const warnings = res.warnings || [];
  if (!hasLangchain && warnings.some((w) => /langchain|ai_/i.test(w))) {
    hasLangchain = true;
  }

  return {
    source: "n8n",
    workflowName: res.workflow_name,
    triggerType: res.trigger_type,
    mappedNodes: mapped,
    totalNodes: total,
    coveragePercent: coverage,
    missingKnowledgeBases: [],
    missingCredentials,
    unsupportedNodes,
    hasLangchainNodes: hasLangchain,
    warnings,
  };
}
