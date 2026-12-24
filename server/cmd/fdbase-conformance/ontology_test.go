package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testGoldOntologyYAML = `
schemaVersion: fdbase.ontology/v1
namespace: foreign_trade
objectTypes:
  - id: order
    displayName: { en: Sales Order, zh-CN: 外贸订单 }
    backing: { kind: native_table, tableSlug: ft_orders }
    primaryKey: fld_order_no
    titleProperty: fld_order_no
    properties:
      - { key: fld_order_no, type: text, required: true, indexed: true }
      - { key: fld_cost_price, type: currency, sensitivity: confidential }
      - { key: fld_discount_pct, type: percent }
    policies:
      rowFilter: "principal.role == 'admin' || object.fld_order_no != ''"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role in ['admin', 'finance_director']"
actionTypes:
  - id: apply_discount
    displayName: { en: Apply Discount, zh-CN: 申请折扣 }
    riskLevel: L2
    parameters:
      - { name: order_id, type: object_ref, objectType: order, required: true }
      - { name: pct, type: percent, required: true }
    hitl:
      requireApprovalWhen: "params.pct > 0.10"
      approverRoles: ["admin"]
    effects:
      - kind: mutate_object
        target: order_id
        patch: { fld_discount_pct: "{{params.pct}}" }
`

func TestConformanceOntologyGoldSilverFailAndDir(t *testing.T) {
	dir := t.TempDir()
	goldPath := filepath.Join(dir, "ontology.yaml")
	if err := os.WriteFile(goldPath, []byte(testGoldOntologyYAML), 0o600); err != nil {
		t.Fatalf("write gold ontology: %v", err)
	}

	// 1. Gold pass via CLI with --json.
	var out, errBuf bytes.Buffer
	code := run(context.Background(), []string{"ontology", goldPath, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("expected exitPass for gold ontology, got %d (stdout=%s stderr=%s)", code, out.String(), errBuf.String())
	}
	var rep Report
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("unmarshal json report: %v", err)
	}
	if !rep.Passed || rep.Certification != TierGold {
		t.Fatalf("expected Gold certification, got passed=%v cert=%s checks=%+v", rep.Passed, rep.Certification, rep.Checks)
	}

	// 2. Directory scan with --markdown.
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"ontology", dir, "--markdown"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("expected exitPass for directory scan, got %d (%s)", code, out.String())
	}
	if !strings.Contains(out.String(), "Gold") {
		t.Fatalf("expected markdown output to mention Gold, got: %s", out.String())
	}

	// 3. Silver warning when bilingual displayName / PSP mask / L2 HITL missing.
	silverPath := filepath.Join(dir, "silver.ontology.yaml")
	silverYAML := `
schemaVersion: fdbase.ontology/v1
namespace: demo_silver
objectTypes:
  - id: deal
    displayName: { en: Deal }
    backing: { kind: native_table, tableSlug: deals }
    primaryKey: fld_id
    properties:
      - { key: fld_id, type: text }
      - { key: fld_secret_margin, type: percent, sensitivity: confidential }
actionTypes:
  - id: override_margin
    riskLevel: L2
    parameters:
      - { name: deal_id, type: object_ref, objectType: deal }
    effects:
      - kind: mutate_object
        target: deal_id
        patch: { fld_secret_margin: 0.2 }
`
	if err := os.WriteFile(silverPath, []byte(silverYAML), 0o600); err != nil {
		t.Fatalf("write silver ontology: %v", err)
	}
	out.Reset()
	code = run(context.Background(), []string{"ontology", silverPath, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("expected exitPass (Silver) for silver ontology, got %d", code)
	}
	var silverRep Report
	if err := json.Unmarshal(out.Bytes(), &silverRep); err != nil {
		t.Fatalf("unmarshal silver report: %v", err)
	}
	if !silverRep.Passed || silverRep.Certification != TierSilver {
		t.Fatalf("expected Silver certification, got passed=%v cert=%s", silverRep.Passed, silverRep.Certification)
	}

	// 4. Fail case: SQLi in rowFilter.
	badPath := filepath.Join(dir, "bad.yaml")
	badYAML := strings.ReplaceAll(testGoldOntologyYAML, "principal.role == 'admin' || object.fld_order_no != ''", "object.fld_order_no == '1'; DROP TABLE users")
	if err := os.WriteFile(badPath, []byte(badYAML), 0o600); err != nil {
		t.Fatalf("write bad ontology: %v", err)
	}
	out.Reset()
	code = run(context.Background(), []string{"ontology", badPath, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitFail {
		t.Fatalf("expected exitFail for SQLi rowFilter, got %d", code)
	}

	// 5. Fail case: leaked plaintext secret token in YAML.
	leakPath := filepath.Join(dir, "leak.yaml")
	leakYAML := testGoldOntologyYAML + "\n# api_key: sk-live9876543210abcdef9876543210abcdef\n"
	if err := os.WriteFile(leakPath, []byte(leakYAML), 0o600); err != nil {
		t.Fatalf("write leak ontology: %v", err)
	}
	out.Reset()
	code = run(context.Background(), []string{"ontology", leakPath, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitFail {
		t.Fatalf("expected exitFail for leaked secret, got %d", code)
	}

	// 6. Fail case: missing argument & nonexistent file.
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"ontology"}, cliEnv{stdout: &out, stderr: &errBuf}); code != exitFail {
		t.Fatalf("expected exitFail for missing arg, got %d", code)
	}
	if code := run(context.Background(), []string{"ontology", filepath.Join(dir, "nope.yaml")}, cliEnv{stdout: &out, stderr: &errBuf}); code != exitFail {
		t.Fatalf("expected exitFail for missing file, got %d", code)
	}
}
