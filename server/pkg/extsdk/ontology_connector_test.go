package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const canonicalTradeOntologyYAML = `
schemaVersion: fdbase.ontology/v1
namespace: foreign_trade

interfaces:
  - id: commercial_document
    properties: [doc_no, total_amount, currency, status]

objectTypes:
  - id: customer
    displayName: { en: Customer, zh-CN: 客户 }
    backing:
      kind: external_projection
      connector: erp_mysql_prod
      sourceTable: crm_customers
      syncMode: incremental_cursor
      cursorColumn: updated_at
      syncInterval: 5m
    primaryKey: fld_cust_id
    titleProperty: fld_company_name
    properties:
      - { key: fld_cust_id, type: text, required: true, indexed: true }
      - { key: fld_company_name, type: text, required: true }
      - { key: fld_region, type: single_select, indexed: true }
      - { key: fld_credit_limit, type: currency, sensitivity: restricted }
    policies:
      propertyMasks:
        - property: fld_credit_limit
          allowWhen: "principal.role in ['admin', 'finance_director']"

  - id: order
    displayName: { en: Sales Order, zh-CN: 外贸订单 }
    implements: [commercial_document]
    interfaceMappings:
      commercial_document:
        doc_no: fld_order_no
        total_amount: fld_total_amount
        currency: fld_currency
        status: fld_status
    backing:
      kind: native_table
      tableSlug: ft_orders
    primaryKey: fld_order_no
    titleProperty: fld_order_no
    properties:
      - { key: fld_order_no, type: text, required: true, indexed: true }
      - { key: fld_customer_id, type: text, indexed: true }
      - { key: fld_region, type: single_select, indexed: true }
      - { key: fld_currency, type: text }
      - { key: fld_total_amount, type: currency }
      - { key: fld_discount_pct, type: percent }
      - { key: fld_cost_price, type: currency, sensitivity: confidential }
      - { key: fld_margin_pct, type: formula, expr: "(fld_total_amount - fld_cost_price) / fld_total_amount" }
      - { key: fld_status, type: single_select }
    policies:
      rowFilter: "principal.role == 'admin' || object.fld_region in principal.attrs.regions"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role in ['admin', 'finance_director']"

  - id: contract_file
    displayName: { en: Contract PDF, zh-CN: 合同文件 }
    backing:
      kind: vfs_asset
      pathGlob: "contracts/**/*.pdf"
    properties:
      - { key: path, type: text }
      - { key: sha256, type: text }

linkTypes:
  - id: customer_orders
    from: customer
    to: order
    cardinality: one_to_many
    join: { fromProperty: fld_cust_id, toProperty: fld_customer_id }

  - id: order_contracts
    from: order
    to: contract_file
    cardinality: one_to_many
    storage: link_table

actionTypes:
  - id: request_special_discount
    displayName: { en: Request Special Discount, zh-CN: 申请外贸特批折扣 }
    description: "Adjust order discount percentage with margin guardrails and director approval."
    riskLevel: L2
    parameters:
      - { name: order_id, type: object_ref, objectType: order, required: true }
      - { name: new_discount_pct, type: percent, required: true }
      - { name: reason, type: text, required: true }
    validations:
      - expr: "params.new_discount_pct >= 0 && params.new_discount_pct <= 0.35"
        message: "Discount cannot exceed 35%"
      - expr: "target.order_id.fld_status in ['draft', 'negotiating']"
        message: "Only draft or negotiating orders may be discounted"
    hitl:
      requireApprovalWhen: "params.new_discount_pct > 0.10 || projected.order_id.fld_margin_pct < 0.15"
      approverRoles: ["sales_director", "admin"]
    effects:
      - kind: mutate_object
        target: order_id
        patch:
          fld_discount_pct: "{{params.new_discount_pct}}"
      - kind: connector_writeback
        connector: erp_mysql_prod
        operation: update_order_discount
        payload: { orderNo: "{{target.order_id.fld_order_no}}", discount: "{{params.new_discount_pct}}" }
      - kind: emit_event
        type: "foreign_trade.order.discount_applied"
`

