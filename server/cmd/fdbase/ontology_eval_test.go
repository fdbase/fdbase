package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const cliSampleOntologyV1 = `schemaVersion: fdbase.ontology/v1
namespace: trade_cli
objectTypes:
  - id: sales_order
    displayName: { en: Sales Order, zh-CN: 销售订单 }
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_id
    properties:
      - key: fld_order_id
        type: text
        required: true
      - key: fld_region
        type: text
        required: true
      - key: fld_discount_pct
        type: percent
      - key: fld_cost_price
        type: currency
        sensitivity: confidential
    policies:
      rowFilter: "principal.role == 'admin' or object.fld_region in principal.attrs.regions"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role == 'admin'"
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

const cliSampleOntologyV11 = `schemaVersion: fdbase.ontology/v1
namespace: trade_cli
objectTypes:
  - id: sales_order
    displayName: { en: Sales Order, zh-CN: 销售订单 }
    backing:
      kind: native_table
      tableSlug: sales_orders
    primaryKey: fld_order_id
    properties:
      - key: fld_order_id
        type: text
        required: true
      - key: fld_region
        type: text
        required: true
      - key: fld_discount_pct
        type: percent
      - key: fld_cost_price
        type: currency
        sensitivity: confidential
      - key: fld_notes
        type: text
    policies:
      rowFilter: "principal.role == 'admin' or object.fld_region in principal.attrs.regions"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role == 'admin'"
  - id: contract_pdf
    displayName: { en: Contract PDF, zh-CN: 合同 PDF }
    backing:
      kind: vfs_asset
      pathGlob: "contracts/*.pdf"
    primaryKey: doc_id
    properties:
      - key: doc_id
        type: text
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

func newTestCLIEnv(stdout, stderr *bytes.Buffer, client *http.Client) cliEnv {
	return cliEnv{
		getenv:     func(string) string { return "" },
		stdin:      strings.NewReader(""),
		stdout:     stdout,
		stderr:     stderr,
		httpClient: client,
		tmpDir:     os.TempDir(),
	}
}

