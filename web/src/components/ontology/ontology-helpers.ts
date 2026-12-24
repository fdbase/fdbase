import type {
  ActionEffectKind,
  ActionRiskLevel,
  BackingKind,
  ConnectorDriverKind,
  LinkCardinality,
  OntologyActionParamDef,
  OntologyActionTypeDef,
  OntologyObjectTypeDef,
  PropertySensitivity,
  SyncMode,
  WritebackStatus,
} from "../../api/ontology.ts";
import type { ToneBadgeTone } from "../ui/badge.tsx";
import type { TranslationKey } from "../../lib/locales/zh-CN.ts";

export type OsdkLang = "ts" | "python" | "go";

export function pickLocalizedName(
  displayName: Record<string, string> | undefined,
  fallback: string,
  locale: string,
): string {
  if (!displayName) return fallback;
  const isZh = locale.toLowerCase().startsWith("zh");
  const candidates = isZh
    ? [displayName["zh-CN"], displayName.zh, displayName.en]
    : [displayName.en, displayName["zh-CN"], displayName.zh];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  const first = Object.values(displayName).find((v) => typeof v === "string" && v.trim());
  return first?.trim() || fallback;
}

export function backingKindLabelKey(kind: BackingKind): TranslationKey {
  switch (kind) {
    case "external_projection":
      return "ontology.objects.backing.externalProjection";
    case "vfs_asset":
      return "ontology.objects.backing.vfsAsset";
    default:
      return "ontology.objects.backing.nativeTable";
  }
}

export function sensitivityMeta(sensitivity?: PropertySensitivity): {
  labelKey: TranslationKey;
  tone: ToneBadgeTone;
} {
  switch (sensitivity) {
    case "confidential":
      return { labelKey: "ontology.objects.sensitivity.confidential", tone: "destructive" };
    case "restricted":
      return { labelKey: "ontology.objects.sensitivity.restricted", tone: "warning" };
    case "internal":
      return { labelKey: "ontology.objects.sensitivity.internal", tone: "info" };
    default:
      return { labelKey: "ontology.objects.sensitivity.public", tone: "neutral" };
  }
}

export function cardinalityLabelKey(cardinality: LinkCardinality): TranslationKey {
  switch (cardinality) {
    case "one_to_one":
      return "ontology.objects.cardinality.oneToOne";
    case "one_to_many":
      return "ontology.objects.cardinality.oneToMany";
    case "many_to_one":
      return "ontology.objects.cardinality.manyToOne";
    default:
      return "ontology.objects.cardinality.manyToMany";
  }
}

export function riskLevelMeta(risk?: ActionRiskLevel): {
  labelKey: TranslationKey;
  tone: ToneBadgeTone;
} {
  switch (risk) {
    case "critical":
      return { labelKey: "ontology.actions.risk.critical", tone: "destructive" };
    case "high":
      return { labelKey: "ontology.actions.risk.high", tone: "warning" };
    case "medium":
      return { labelKey: "ontology.actions.risk.medium", tone: "info" };
    default:
      return { labelKey: "ontology.actions.risk.low", tone: "neutral" };
  }
}

export function actionEffectLabelKey(kind: ActionEffectKind): TranslationKey {
  switch (kind) {
    case "create_object":
      return "ontology.actions.effect.create_object";
    case "delete_object":
      return "ontology.actions.effect.delete_object";
    case "create_link":
      return "ontology.actions.effect.create_link";
    case "delete_link":
      return "ontology.actions.effect.delete_link";
    case "connector_writeback":
      return "ontology.actions.effect.connector_writeback";
    case "emit_event":
      return "ontology.actions.effect.emit_event";
    case "wire_function":
      return "ontology.actions.effect.wire_function";
    default:
      return "ontology.actions.effect.mutate_object";
  }
}

export function connectorDriverLabelKey(driver: ConnectorDriverKind): TranslationKey {
  switch (driver) {
    case "postgres":
      return "ontology.connectors.driver.postgres";
    case "mysql":
      return "ontology.connectors.driver.mysql";
    case "sqlserver":
      return "ontology.connectors.driver.sqlserver";
    case "rest_api":
      return "ontology.connectors.driver.rest_api";
    case "s3":
      return "ontology.connectors.driver.s3";
    case "webdav":
      return "ontology.connectors.driver.webdav";
    case "local_fs":
      return "ontology.connectors.driver.local_fs";
    case "mock_erp":
      return "ontology.connectors.driver.mock_erp";
    default:
      return "ontology.connectors.driver.wire_sidecar";
  }
}

export function connectorSyncModeLabelKey(mode: SyncMode): TranslationKey {
  switch (mode) {
    case "full_refresh":
      return "ontology.connectors.mode.full_refresh";
    case "webhook_cdc":
      return "ontology.connectors.mode.webhook_cdc";
    default:
      return "ontology.connectors.mode.incremental_cursor";
  }
}

export function writebackStatusMeta(status: WritebackStatus): {
  labelKey: TranslationKey;
  tone: ToneBadgeTone;
  canRetry: boolean;
} {
  switch (status) {
    case "succeeded":
      return {
        labelKey: "ontology.connectors.writeback.succeeded",
        tone: "success",
        canRetry: false,
      };
    case "executing":
      return {
        labelKey: "ontology.connectors.writeback.executing",
        tone: "info",
        canRetry: false,
      };
    case "dispatched":
      return {
        labelKey: "ontology.connectors.writeback.dispatched",
        tone: "info",
        canRetry: false,
      };
    case "failed":
      return {
        labelKey: "ontology.connectors.writeback.failed",
        tone: "destructive",
        canRetry: true,
      };
    case "dead_letter":
      return {
        labelKey: "ontology.connectors.writeback.dead_letter",
        tone: "warning",
        canRetry: true,
      };
    case "compensated":
      return {
        labelKey: "ontology.connectors.writeback.compensated",
        tone: "neutral",
        canRetry: false,
      };
    default:
      return {
        labelKey: "ontology.connectors.writeback.pending",
        tone: "neutral",
        canRetry: false,
      };
  }
}