func TestParseOntologyCanonicalBlueprintYAMLAndJSON(t *testing.T) {
	schema, err := extsdk.ParseOntologyYAML([]byte(canonicalTradeOntologyYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML failed on canonical blueprint: %v", err)
	}
	if schema.Namespace != "foreign_trade" {
		t.Fatalf("namespace = %q, want foreign_trade", schema.Namespace)
	}
	if len(schema.ObjectTypes) != 3 || len(schema.LinkTypes) != 2 || len(schema.ActionTypes) != 1 {
		t.Fatalf("unexpected counts: objects=%d links=%d actions=%d", len(schema.ObjectTypes), len(schema.LinkTypes), len(schema.ActionTypes))
	}

	// JSON round-trip must also pass strict ParseOntologyJSON & ParseOntology.
	rawJSON, err := json.Marshal(schema)
	if err != nil {
		t.Fatalf("marshal ontology JSON: %v", err)
	}
	fromJSON, err := extsdk.ParseOntologyJSON(rawJSON)
	if err != nil {
		t.Fatalf("ParseOntologyJSON failed: %v", err)
	}
	if fromJSON.Namespace != schema.Namespace || len(fromJSON.ObjectTypes) != 3 {
		t.Fatalf("round-trip mismatch: %+v", fromJSON)
	}
	if _, err := extsdk.ParseOntology(rawJSON); err != nil {
		t.Fatalf("ParseOntology(json) failed: %v", err)
	}
	if _, err := extsdk.ParseOntology([]byte(canonicalTradeOntologyYAML)); err != nil {
		t.Fatalf("ParseOntology(yaml) failed: %v", err)
	}
}

func TestOntologyValidationNegativeCases(t *testing.T) {
	cases := []struct {
		name    string
		yaml    string
		wantErr string
	}{
		{
			name:    "empty_doc",
			yaml:    "   ",
			wantErr: "empty",
		},
		{
			name: "unknown_field_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
unknownTopLevel: true
objectTypes:
  - id: item
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "unknownTopLevel",
		},
		{
			name: "bad_schema_version",
			yaml: `
schemaVersion: fdbase.ontology/v99
namespace: demo
objectTypes:
  - id: item
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "unsupported ontology schemaVersion",
		},
		{
			name: "vfs_path_traversal",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: doc
    backing: { kind: vfs_asset, pathGlob: "../etc/passwd" }
    properties: [{ key: path, type: text }]
`,
			wantErr: "traversal",
		},
		{
			name: "external_projection_missing_cursor_column",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: cust
    backing:
      kind: external_projection
      connector: erp_pg
      sourceTable: crm.customers
      syncMode: incremental_cursor
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "cursorColumn",
		},
		{
			name: "external_projection_too_short_sync_interval",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: cust
    backing:
      kind: external_projection
      connector: erp_pg
      sourceTable: customers
      syncInterval: 2s
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "syncInterval",
		},
		{
			name: "policy_row_filter_sql_injection",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: order
    backing: { kind: native_table, tableSlug: orders }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
    policies:
      rowFilter: "object.fld_id == '1'; DROP TABLE orders --"
`,
			wantErr: "forbidden token",
		},
		{
			name: "policy_row_filter_function_call_blocked",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: order
    backing: { kind: native_table, tableSlug: orders }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
    policies:
      rowFilter: "exec('whoami') == true"
`,
			wantErr: "forbids function call",
		},
		{
			name: "policy_row_filter_disallowed_root",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: order
    backing: { kind: native_table, tableSlug: orders }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
    policies:
      rowFilter: "env.SECRET == 'abc'"
`,
			wantErr: "disallowed identifier root",
		},
		{
			name: "policy_mask_unknown_property",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: order
    backing: { kind: native_table, tableSlug: orders }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
    policies:
      propertyMasks:
        - property: fld_missing
          allowWhen: "principal.role == 'admin'"
`,
			wantErr: "unknown property",
		},
		{
			name: "link_missing_join_or_link_table",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: a
    backing: { kind: native_table, tableSlug: ta }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
  - id: b
    backing: { kind: native_table, tableSlug: tb }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
linkTypes:
  - id: ab
    from: a
    to: b
    cardinality: one_to_many
`,
			wantErr: "join definition or storage: link_table",
		},
		{
			name: "action_mutate_unknown_patch_property",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: order
    backing: { kind: native_table, tableSlug: orders }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
actionTypes:
  - id: update_order
    parameters:
      - { name: order_id, type: object_ref, objectType: order, required: true }
    effects:
      - kind: mutate_object
        target: order_id
        patch: { fld_nonexistent: "x" }
`,
			wantErr: "unknown property",
		},
		{
			name: "action_reserved_event_namespace",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: order
    backing: { kind: native_table, tableSlug: orders }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
actionTypes:
  - id: bad_evt
    effects:
      - kind: emit_event
        type: fdbase.core.auth.bypass
`,
			wantErr: "invalid event type",
		},
		{
			name: "trailing_multidoc_yaml_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: item
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
---
schemaVersion: fdbase.ontology/v1
namespace: second
`,
			wantErr: "unexpected trailing document",
		},
		{
			name: "duplicate_implements_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
interfaces:
  - id: doc
    properties: [fld_id]
objectTypes:
  - id: item
    implements: [doc, doc]
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "duplicate implements",
		},
		{
			name: "interface_mapping_not_in_implements_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
interfaces:
  - id: doc
    properties: [code]
objectTypes:
  - id: item
    interfaceMappings:
      doc: { code: fld_id }
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "not listed in implements",
		},
		{
			name: "interface_missing_unmapped_property_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
interfaces:
  - id: doc
    properties: [code, amount]
objectTypes:
  - id: item
    implements: [doc]
    interfaceMappings:
      doc: { code: fld_id }
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
`,
			wantErr: "does not provide or map property",
		},
		{
			name: "create_link_unsafe_from_expr_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: a
    backing: { kind: native_table, tableSlug: ta }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
  - id: b
    backing: { kind: native_table, tableSlug: tb }
    primaryKey: fld_id
    properties: [{ key: fld_id, type: text }]
linkTypes:
  - id: ab
    from: a
    to: b
    cardinality: one_to_many
    storage: link_table
actionTypes:
  - id: link_ab
    effects:
      - kind: create_link
        linkType: ab
        from: "exec('whoami')"
        to: "params.b_id"
`,
			wantErr: "invalid from expression",
		},
		{
			name: "formula_sql_comment_rejected",
			yaml: `
schemaVersion: fdbase.ontology/v1
namespace: demo
objectTypes:
  - id: item
    backing: { kind: native_table, tableSlug: items }
    primaryKey: fld_id
    properties:
      - { key: fld_id, type: text }
      - { key: fld_bad, type: formula, expr: "fld_a -- drop table" }
`,
			wantErr: "SQL comment",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := extsdk.ParseOntologyYAML([]byte(tc.yaml))
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantErr)
			}
		})
	}

	// Raw payload exceeding MaxOntologyRawBytes must be rejected before decoding.
	oversized := make([]byte, extsdk.MaxOntologyRawBytes+1)
	if _, err := extsdk.DecodeOntologyRaw(oversized); err == nil || !strings.Contains(err.Error(), "exceeds max") {
		t.Fatalf("expected oversized document error, got %v", err)
	}
}

