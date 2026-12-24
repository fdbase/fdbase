package osdkgen_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/osdkgen"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const testTradeOntologyYAML = `schemaVersion: fdbase.ontology/v1
namespace: foreign_trade
description: Foreign trade sample ontology for OSDK codegen verification
objectTypes:
  - id: customer
    displayName:
      en: Customer
      zh-CN: 客户
    backing:
      kind: external_projection
      connector: erp_sap
      sourceTable: erp.customers
      syncMode: incremental_cursor
      cursorColumn: updated_at
      syncInterval: 5m
    primaryKey: customer_id
    titleProperty: company_name
    properties:
      - key: customer_id
        type: text
        required: true
      - key: company_name
        type: text
        required: true
      - key: region
        type: text
        required: true
      - key: credit_limit
        type: currency
        sensitivity: restricted
    policies:
      rowFilter: "principal.role == 'admin' or object.region in principal.attrs.regions"
      propertyMasks:
        - property: credit_limit
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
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
      - key: fld_customer_id
        type: text
        required: true
      - key: fld_status
        type: single_select
        enumValues: ["open", "approved", "closed"]
        required: true
      - key: fld_total_amount
        type: currency
        required: true
      - key: fld_discount_pct
        type: percent
      - key: fld_cost_price
        type: currency
        sensitivity: confidential
    policies:
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
linkTypes:
  - id: customer_orders
    from: customer
    to: sales_order
    cardinality: one_to_many
    join:
      fromProperty: customer_id
      toProperty: fld_customer_id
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
      - name: reason
        type: text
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

func mustParseTestSchema(t *testing.T) *extsdk.OntologySchema {
	t.Helper()
	s, err := extsdk.ParseOntologyYAML([]byte(testTradeOntologyYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}
	return s
}

func TestGenerate_DeterministicAcrossLanguages(t *testing.T) {
	schema := mustParseTestSchema(t)
	for _, lang := range []osdkgen.Language{osdkgen.LangTypeScript, osdkgen.LangPython, osdkgen.LangGo} {
		t.Run(string(lang), func(t *testing.T) {
			f1, err := osdkgen.GenerateFiles(schema, lang, osdkgen.Options{})
			if err != nil {
				t.Fatalf("GenerateFiles #1: %v", err)
			}
			f2, err := osdkgen.GenerateFiles(schema, lang, osdkgen.Options{})
			if err != nil {
				t.Fatalf("GenerateFiles #2: %v", err)
			}
			if !reflect.DeepEqual(f1, f2) {
				t.Fatalf("non-deterministic output for %s", lang)
			}
			if len(f1) == 0 {
				t.Fatalf("expected generated files for %s", lang)
			}
		})
	}
}

func TestGenerateGo_CompilesVetsAndRunsEndToEnd(t *testing.T) {
	schema := mustParseTestSchema(t)
	dir := t.TempDir()
	res, err := osdkgen.Generate(schema, osdkgen.LangGo, dir, osdkgen.Options{PackageName: "tradesdk"})
	if err != nil {
		t.Fatalf("Generate Go: %v", err)
	}
	if len(res.Files) != 1 || res.Files[0].Path != "client.go" {
		t.Fatalf("unexpected generated files: %+v", res.Files)
	}

	goMod := "module example.com/tradesdk\n\ngo 1.22\n"
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(goMod), 0o644); err != nil {
		t.Fatal(err)
	}

	consumerTest := `package tradesdk

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestGeneratedGoClient(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/ontology/spaces/trade-hq/namespaces/foreign_trade/objects/sales_order/query":
			var body struct {
				Filters []map[string]any ` + "`json:\"filters\"`" + `
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if len(body.Filters) != 1 || body.Filters[0]["property"] != "fld_status" || body.Filters[0]["op"] != "eq" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{
						"id": "ORD-1",
						"properties": map[string]any{
							"fld_order_id": "ORD-1", "fld_order_code": "SO-1001", "fld_status": "open", "fld_total_amount": 120000.0,
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/ontology/spaces/trade-hq/namespaces/foreign_trade/links/customer_orders/traverse":
			_ = json.NewEncoder(w).Encode(map[string]any{"items": []any{}, "edges": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/ontology/spaces/trade-hq/namespaces/foreign_trade/actions/request_special_discount/execute":
			var body struct {
				Parameters map[string]any ` + "`json:\"parameters\"`" + `
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			pct, _ := body.Parameters["discount_pct"].(float64)
			if pct > 50 {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_ = json.NewEncoder(w).Encode(map[string]any{"detail": "Discount exceeds 50%"})
				return
			}
			if pct > 10 {
				w.WriteHeader(http.StatusAccepted)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":         "pending_approval",
					"approval_id":    "apr_001",
					"approver_roles": []string{"finance_director"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "succeeded",
				"data":   map[string]any{"fld_discount_pct": pct},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "tok_test", WithSpaceSlug("trade-hq"))
	orders, err := c.Objects().SalesOrder().Where("fld_status", "open").Include("customer_orders").Limit(10).List(context.Background())
	if err != nil || len(orders) != 1 || orders[0].FldOrderId != "ORD-1" {
		t.Fatalf("unexpected orders: %+v, err=%v", orders, err)
	}

	pending, err := c.Actions().RequestSpecialDiscount(context.Background(), RequestSpecialDiscountInput{
		Order: "ORD-1", DiscountPct: 18, Reason: "Annual deal",
	})
	if err != nil || !pending.IsPendingApproval() || pending.ApprovalID != "apr_001" {
		t.Fatalf("expected pending_approval, got %+v, err=%v", pending, err)
	}

	_, err = c.Actions().RequestSpecialDiscount(context.Background(), RequestSpecialDiscountInput{
		Order: "ORD-1", DiscountPct: 75, Reason: "Too high",
	})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || !apiErr.IsValidation() {
		t.Fatalf("expected validation APIError, got %v", err)
	}
}
`
	if err := os.WriteFile(filepath.Join(dir, "client_test.go"), []byte(consumerTest), 0o644); err != nil {
		t.Fatal(err)
	}

	vetCmd := exec.Command("go", "vet", "./...")
	vetCmd.Dir = dir
	if out, err := vetCmd.CombinedOutput(); err != nil {
		t.Fatalf("go vet generated Go SDK failed: %v\n%s", err, out)
	}

	testCmd := exec.Command("go", "test", "-v", "./...")
	testCmd.Dir = dir
	if out, err := testCmd.CombinedOutput(); err != nil {
		t.Fatalf("go test generated Go SDK failed: %v\n%s", err, out)
	}
}