export function coerceActionParamValue(param: OntologyActionParamDef, raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return param.default !== undefined ? param.default : undefined;
  }
  switch (param.type) {
    case "number":
    case "currency":
    case "percent": {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : trimmed;
    }
    case "integer": {
      const n = Number.parseInt(trimmed, 10);
      return Number.isFinite(n) ? n : trimmed;
    }
    case "boolean":
      return trimmed === "true" || trimmed === "1" || trimmed === "yes";
    case "string_list":
      return trimmed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    case "json":
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed;
      }
    default:
      return raw;
  }
}

export function buildActionPayload(
  params: ReadonlyArray<OntologyActionParamDef> | undefined,
  rawValues: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!params) return out;
  for (const param of params) {
    const val = coerceActionParamValue(param, rawValues[param.name] ?? "");
    if (val !== undefined) {
      out[param.name] = val;
    }
  }
  return out;
}

export function buildMcpJsonSnippet(opts: {
  origin: string;
  spaceSlug: string;
  namespace: string;
}): string {
  const baseUrl = (opts.origin || "https://your-fdbase-host").replace(/\/+$/, "");
  return JSON.stringify(
    {
      mcpServers: {
        [`fdbase-${opts.namespace || "ontology"}`]: {
          url: `${baseUrl}/api/v1/mcp`,
          headers: {
            Authorization: "Bearer ${FDBASE_API_TOKEN}",
            "X-FDBase-Space": opts.spaceSlug || "default",
            "X-FDBase-Ontology-Namespace": opts.namespace || "default",
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildCliCommandsSnippet(opts: { spaceSlug: string; namespace: string }): string {
  const space = opts.spaceSlug || "default";
  const ns = opts.namespace || "trade";
  return [
    "# 1. Validate ontology schema locally",
    `fdbase ontology validate ./ontology.yaml`,
    "",
    "# 2. Preview dry-run diff preserving tenant overlays",
    `fdbase ontology plan ./ontology.yaml --space ${space}`,
    "",
    "# 3. Apply schema and generate strongly-typed OSDK clients",
    `fdbase ontology apply ./ontology.yaml --space ${space}`,
    `fdbase ontology codegen ./ontology.yaml --lang ts --out ./sdk/${ns}`,
    "",
    "# 4. Run sandboxed AI security & HITL evaluation suite",
    `fdbase eval run ./evals/${ns}-eval.yaml`,
  ].join("\n");
}

function toCamelCase(ident: string): string {
  return ident.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function toPascalCase(ident: string): string {
  const camel = toCamelCase(ident);
  return camel ? camel[0].toUpperCase() + camel.slice(1) : "Object";
}

export function buildOsdkSnippet(
  lang: OsdkLang,
  opts: {
    spaceSlug: string;
    namespace: string;
    objectType?: OntologyObjectTypeDef;
    actionType?: OntologyActionTypeDef;
  },
): string {
  const ns = opts.namespace || "trade";
  const objId = opts.objectType?.id || "sales_order";
  const objProp = toCamelCase(objId);
  const objTypeName = toPascalCase(objId);
  const actId = opts.actionType?.id || "request_special_discount";
  const actFn = toCamelCase(actId);
  const actGoName = toPascalCase(actId);
  const space = opts.spaceSlug || "default";

  if (lang === "python") {
    return [
      `from fdbase_osdk.${ns} import FDBaseClient`,
      "",
      `client = FDBaseClient(base_url="https://your-fdbase-host", token="...", space="${space}")`,
      `rows = client.objects.${objId}.where(status="open").limit(20).list()`,
      "",
      `res = client.actions.${actId}(params={"reason": "Key account renewal"})`,
      `if res.status == "pending_approval":`,
      `    print("Waiting for human approval:", res.approval_id)`,
    ].join("\n");
  }

  if (lang === "go") {
    return [
      `client := osdk.NewClient("https://your-fdbase-host", osdk.WithSpace("${space}"), osdk.WithToken(token))`,
      `items, err := client.Objects.${objTypeName}().Limit(20).List(ctx)`,
      `if err != nil {`,
      `    return err`,
      `}`,
      "",
      `res, err := client.Actions.${actGoName}(ctx, osdk.${actGoName}Input{`,
      `    Reason: "Key account renewal",`,
      `})`,
      `if res.IsPendingApproval() {`,
      `    log.Printf("queued approval: %s", res.ApprovalID)`,
      `}`,
    ].join("\n");
  }

  return [
    `import { createOntologyClient } from "./sdk/${ns}";`,
    "",
    `const fdb = createOntologyClient({`,
    `  baseUrl: "https://your-fdbase-host",`,
    `  spaceSlug: "${space}",`,
    `  token: process.env.FDBASE_API_TOKEN!,`,
    `});`,
    "",
    `const records = await fdb.objects.${objProp}.where({ status: "open" }).limit(20).list();`,
    "",
    `const result = await fdb.actions.${actFn}({ reason: "Key account renewal" });`,
    `if (result.status === "pending_approval") {`,
    `  console.log("Waiting for approval:", result.approval_id);`,
    `}`,
  ].join("\n");
}
