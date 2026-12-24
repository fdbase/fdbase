package fitout_test

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const sampleOntologyV1 = `schemaVersion: fdbase.ontology/v1
namespace: foreign_trade
objectTypes:
  - id: sales_order
    displayName:
      en: Sales Order
      zh-CN: 销售订单
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_id
    titleProperty: fld_order_code
    properties:
      - key: fld_order_id
        type: text
        required: true
      - key: fld_order_code
        type: text
        required: true
      - key: fld_discount_pct
        type: percent
actionTypes:
  - id: request_special_discount
    riskLevel: L2
    parameters:
      - name: order
        type: object_ref
        objectType: sales_order
        required: true
      - name: discount_pct
        type: percent
        required: true
    validations:
      - expr: "params.discount_pct > 0 and params.discount_pct <= 50"
        message: "Discount must be between 0 and 50%"
    hitl:
      requireApprovalWhen: "params.discount_pct > 10"
      approverRoles: ["finance_director"]
    effects:
      - kind: mutate_object
        target: order
        patch:
          fld_discount_pct: "{{params.discount_pct}}"
`

const sampleOntologyV11 = `schemaVersion: fdbase.ontology/v1
namespace: foreign_trade
objectTypes:
  - id: sales_order
    displayName:
      en: Sales Order
      zh-CN: 销售订单
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_id
    titleProperty: fld_order_code
    properties:
      - key: fld_order_id
        type: text
        required: true
      - key: fld_order_code
        type: text
        required: true
      - key: fld_discount_pct
        type: percent
      - key: fld_sla_hours
        type: integer
  - id: contract_pdf
    displayName:
      en: Contract PDF
      zh-CN: 合同 PDF
    backing:
      kind: vfs_asset
      pathGlob: "contracts/*.pdf"
    primaryKey: doc_id
    properties:
      - key: doc_id
        type: text
      - key: order_id
        type: text
linkTypes:
  - id: order_contracts
    from: sales_order
    to: contract_pdf
    cardinality: one_to_many
    join:
      fromProperty: fld_order_id
      toProperty: order_id
actionTypes:
  - id: request_special_discount
    riskLevel: L2
    parameters:
      - name: order
        type: object_ref
        objectType: sales_order
        required: true
      - name: discount_pct
        type: percent
        required: true
    validations:
      - expr: "params.discount_pct > 0 and params.discount_pct <= 50"
        message: "Discount must be between 0 and 50%"
    hitl:
      requireApprovalWhen: "params.discount_pct > 15"
      approverRoles: ["finance_director"]
    effects:
      - kind: mutate_object
        target: order
        patch:
          fld_discount_pct: "{{params.discount_pct}}"
  - id: archive_order
    riskLevel: L1
    parameters:
      - name: order
        type: object_ref
        objectType: sales_order
        required: true
    effects:
      - kind: emit_event
        type: foreign_trade.order.archived
`

func TestFitoutArchive_OntologyAndEvalsPackingAndValidation(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "evals"), 0o755); err != nil {
		t.Fatal(err)
	}
	specJSON := `{
		"schema_version": "fdbase.fitout/v1",
		"slug": "trade-ont-demo",
		"version": "1.0.0",
		"name": {"en": "Trade Ontology Demo", "zh-CN": "外贸本体示例"},
		"storage_isolation": "app_schema",
		"ontology": "ontology.yaml",
		"evals": ["evals/*.yaml"],
		"defaults": {"currency": "USD"}
	}`
	if err := os.WriteFile(filepath.Join(dir, "fitout.json"), []byte(specJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ontology.yaml"), []byte(sampleOntologyV1), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "evals", "trade.yaml"), []byte("schemaVersion: fdbase.eval/v1\nname: demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if _, err := fitout.PackDir(dir, &buf, fitout.PackOptions{
		PrivateKey: kp.PrivateKey,
		KeyID:      kp.KeyID,
	}); err != nil {
		t.Fatalf("PackDir: %v", err)
	}

	extracted, err := fitout.InspectAndExtract(bytes.NewReader(buf.Bytes()), fitout.ExtractOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
	})
	if err != nil {
		t.Fatalf("InspectAndExtract: %v", err)
	}
	spec, defaults, err := fitout.ResolveArchiveSpec(extracted)
	if err != nil {
		t.Fatalf("ResolveArchiveSpec: %v", err)
	}
	if spec.Ontology != "ontology.yaml" || len(spec.Evals) != 1 || spec.Evals[0] != "evals/*.yaml" {
		t.Fatalf("unexpected spec ontology/evals: %+v", spec)
	}
	if defaults["currency"] != "USD" {
		t.Fatalf("expected default currency USD, got %v", defaults)
	}

	ont, evalFiles, err := fitout.ResolveArchiveOntology(extracted, spec)
	if err != nil {
		t.Fatalf("ResolveArchiveOntology: %v", err)
	}
	if ont == nil || ont.Namespace != "foreign_trade" || len(ont.ObjectTypes) != 1 {
		t.Fatalf("unexpected resolved ontology: %+v", ont)
	}
	if !reflect.DeepEqual(evalFiles, []string{"evals/trade.yaml"}) {
		t.Fatalf("expected [evals/trade.yaml], got %v", evalFiles)
	}
}

