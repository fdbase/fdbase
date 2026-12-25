package osdkgen_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/osdkgen"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const testPolymorphicOntologyYAML = `schemaVersion: fdbase.ontology/v1
namespace: delivery_ops
description: Polymorphic Interface + wire_provider OSDK codegen verification
interfaces:
  - id: work_item
    displayName: { en: Work Item, zh-CN: 工作项 }
    properties: [item_key, title, status_category, priority]
objectTypes:
  - id: native_task
    displayName: { en: Native Task, zh-CN: 原生任务 }
    implements: [work_item]
    interfaceMappings:
      work_item:
        item_key: fld_key
        title: fld_title
        status_category: fld_status
        priority: fld_priority
    backing: { kind: native_table, tableSlug: ops_tasks }
    primaryKey: fld_id
    titleProperty: fld_title
    properties:
      - { key: fld_id, type: text, required: true }
      - { key: fld_key, type: text, required: true }
      - { key: fld_title, type: text, required: true }
      - { key: fld_status, type: text, required: true }
      - { key: fld_priority, type: text }
  - id: wire_ticket
    displayName: { en: Wire Ticket, zh-CN: 外置工单 }
    implements: [work_item]
    backing: { kind: wire_provider, pluginSlug: ext-tracker, resourceType: ticket }
    primaryKey: id
    titleProperty: title
    properties:
      - { key: id, type: text, required: true }
      - { key: item_key, type: text, required: true }
      - { key: title, type: text, required: true }
      - { key: status_category, type: text, required: true }
      - { key: priority, type: text }
`

func TestOSDKPolymorphicInterfaceCodegenGoTSPython(t *testing.T) {
	schema, err := extsdk.ParseOntologyYAML([]byte(testPolymorphicOntologyYAML))
	if err != nil {
		t.Fatalf("parse polymorphic schema: %v", err)
	}

	// 1. TypeScript assertions.
	tsFiles, err := osdkgen.GenerateFiles(schema, osdkgen.LangTypeScript, osdkgen.Options{})
	if err != nil {
		t.Fatalf("GenerateFiles TS: %v", err)
	}
	tsCode := string(tsFiles["index.ts"])
	for _, want := range []string{
		"export class InterfaceQueryBuilder<",
		"export interface WorkItem extends Record<string, unknown>",
		"export type WorkItemFilter = Partial<{",
		"export interface DeliveryOpsInterfacesClient",
		"readonly workItem: InterfaceQueryBuilder<WorkItem, WorkItemFilter>;",
		"readonly interfaces: DeliveryOpsInterfacesClient;",
		`"/interfaces/" +`,
	} {
		if !strings.Contains(tsCode, want) {
			t.Errorf("TypeScript OSDK missing %q", want)
		}
	}

	// 2. Python assertions + syntax compile check.
	pyFiles, err := osdkgen.GenerateFiles(schema, osdkgen.LangPython, osdkgen.Options{})
	if err != nil {
		t.Fatalf("GenerateFiles Python: %v", err)
	}
	pyCode := string(pyFiles["client.py"])
	pyInit := string(pyFiles["__init__.py"])
	for _, want := range []string{
		"class InterfaceQueryBuilder(Generic[T]):",
		"class WorkItem:",
		"class InterfacesNamespace:",
		"self.interfaces = InterfacesNamespace(self._http, self.namespace)",
		"/interfaces/{iface}/query",
	} {
		if !strings.Contains(pyCode, want) {
			t.Errorf("Python OSDK client.py missing %q", want)
		}
	}
	if !strings.Contains(pyInit, `"WorkItem"`) || !strings.Contains(pyInit, `"InterfaceQueryBuilder"`) {
		t.Errorf("Python __init__.py missing WorkItem / InterfaceQueryBuilder exports:\n%s", pyInit)
	}
	if pyBin, err := exec.LookPath("python3"); err == nil {
		tmpPy := t.TempDir()
		pkgDir := filepath.Join(tmpPy, "delivery_ops_sdk")
		if _, err := osdkgen.Generate(schema, osdkgen.LangPython, pkgDir, osdkgen.Options{}); err != nil {
			t.Fatalf("Generate Python: %v", err)
		}
		pyTest := `