func TestGeneratePython_CompilesAndRunsEndToEnd(t *testing.T) {
	pyBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}

	schema := mustParseTestSchema(t)
	dir := t.TempDir()
	pkgDir := filepath.Join(dir, "trade_sdk")
	if _, err := osdkgen.Generate(schema, osdkgen.LangPython, pkgDir, osdkgen.Options{}); err != nil {
		t.Fatalf("Generate Python: %v", err)
	}

	compileCmd := exec.Command(pyBin, "-m", "py_compile", filepath.Join(pkgDir, "__init__.py"), filepath.Join(pkgDir, "client.py"))
	if out, err := compileCmd.CombinedOutput(); err != nil {
		t.Fatalf("py_compile failed: %v\n%s", err, out)
	}

	script := `import json, sys
sys.path.insert(0, sys.argv[1])
from trade_sdk import FDBaseClient, FDBaseValidationError

def mock_transport(method, url, headers, body, timeout):
    if url.endswith("/spaces/trade-hq/namespaces/foreign_trade/objects/sales_order/query"):
        req = json.loads(body.decode())
        assert req["filters"] == [{"property": "fld_status", "op": "eq", "value": "open"}], req
        return 200, json.dumps({"items": [{"id": "ORD-1", "properties": {"fld_order_id": "ORD-1", "fld_order_code": "SO-1", "fld_status": "open", "fld_total_amount": 50000}}]}).encode()
    if url.endswith("/spaces/trade-hq/namespaces/foreign_trade/links/customer_orders/traverse"):
        return 200, json.dumps({"items": [], "edges": []}).encode()
    if url.endswith("/spaces/trade-hq/namespaces/foreign_trade/actions/request_special_discount/execute"):
        req = json.loads(body.decode())
        pct = req["parameters"]["discount_pct"]
        if pct > 50:
            return 422, json.dumps({"detail": "Discount too high"}).encode()
        if pct > 10:
            return 202, json.dumps({"status": "pending_approval", "approval_id": "apr_py_1", "approver_roles": ["finance_director"]}).encode()
        return 200, json.dumps({"status": "succeeded", "data": {"fld_discount_pct": pct}}).encode()
    return 404, b"{}"

fdb = FDBaseClient("http://localhost:8080", token="tok", space_slug="trade-hq", transport=mock_transport)
rows = fdb.objects.sales_order.where(fld_status="open").include("customer_orders").limit(5).list()
assert len(rows) == 1 and rows[0].fld_order_id == "ORD-1", rows

res = fdb.actions.request_special_discount(order="ORD-1", discount_pct=15, reason="VIP")
assert res.pending_approval and res.approval_id == "apr_py_1", res

try:
    fdb.actions.request_special_discount(order="ORD-1", discount_pct=80, reason="Bad")
    raise AssertionError("expected validation error")
except FDBaseValidationError:
    pass
print("PYTHON_OSDK_OK")
`
	runCmd := exec.Command(pyBin, "-c", script, dir)
	if out, err := runCmd.CombinedOutput(); err != nil {
		t.Fatalf("python runtime test failed: %v\n%s", err, out)
	}
}