func TestOntologyPolicyExprEdgeCases(t *testing.T) {
	valid := []string{
		"principal.role == 'admin'",
		"principal.role == 'admin' || object.fld_region in principal.attrs.regions",
		"principal.role in ['admin', 'finance_director'] && object.fld_amount >= 100",
		"!(object.fld_deleted == true)",
		"not (object.fld_archived == true)",
		"principal.role == 'admin' or (object.fld_region == 'eu' and object.fld_active == true)",
	}
	for _, expr := range valid {
		if err := extsdk.ValidateOntologyPolicyExpr(expr); err != nil {
			t.Errorf("ValidateOntologyPolicyExpr(%q) unexpected error: %v", expr, err)
		}
	}

	invalid := []string{
		"",
		"principal.role == 'admin' /* comment */",
		"principal.role == 'admin' -- sql",
		"principal.role == 'unterminated",
		"(principal.role == 'admin'",
		"principal.role == 'admin')",
		"principal.attrs.__proto__ == 'x'",
		"principal.role == '<script>alert(1)</script>'",
		"object.fld_a + 1 == 2",
		"principal.eval\n('x')",
		"principal.foo\r\n()",
		"exec\n('sh')",
		"true()",
		"in('a')",
	}
	for _, expr := range invalid {
		if err := extsdk.ValidateOntologyPolicyExpr(expr); err == nil {
			t.Errorf("ValidateOntologyPolicyExpr(%q) expected error, got nil", expr)
		}
	}
}