func TestFitoutSpec_RejectsUnsafeOntologyAndEvalPaths(t *testing.T) {
	badSpecs := []string{
		`{"schema_version":"fdbase.fitout/v1","slug":"bad-ont","version":"1.0.0","name":{"en":"Bad"},"ontology":"../escape.yaml"}`,
		`{"schema_version":"fdbase.fitout/v1","slug":"bad-ont","version":"1.0.0","name":{"en":"Bad"},"ontology":"/etc/passwd"}`,
		`{"schema_version":"fdbase.fitout/v1","slug":"bad-ont","version":"1.0.0","name":{"en":"Bad"},"evals":["../secret/*.yaml"]}`,
		`{"schema_version":"fdbase.fitout/v1","slug":"bad-ont","version":"1.0.0","name":{"en":"Bad"},"evals":["/abs/eval.yaml"]}`,
	}
	for i, raw := range badSpecs {
		if _, err := fitout.ParseSpec([]byte(raw)); !errors.Is(err, fitout.ErrInvalidSpec) {
			t.Fatalf("case %d: expected ErrInvalidSpec, got %v", i, err)
		}
	}
}

func TestPlanOntologyTransition_And_L5TenantOverlayPreservationAcrossUpgradeAndRollback(t *testing.T) {
	ontV1, err := extsdk.ParseOntologyYAML([]byte(sampleOntologyV1))
	if err != nil {
		t.Fatalf("parse v1: %v", err)
	}
	ontV11, err := extsdk.ParseOntologyYAML([]byte(sampleOntologyV11))
	if err != nil {
		t.Fatalf("parse v1.1: %v", err)
	}

	// L5 Tenant Overlay: customer added a custom property `fld_vip_tier` on sales_order
	// and tightened HITL discount approval threshold to `params.discount_pct > 5`.
	tenantOverlay := map[string]any{
		"theme": map[string]any{"accent": "#112233"},
		"ontology": map[string]any{
			"objects": map[string]any{
				"sales_order": map[string]any{
					"custom_properties": map[string]any{
						"fld_vip_tier": map[string]any{
							"key":  "fld_vip_tier",
							"type": "single_select",
							"enumValues": []any{"gold", "platinum"},
						},
					},
				},
			},
			"actions": map[string]any{
				"request_special_discount": map[string]any{
					"hitl": map[string]any{
						"requireApprovalWhen": "params.discount_pct > 5",
						"approverRoles":       []any{"cfo"},
					},
				},
			},
		},
	}

	// 1. Dry-Run Plan v1.0 -> v1.1 must compute structured OntologyDiff + preserve L5 overrides.
	curBundle := &overlay.FitoutBundle{
		Slug:         "trade-ont-demo",
		Version:      "1.0.0",
		BundleConfig: map[string]any{"currency": "USD"},
	}
	plan := fitout.PlanTransitionWithOntology(
		curBundle,
		"1.1.0",
		map[string]any{"currency": "EUR"},
		tenantOverlay,
		fitout.AssetsSummary{},
		ontV1,
		ontV11,
	)
	if plan.OntologyDiff == nil {
		t.Fatal("expected non-nil OntologyDiff")
	}
	diff := plan.OntologyDiff
	if !diff.SafeNonDestructive {
		t.Fatal("expected SafeNonDestructive=true")
	}
	if !reflect.DeepEqual(diff.AddedObjects, []string{"contract_pdf"}) {
		t.Fatalf("AddedObjects = %v, want [contract_pdf]", diff.AddedObjects)
	}
	if !reflect.DeepEqual(diff.UpdatedObjects, []string{"sales_order"}) {
		t.Fatalf("UpdatedObjects = %v, want [sales_order]", diff.UpdatedObjects)
	}
	if !reflect.DeepEqual(diff.AddedActions, []string{"archive_order"}) {
		t.Fatalf("AddedActions = %v, want [archive_order]", diff.AddedActions)
	}
	if !reflect.DeepEqual(diff.UpdatedActions, []string{"request_special_discount"}) {
		t.Fatalf("UpdatedActions = %v, want [request_special_discount]", diff.UpdatedActions)
	}
	if len(diff.PreservedTenantOverrides) == 0 {
		t.Fatal("expected preserved_tenant_overrides to report ontology L5 customizations")
	}

	// 2. Apply L5 Tenant Overlay onto v1.1 (upgrade) -> custom property & HITL threshold survive!
	mergedV11, preservedV11, err := fitout.ApplyTenantOntologyOverlay(ontV11, tenantOverlay)
	if err != nil {
		t.Fatalf("ApplyTenantOntologyOverlay(v1.1): %v", err)
	}
	if len(preservedV11) != 3 {
		t.Fatalf("expected 3 preserved overrides, got %v", preservedV11)
	}
	assertTenantOverlayPreserved(t, mergedV11, true)

	// 3. Apply SAME L5 Tenant Overlay onto v1.0 (rollback!) -> custom property & HITL threshold STILL survive!
	mergedV10, preservedV10, err := fitout.ApplyTenantOntologyOverlay(ontV1, tenantOverlay)
	if err != nil {
		t.Fatalf("ApplyTenantOntologyOverlay(v1.0 rollback): %v", err)
	}
	if len(preservedV10) != 3 {
		t.Fatalf("expected 3 preserved overrides on rollback, got %v", preservedV10)
	}
	assertTenantOverlayPreserved(t, mergedV10, false)

	// 4. Reject unsafe expression injected via tenant overlay (fail-closed!).
	unsafeOverlay := map[string]any{
		"ontology": map[string]any{
			"actions": map[string]any{
				"request_special_discount": map[string]any{
					"hitl": map[string]any{
						"requireApprovalWhen": "exec('rm -rf /')",
					},
				},
			},
		},
	}
	if _, _, err := fitout.ApplyTenantOntologyOverlay(ontV11, unsafeOverlay); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("expected ErrInvalidSpec for unsafe HITL expression, got %v", err)
	}

	// 5. Reject L5 tenant overlay attempting to overwrite base L4 property, mismatch key, use unknown field, wrong HITL type, or disable mandatory AlwaysRequire.
	strictBase, err := extsdk.ParseOntologyYAML([]byte(sampleOntologyV1))
	if err != nil {
		t.Fatal(err)
	}
	strictBase.ActionTypes[0].HITL.AlwaysRequire = true

	negativeOverlays := []struct {
		name    string
		overlay map[string]any
	}{
		{
			name: "overwrite_base_l4_property",
			overlay: map[string]any{
				"ontology": map[string]any{
					"objects": map[string]any{
						"sales_order": map[string]any{
							"custom_properties": map[string]any{
								"fld_discount_pct": map[string]any{
									"key":         "fld_discount_pct",
									"type":        "text",
									"sensitivity": "public",
								},
							},
						},
					},
				},
			},
		},
		{
			name: "custom_property_key_mismatch",
			overlay: map[string]any{
				"ontology": map[string]any{
					"objects": map[string]any{
						"sales_order": map[string]any{
							"custom_properties": map[string]any{
								"fld_custom_a": map[string]any{
									"key":  "fld_custom_b",
									"type": "text",
								},
							},
						},
					},
				},
			},
		},
		{
			name: "custom_property_unknown_field",
			overlay: map[string]any{
				"ontology": map[string]any{
					"objects": map[string]any{
						"sales_order": map[string]any{
							"custom_properties": map[string]any{
								"fld_custom_a": map[string]any{
									"key":      "fld_custom_a",
									"type":     "text",
									"bogusKey": true,
								},
							},
						},
					},
				},
			},
		},
		{
			name: "wrong_typed_hitl_override",
			overlay: map[string]any{
				"ontology": map[string]any{
					"actions": map[string]any{
						"request_special_discount": map[string]any{
							"hitl": map[string]any{
								"requireApprovalWhen": 12345,
							},
						},
					},
				},
			},
		},
		{
			name: "disable_mandatory_always_require_hitl",
			overlay: map[string]any{
				"ontology": map[string]any{
					"actions": map[string]any{
						"request_special_discount": map[string]any{
							"hitl": map[string]any{
								"alwaysRequire": false,
							},
						},
					},
				},
			},
		},
	}

	for _, tc := range negativeOverlays {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := fitout.ApplyTenantOntologyOverlay(strictBase, tc.overlay); !errors.Is(err, fitout.ErrInvalidSpec) {
				t.Fatalf("%s: expected ErrInvalidSpec, got %v", tc.name, err)
			}
		})
	}
}