func TestGenerateTypeScript_TypechecksStrict(t *testing.T) {
	tscBin, err := exec.LookPath("tsc")
	if err != nil {
		t.Skip("tsc not installed")
	}

	schema := mustParseTestSchema(t)
	dir := t.TempDir()
	if _, err := osdkgen.Generate(schema, osdkgen.LangTypeScript, dir, osdkgen.Options{}); err != nil {
		t.Fatalf("Generate TS: %v", err)
	}

	consumerTS := `import { createFDBaseClient, FDBaseValidationError } from "./index";

async function demo() {
  const fdb = createFDBaseClient({ baseUrl: "http://127.0.0.1:8080", token: "tok" });
  const customers = await fdb.objects.customer.where({ region: "CN" }).include("customer_orders").limit(10).list();
  const res = await fdb.actions.requestSpecialDiscount({
    order: "ORD-1",
    discountPct: 15,
    reason: "Strategic contract",
  });
  if (res.status === "pending_approval") {
    return { count: customers.length, approvalId: res.approvalId };
  }
  return { count: customers.length, errType: FDBaseValidationError.name };
}
void demo;
`
	if err := os.WriteFile(filepath.Join(dir, "consumer.ts"), []byte(consumerTS), 0o644); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(tscBin, "--noEmit", "--strict", "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "bundler", filepath.Join(dir, "index.ts"), filepath.Join(dir, "consumer.ts"))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("tsc --noEmit --strict failed: %v\n%s", err, out)
	}
}

func TestGenerate_IdentifierCollisionsCompileCleanly(t *testing.T) {
	collisionYAML := `schemaVersion: fdbase.ontology/v1
namespace: type
objectTypes:
  - id: payload
    displayName: { en: Payload, zh-CN: 载荷 }
    backing:
      kind: native_table
      tableSlug: payloads
    primaryKey: id
    properties:
      - key: id
        type: text
        required: true
      - key: raw
        type: text
        required: true
actionTypes:
  - id: simulate_run
    riskLevel: L1
    parameters:
      - name: target_payload
        type: object_ref
        objectType: payload
        required: true
      - name: dry_run
        type: boolean
        required: true
      - name: raise_on_pending_approval
        type: boolean
        required: false
    effects:
      - kind: mutate_object
        target: target_payload
        patch:
          raw: "simulated"
`
	schema, err := extsdk.ParseOntologyYAML([]byte(collisionYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML: %v", err)
	}

	// 1. Go: package name "type" (Go keyword) and param "dry_run" must not collide!
	goDir := t.TempDir()
	if _, err := osdkgen.Generate(schema, osdkgen.LangGo, goDir, osdkgen.Options{PackageName: "type"}); err != nil {
		t.Fatalf("Generate Go collision: %v", err)
	}
	if err := os.WriteFile(filepath.Join(goDir, "go.mod"), []byte("module example.com/collision\n\ngo 1.22\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	vetCmd := exec.Command("go", "vet", "./...")
	vetCmd.Dir = goDir
	if out, err := vetCmd.CombinedOutput(); err != nil {
		t.Fatalf("go vet collision SDK failed: %v\n%s", err, out)
	}

	// 2. Python: property "raw" and action params "dry_run"/"raise_on_pending_approval" must not collide!
	if pyBin, err := exec.LookPath("python3"); err == nil {
		pyDir := t.TempDir()
		if _, err := osdkgen.Generate(schema, osdkgen.LangPython, pyDir, osdkgen.Options{}); err != nil {
			t.Fatalf("Generate Python collision: %v", err)
		}
		pyCmd := exec.Command(pyBin, "-m", "py_compile", filepath.Join(pyDir, "__init__.py"), filepath.Join(pyDir, "client.py"))
		if out, err := pyCmd.CombinedOutput(); err != nil {
			t.Fatalf("py_compile collision SDK failed: %v\n%s", err, out)
		}
	}

	// 3. TypeScript: compiles strictly without collisions!
	if tscBin, err := exec.LookPath("tsc"); err == nil {
		tsDir := t.TempDir()
		if _, err := osdkgen.Generate(schema, osdkgen.LangTypeScript, tsDir, osdkgen.Options{}); err != nil {
			t.Fatalf("Generate TS collision: %v", err)
		}
		tsCmd := exec.Command(tscBin, "--noEmit", "--strict", "--target", "ES2022", "--module", "ESNext", filepath.Join(tsDir, "index.ts"))
		if out, err := tsCmd.CombinedOutput(); err != nil {
			t.Fatalf("tsc collision SDK failed: %v\n%s", err, out)
		}
	}
}