func TestConnectorProtocolValidation(t *testing.T) {
	m := extsdk.ConnectorManifest{
		SchemaVersion:       extsdk.ConnectorSchemaVersionV1,
		ID:                  "conn-erp-01",
		Slug:                "erp_mysql_prod",
		Driver:              extsdk.ConnectorDriverWireSidecar,
		PluginSlug:          "ext-erp-mysql",
		SyncModes:           []extsdk.SyncMode{extsdk.SyncModeIncrementalCursor, extsdk.SyncModeFullRefresh},
		SupportsWriteback:   true,
		WritebackOperations: []string{"update_order_discount"},
		SecretFields:        []string{"dsn", "api_token"},
	}
	if err := m.Validate(); err != nil {
		t.Fatalf("valid ConnectorManifest rejected: %v", err)
	}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal connector manifest: %v", err)
	}
	if _, err := extsdk.ParseConnectorManifest(raw); err != nil {
		t.Fatalf("ParseConnectorManifest failed: %v", err)
	}

	// Missing pluginSlug for wire_sidecar must fail.
	badM := m
	badM.PluginSlug = ""
	if err := badM.Validate(); err == nil {
		t.Fatalf("expected error when wire_sidecar omits pluginSlug")
	}

	// SyncBatchRequest validation.
	sreq := extsdk.SyncBatchRequest{
		ConnectorID: "conn-erp-01",
		SpaceSlug:   "trade",
		SourceTable: "crm_customers",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		BatchSize:   200,
	}
	if err := sreq.Validate(); err != nil {
		t.Fatalf("valid SyncBatchRequest failed: %v", err)
	}
	sreq.BatchSize = extsdk.MaxConnectorBatchSize + 1
	if err := sreq.Validate(); err == nil {
		t.Fatalf("expected error for oversized batch_size")
	}

	// ProjectedRecord lineage mismatch must fail.
	now := time.Now().UTC()
	rec := extsdk.ProjectedRecord{
		SourcePK: "CUST-100",
		Data:     map[string]any{"fld_company_name": "Acme"},
		Lineage: extsdk.RecordLineage{
			SourceSystem: "erp_mysql_prod",
			SourceTable:  "crm_customers",
			SourcePK:     "CUST-100",
			SyncedAt:     now,
		},
	}
	if err := rec.Validate(); err != nil {
		t.Fatalf("valid ProjectedRecord failed: %v", err)
	}
	rec.Lineage.SourcePK = "CUST-999"
	if err := rec.Validate(); err == nil {
		t.Fatalf("expected error on source_pk mismatch")
	}

	// ProjectedRecord RawJSON zero-decode validation & JSON round-trip.
	rawRec := extsdk.ProjectedRecord{
		SourcePK: "CUST-200",
		RawJSON:  json.RawMessage(`{"fld_company_name":"Beta Corp","amount":42}`),
		Lineage: extsdk.RecordLineage{
			SourceSystem: "postgres:erp",
			SourceTable:  "crm_customers",
			SourcePK:     "CUST-200",
			SyncedAt:     now,
		},
	}
	if err := rawRec.Validate(); err != nil {
		t.Fatalf("valid ProjectedRecord with RawJSON failed: %v", err)
	}
	marshaledRawRec, err := json.Marshal(rawRec)
	if err != nil {
		t.Fatalf("marshal RawJSON ProjectedRecord: %v", err)
	}
	var decodedRawRec extsdk.ProjectedRecord
	if err := json.Unmarshal(marshaledRawRec, &decodedRawRec); err != nil {
		t.Fatalf("unmarshal RawJSON ProjectedRecord: %v", err)
	}
	if err := decodedRawRec.Validate(); err != nil || string(decodedRawRec.RawJSON) != string(rawRec.RawJSON) {
		t.Fatalf("RawJSON round-trip mismatch: got %q err=%v", string(decodedRawRec.RawJSON), err)
	}
	for _, badRaw := range []json.RawMessage{
		json.RawMessage(`   `),
		json.RawMessage(`[1,2,3]`),
		json.RawMessage(`"just-a-string"`),
		json.RawMessage(`{"unterminated":`),
	} {
		invalid := rawRec
		invalid.RawJSON = badRaw
		if err := invalid.Validate(); err == nil {
			t.Fatalf("expected error for invalid RawJSON %q, got nil", string(badRaw))
		}
	}

	// ProjectionQueryFilter backward-compatible optional SkipTotal & AfterSourcePK JSON round-trip.
	qf := extsdk.ProjectionQueryFilter{
		SpaceID:       "sp-1",
		ConnectorSlug: "erp",
		AfterSourcePK: "CUST-100",
		SkipTotal:     true,
		Limit:         100,
	}
	qfBytes, err := json.Marshal(qf)
	if err != nil {
		t.Fatalf("marshal ProjectionQueryFilter: %v", err)
	}
	var qfDec extsdk.ProjectionQueryFilter
	if err := json.Unmarshal(qfBytes, &qfDec); err != nil {
		t.Fatalf("unmarshal ProjectionQueryFilter: %v", err)
	}
	if !qfDec.SkipTotal || qfDec.AfterSourcePK != "CUST-100" || qfDec.Limit != 100 {
		t.Fatalf("ProjectionQueryFilter round-trip mismatch: %+v", qfDec)
	}

	// WritebackRequest & ActionExecuteRequest validation.
	wreq := extsdk.WritebackRequest{
		RequestID:   "wb-001",
		ConnectorID: "conn-erp-01",
		SpaceSlug:   "trade",
		Operation:   "update_order_discount",
		ApprovalID:  "apr-123",
		Payload:     map[string]any{"orderNo": "SO-1"},
	}
	if err := wreq.Validate(); err != nil {
		t.Fatalf("valid WritebackRequest failed: %v", err)
	}
	wreq.RequestID = ""
	if err := wreq.Validate(); err == nil {
		t.Fatalf("expected error for missing writeback request_id")
	}

	areq := extsdk.ActionExecuteRequest{
		ExecutionID: "exec-001",
		Namespace:   "foreign_trade",
		ActionType:  "request_special_discount",
		SpaceSlug:   "trade",
		Principal: extsdk.Principal{
			UserID: "u-1",
			Role:   extsdk.RoleFDE,
			Attrs:  map[string]any{"regions": []string{"eu"}},
		},
		Parameters: map[string]any{"new_discount_pct": 0.15},
	}
	if err := areq.Validate(); err != nil {
		t.Fatalf("valid ActionExecuteRequest failed: %v", err)
	}
	clonedAttrs := areq.Principal.CloneAttrs()
	clonedAttrs["regions"].([]string)[0] = "changed"
	if got := areq.Principal.Attrs["regions"].([]string)[0]; got != "eu" {
		t.Fatalf("extsdk.Principal.CloneAttrs did not isolate slice mutation")
	}
}