func assertTenantOverlayPreserved(t *testing.T, schema *extsdk.OntologySchema, expectV11Field bool) {
	t.Helper()
	var foundOrder bool
	var foundCustomProp bool
	var foundV11Prop bool
	for _, obj := range schema.ObjectTypes {
		if obj.ID == "sales_order" {
			foundOrder = true
			for _, p := range obj.Properties {
				if p.Key == "fld_vip_tier" {
					foundCustomProp = true
				}
				if p.Key == "fld_sla_hours" {
					foundV11Prop = true
				}
			}
		}
	}
	if !foundOrder || !foundCustomProp {
		t.Fatalf("expected sales_order with preserved L5 custom property fld_vip_tier (foundOrder=%v, foundCustom=%v)", foundOrder, foundCustomProp)
	}
	if foundV11Prop != expectV11Field {
		t.Fatalf("fld_sla_hours presence = %v, want %v", foundV11Prop, expectV11Field)
	}
	for _, act := range schema.ActionTypes {
		if act.ID == "request_special_discount" {
			if act.HITL == nil || act.HITL.RequireApprovalWhen != "params.discount_pct > 5" {
				t.Fatalf("expected preserved L5 HITL threshold, got %+v", act.HITL)
			}
			if !reflect.DeepEqual(act.HITL.ApproverRoles, []string{"cfo"}) {
				t.Fatalf("expected preserved L5 approverRoles [cfo], got %v", act.HITL.ApproverRoles)
			}
			return
		}
	}
	t.Fatal("request_special_discount action not found")
}