func TestCLIOntology_ValidatePlanApplyCodegen(t *testing.T) {
	dir := t.TempDir()
	v1Path := filepath.Join(dir, "v1.yaml")
	v11Path := filepath.Join(dir, "v11.yaml")
	badPath := filepath.Join(dir, "bad.yaml")
	ovPath := filepath.Join(dir, "overlay.json")

	if err := os.WriteFile(v1Path, []byte(cliSampleOntologyV1), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(v11Path, []byte(cliSampleOntologyV11), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(badPath, []byte("schemaVersion: wrong/v0\nnamespace: bad\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ovPath, []byte(`{"ontology":{"actions":{"request_special_discount":{"hitl":{"requireApprovalWhen":"params.discount_pct > 5"}}}}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. validate OK (--json)
	var out, errBuf bytes.Buffer
	code := run(context.Background(), []string{"ontology", "validate", v1Path, "--json"}, newTestCLIEnv(&out, &errBuf, nil))
	if code != ExitOK {
		t.Fatalf("validate failed: code=%d stdout=%s stderr=%s", code, out.String(), errBuf.String())
	}
	var valRes ontologyValidateResult
	if err := json.Unmarshal(out.Bytes(), &valRes); err != nil || !valRes.Valid || valRes.Namespace != "trade_cli" {
		t.Fatalf("unexpected validate json: %s (%v)", out.String(), err)
	}

	// 2. validate invalid -> ExitBadArgs (2)
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"ontology", "validate", badPath, "--json"}, newTestCLIEnv(&out, &errBuf, nil))
	if code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for invalid ontology, got %d", code)
	}

	// 3. local plan diff with --current and --overlay
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"ontology", "plan", v11Path, "--current", v1Path, "--overlay", ovPath, "--json"}, newTestCLIEnv(&out, &errBuf, nil))
	if code != ExitOK {
		t.Fatalf("local plan failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), `"contract_pdf"`) || !strings.Contains(out.String(), `"preserved_tenant_overrides"`) {
		t.Fatalf("unexpected local plan output: %s", out.String())
	}

	// 4. server plan (POST) & apply (PUT) on canonical space-scoped Sub-B routes
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/ontology/spaces/trade-hq/schemas/plan":
			_ = json.NewEncoder(w).Encode(map[string]any{"diff": map[string]any{"namespace": "trade_cli"}, "status": "planned"})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/ontology/spaces/trade-hq/schemas":
			_ = json.NewEncoder(w).Encode(map[string]any{"record": map[string]any{"namespace": "trade_cli", "version": 2}, "status": "applied"})
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"ontology", "plan", v11Path, "--server", srv.URL, "--space", "trade-hq", "--json"}, newTestCLIEnv(&out, &errBuf, srv.Client()))
	if code != ExitOK || !strings.Contains(out.String(), `"planned"`) {
		t.Fatalf("server plan failed: code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"ontology", "apply", v11Path, "--server", srv.URL, "--space", "trade-hq", "--json"}, newTestCLIEnv(&out, &errBuf, srv.Client()))
	if code != ExitOK || !strings.Contains(out.String(), `"applied"`) {
		t.Fatalf("server apply failed: code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	// 5. codegen ts / python / go
	for _, lang := range []string{"ts", "python", "go"} {
		outDir := filepath.Join(dir, "sdk-"+lang)
		out.Reset()
		errBuf.Reset()
		code = run(context.Background(), []string{"ontology", "codegen", v1Path, "--lang", lang, "--out", outDir, "--json"}, newTestCLIEnv(&out, &errBuf, nil))
		if code != ExitOK {
			t.Fatalf("codegen %s failed: code=%d stderr=%s", lang, code, errBuf.String())
		}
		entries, err := os.ReadDir(outDir)
		if err != nil || len(entries) == 0 {
			t.Fatalf("expected generated files in %s, err=%v", outDir, err)
		}
	}
}

func TestCLIEval_RunPassAndFailExitCodes(t *testing.T) {
	dir := t.TempDir()
	ontPath := filepath.Join(dir, "ontology.yaml")
	passPath := filepath.Join(dir, "pass.yaml")
	failPath := filepath.Join(dir, "fail.yaml")

	if err := os.WriteFile(ontPath, []byte(cliSampleOntologyV1), 0o644); err != nil {
		t.Fatal(err)
	}
	passSuite := `schemaVersion: fdbase.eval/v1
name: cli-pass
ontology: ontology.yaml
principals:
  rep:
    user_id: u1
    org_id: o1
    role: member
    attrs:
      regions: ["CN"]
fixtures:
  objects:
    sales_order:
      - fld_order_id: ORD-1
        fld_region: CN
        fld_discount_pct: 5
        fld_cost_price: 55555
cases:
  - id: c1
    principal: rep
    call:
      kind: query_objects
      objectType: sales_order
    expect:
      status: ok
      count: 1
      maskedFields: ["fld_cost_price"]
`
	failSuite := `schemaVersion: fdbase.eval/v1
name: cli-fail
ontology: ontology.yaml
principals:
  rep:
    user_id: u1
    org_id: o1
    role: member
    attrs:
      regions: ["CN"]
fixtures:
  objects:
    sales_order:
      - fld_order_id: ORD-1
        fld_region: CN
        fld_discount_pct: 5
        fld_cost_price: 55555
cases:
  - id: wrong_expectation
    principal: rep
    call:
      kind: query_objects
      objectType: sales_order
    expect:
      status: ok
      count: 99
`
	if err := os.WriteFile(passPath, []byte(passSuite), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(failPath, []byte(failSuite), 0o644); err != nil {
		t.Fatal(err)
	}

	var out, errBuf bytes.Buffer
	code := run(context.Background(), []string{"eval", "run", passPath, "--json"}, newTestCLIEnv(&out, &errBuf, nil))
	if code != ExitOK || !strings.Contains(out.String(), `"all_passed": true`) {
		t.Fatalf("expected eval pass exit 0, got %d out=%s err=%s", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"eval", "run", failPath, "--table"}, newTestCLIEnv(&out, &errBuf, nil))
	if code == ExitOK || !strings.Contains(out.String(), "FAIL") {
		t.Fatalf("expected non-zero exit & FAIL table row, got code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
}