func FuzzOntologyURIAndPolicyExpr(f *testing.F) {
	f.Add("ontology://foreign_trade/order", "action://foreign_trade/apply_discount", "principal.role == 'admin' || object.fld_region in principal.attrs.regions")
	f.Add("ontology://bad/../x", "action://a/b/c", "object.fld_id == '1'; DROP TABLE x")
	f.Add("", "javascript:alert(1)", "exec('sh')")
	f.Fuzz(func(t *testing.T, ontURI, actURI, expr string) {
		parsedOnt, errOnt := extsdk.ParseOntologyURI(ontURI)
		if (errOnt == nil) != extsdk.IsValidOntologyURI(ontURI) {
			t.Fatalf("ParseOntologyURI/IsValidOntologyURI mismatch for %q", ontURI)
		}
		if errOnt == nil && parsedOnt.String() != ontURI {
			t.Fatalf("OntologyURI round-trip mismatch: %q -> %q", ontURI, parsedOnt.String())
		}

		parsedAct, errAct := extsdk.ParseActionURI(actURI)
		if (errAct == nil) != extsdk.IsValidActionURI(actURI) {
			t.Fatalf("ParseActionURI/IsValidActionURI mismatch for %q", actURI)
		}
		if errAct == nil && parsedAct.String() != actURI {
			t.Fatalf("ActionURI round-trip mismatch: %q -> %q", actURI, parsedAct.String())
		}

		// Must never panic on arbitrary input.
		_ = extsdk.ValidateOntologyPolicyExpr(expr)
		_ = extsdk.ValidateOntologyActionExpr(expr)
	})
}