import json
from delivery_ops_sdk import FDBaseClient, WorkItem

calls = []
def mock_transport(method, url, headers, body, timeout):
    calls.append((method, url, json.loads(body.decode("utf-8"))))
    return 200, json.dumps({
        "items": [
            {"id": "1", "object_type": "native_task", "properties": {"item_key": "OPS-1", "title": "Native task", "status_category": "todo", "priority": "P1"}},
            {"id": "2", "object_type": "wire_ticket", "properties": {"item_key": "TRK-2", "title": "Wire ticket", "status_category": "todo", "priority": "P0"}},
        ]
    }).encode("utf-8")

client = FDBaseClient("https://api.example.test", token="tok", space_slug="ops", transport=mock_transport)
items = client.interfaces.work_item.where(status_category="todo").limit(10).list()
assert len(items) == 2, items
assert isinstance(items[0], WorkItem) and items[0].item_key == "OPS-1"
assert isinstance(items[1], WorkItem) and items[1].item_key == "TRK-2"
assert calls[0][0] == "POST" and calls[0][1].endswith("/api/v1/ontology/spaces/ops/namespaces/delivery_ops/interfaces/work_item/query"), calls[0]
assert calls[0][2]["filters"] == [{"property": "status_category", "op": "eq", "value": "todo"}]
`
		cmd := exec.Command(pyBin, "-c", pyTest)
		cmd.Env = append(os.Environ(), "PYTHONPATH="+tmpPy)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Python OSDK interface runtime test failed: %v\n%s", err, string(out))
		}
	}

	// 3. Go assertions + live compile & test against mock HTTP server!
	tmpGo := t.TempDir()
	if _, err := osdkgen.Generate(schema, osdkgen.LangGo, tmpGo, osdkgen.Options{PackageName: "deliveryopssdk"}); err != nil {
		t.Fatalf("Generate Go: %v", err)
	}
	goMod := "module example.com/deliveryopssdk\n\ngo 1.24\n"
	if err := os.WriteFile(filepath.Join(tmpGo, "go.mod"), []byte(goMod), 0o600); err != nil {
		t.Fatalf("write go.mod: %v", err)
	}
	goRuntimeTest := `package deliveryopssdk_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	sdk "example.com/deliveryopssdk"
)

func TestInterfacesQuery(t *testing.T) {
	var gotPath string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []map[string]any{
				{"id": "1", "object_type": "native_task", "properties": map[string]any{"item_key": "OPS-1", "title": "Native", "status_category": "blocked", "priority": "P1"}},
				{"id": "2", "object_type": "wire_ticket", "properties": map[string]any{"item_key": "TRK-2", "title": "Wire", "status_category": "blocked", "priority": "P0"}},
			},
		})
	}))
	defer srv.Close()

	cli := sdk.NewClient(srv.URL, "secret", sdk.WithSpaceSlug("ops"))
	items, err := cli.Interfaces().WorkItem().Where("status_category", "blocked").Limit(10).List(context.Background())
	if err != nil {
		t.Fatalf("Interfaces().WorkItem().List failed: %v", err)
	}
	if gotPath != "/api/v1/ontology/spaces/ops/namespaces/delivery_ops/interfaces/work_item/query" {
		t.Fatalf("unexpected path: %q", gotPath)
	}
	if len(items) != 2 || items[0].ItemKey != "OPS-1" || items[1].ItemKey != "TRK-2" {
		t.Fatalf("unexpected items: %+v", items)
	}
}
`
	if err := os.WriteFile(filepath.Join(tmpGo, "interfaces_test.go"), []byte(goRuntimeTest), 0o600); err != nil {
		t.Fatalf("write interfaces_test.go: %v", err)
	}
	cmd := exec.Command("go", "test", "-v", "./...")
	cmd.Dir = tmpGo
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generated Go OSDK interface test failed: %v\n%s", err, string(out))
	}

	// Sanity check unused import reference.
	_ = httptest.NewServer
	_ = http.MethodPost
	_ = json.Marshal
}
