package packs_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestOntologyTradeStarter_GoldFitoutAndOntologyContracts(t *testing.T) {
	// Official starter pack ontology-trade-starter migrated to github.com/fdbase/templates (ADR-0005).
	// Preserve full ManifestV2 + fitout.json + ontology.yaml + Tone IR ontology:// & action:// regression coverage via fixture.
	packDir := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(packDir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	mustWrite("fdbase-extension.json", `{
  "schemaVersion": "fdbase.ext/v2",
  "id": "fdbase.pack-ontology-trade-fixture",
  "slug": "ontology-trade-fixture",
  "version": "1.1.0",
  "name": {"en": "Ontology Trade Fixture", "zh-CN": "本体外贸夹具"},
  "description": {"en": "Ontology fitout fixture", "zh-CN": "本体精装夹具"},
  "license": "Apache-2.0",
  "runtime": {"tier": "declarative", "transport": "none"},
  "storage": {"pgIsolation": "app_schema", "schemaName": "app_ontology_trade_fixture"},
  "provides": ["ext.ontology-trade.ui", "ext.ontology-trade.skill"],
  "declaredScopes": ["space:read", "ontology:read"],
  "uiSlots": [{"id": "trade-overview", "slot": "nav.workspace", "title": {"en": "Trade", "zh-CN": "贸易"}, "entry": "./tone-blocks.json"}],
  "permissions": {"requiredRole": "member", "scopes": ["space:read"]}
}`)
	mustWrite("fitout.json", `{
  "schema_version": "fdbase.fitout/v1",
  "slug": "ontology-trade-fixture",
  "version": "1.1.0",
  "name": {"en": "Ontology Trade Fixture", "zh-CN": "本体外贸夹具"},
  "description": {"en": "Ontology fitout fixture", "zh-CN": "本体精装夹具"},
  "requires_core_version": ">=0.3.0",
  "ontology": "ontology.yaml",
  "evals": ["evals/discount_eval.json"],
  "assets": {"skills": ["SKILL.md"], "tone_blocks": ["tone-blocks.json"]}
}`)
	mustWrite("ontology.yaml", `schemaVersion: fdbase.ontology/v1
namespace: foreign_trade
objectTypes:
  - id: sales_order
    displayName: { en: "Sales Order", zh-CN: "销售订单" }
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_no
    titleProperty: fld_order_no
    properties:
      - key: fld_order_no
        type: text
        required: true
      - key: fld_total_usd
        type: currency
  - id: customer
    displayName: { en: "Customer", zh-CN: "客户" }
    backing:
      kind: external_projection
      connector: erp
      sourceTable: customers
    primaryKey: fld_cust_code
    titleProperty: fld_cust_name
    properties:
      - key: fld_cust_code
        type: text
        required: true
      - key: fld_cust_name
        type: text
  - id: contract_doc
    displayName: { en: "Contract Document", zh-CN: "合同文档" }
    backing:
      kind: vfs_asset
      pathGlob: "contracts/*.pdf"
    primaryKey: fld_doc_id
    titleProperty: fld_doc_title
    properties:
      - key: fld_doc_id
        type: text
        required: true
      - key: fld_doc_title
        type: text
linkTypes:
  - id: order_customer
    displayName: { en: "Order Customer", zh-CN: "订单客户" }
    from: sales_order
    to: customer
    cardinality: many_to_one
    storage: link_table
  - id: order_contract
    displayName: { en: "Order Contract", zh-CN: "订单合同" }
    from: sales_order
    to: contract_doc
    cardinality: one_to_many
    storage: link_table
actionTypes:
  - id: request_special_discount
    displayName: { en: "Request Special Discount", zh-CN: "申请特批折扣" }
    riskLevel: L2
    hitl:
      alwaysRequire: true
      approverRoles: ["owner", "admin"]
    parameters:
      - name: order
        type: object_ref
        objectType: sales_order
        required: true
      - name: discount_pct
        type: number
        required: true
    effects:
      - kind: mutate_object
        target: order
        patch:
          fld_total_usd: "{{params.discount_pct}}"
`)
	mustWrite("SKILL.md", "---\nname: ontology-trade-fixture\n---\n# Trade Ontology Helper\nValidate discount requests via `action://foreign_trade/request_special_discount`.\n")
	mustWrite("evals/discount_eval.json", `{"cases":[{"id":"c1","prompt":"Request 20% discount","expect_action":"action://foreign_trade/request_special_discount"}]}`)
	mustWrite("tone-blocks.json", `{
  "schema_version": "tone.blocks/v1",
  "id": "tb_ontology_trade",
  "title": "Trade Ontology",
  "root": {
    "id": "page",
    "type": "AppPage",
    "children": [
      {
        "id": "orders_grid",
        "type": "DataGridBlock",
        "binding": {"object_uri": "ontology://foreign_trade/sales_order", "columns": [{"field_key": "fld_order_no"}, {"field_key": "fld_total_usd"}]}
      },
      {
        "id": "discount_btn",
        "type": "RunAgentButton",
        "title": "Request Discount",
        "props": {"actionUri": "action://foreign_trade/request_special_discount"}
      }
    ]
  }
}`)

	// 1. Validate ManifestV2.
	extRaw, err := os.ReadFile(filepath.Join(packDir, "fdbase-extension.json"))
	if err != nil {
		t.Fatalf("read fdbase-extension.json: %v", err)
	}
	mV2, err := extsdk.ParseManifestV2(extRaw)
	if err != nil {
		t.Fatalf("ParseManifestV2: %v", err)
	}
	if mV2.Slug != "ontology-trade-fixture" || mV2.Runtime.Tier != extsdk.TierDeclarative {
		t.Fatalf("unexpected ManifestV2 slug/tier: %+v", mV2)
	}
	if mV2.Storage == nil || mV2.Storage.PGIsolation != extsdk.IsolationAppSchema || mV2.Storage.SchemaName != "app_ontology_trade_fixture" {
		t.Fatalf("unexpected ManifestV2 storage isolation: %+v", mV2.Storage)
	}

	// 2. Validate fitout.json ontology & evals fields and bundle archive hygiene.
	fitRaw, err := os.ReadFile(filepath.Join(packDir, "fitout.json"))
	if err != nil {
		t.Fatalf("read fitout.json: %v", err)
	}
	var fitDoc struct {
		SchemaVersion string   `json:"schema_version"`
		Slug          string   `json:"slug"`
		Version       string   `json:"version"`
		Ontology      string   `json:"ontology"`
		Evals         []string `json:"evals"`
	}
	if err := json.Unmarshal(fitRaw, &fitDoc); err != nil {
		t.Fatalf("parse fitout.json: %v", err)
	}
	if fitDoc.SchemaVersion != fitoutSchemaVersionV1 || fitDoc.Slug != mV2.Slug || fitDoc.Version != mV2.Version {
		t.Fatalf("fitout.json mismatch with fdbase-extension.json: %+v", fitDoc)
	}
	if fitDoc.Ontology != "ontology.yaml" || len(fitDoc.Evals) == 0 {
		t.Fatalf("expected fitout.json to declare ontology and evals: %+v", fitDoc)
	}

	zipBytes, err := packDirToFitoutZip(packDir)
	if err != nil {
		t.Fatalf("packDirToFitoutZip: %v", err)
	}
	files, _, blocks, skills, err := validateFitoutArchive(zipBytes)
	if err != nil {
		t.Fatalf("validateFitoutArchive: %v", err)
	}
	if files < 6 || blocks < 1 || skills < 1 {
		t.Fatalf("unexpected archive counts: files=%d blocks=%d skills=%d", files, blocks, skills)
	}

	// 3. Validate ontology.yaml via extsdk.ParseOntologyYAML (all 3 backing kinds, links, HITL).
	ontRaw, err := os.ReadFile(filepath.Join(packDir, fitDoc.Ontology))
	if err != nil {
		t.Fatalf("read ontology.yaml: %v", err)
	}
	schema, err := extsdk.ParseOntologyYAML(ontRaw)
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}
	if schema.Namespace != "foreign_trade" || len(schema.ObjectTypes) != 3 || len(schema.LinkTypes) != 2 || len(schema.ActionTypes) != 1 {
		t.Fatalf("unexpected ontology structure: ns=%s objs=%d links=%d actions=%d",
			schema.Namespace, len(schema.ObjectTypes), len(schema.LinkTypes), len(schema.ActionTypes))
	}

	// 4. Validate tone-blocks.json via extsdk.ValidateToneIRDocument and assert ontology:// + action:// bindings.
	toneRaw, err := os.ReadFile(filepath.Join(packDir, "tone-blocks.json"))
	if err != nil {
		t.Fatalf("read tone-blocks.json: %v", err)
	}
	if _, err := extsdk.ValidateToneIRDocument(toneRaw); err != nil {
		t.Fatalf("ValidateToneIRDocument: %v", err)
	}
	toneStr := string(toneRaw)
	if !strings.Contains(toneStr, "ontology://foreign_trade/sales_order") || !strings.Contains(toneStr, "action://foreign_trade/request_special_discount") {
		t.Fatalf("expected ontology:// and action:// bindings in tone-blocks.json")
	}
}
