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

const testGoldWireProviderOntologyYAML = `
schemaVersion: fdbase.ontology/v1
namespace: service_desk
description: Industry-neutral wire_provider + polymorphic interface Gold certification fixture

interfaces:
  - id: work_item
    displayName: { en: Work Item, zh-CN: 工作项 }
    properties: [item_key, title, status_category, priority, assignee_id]

objectTypes:
  - id: desk_ticket
    displayName: { en: Service Ticket, zh-CN: 服务工单 }
    implements: [work_item]
    interfaceMappings:
      work_item:
        item_key: ticket_key
        title: title
        status_category: status_category
        priority: priority
        assignee_id: assignee_id
    backing:
      kind: wire_provider
      pluginSlug: ext-servicedesk
      resourceType: ticket
    primaryKey: id
    titleProperty: title
    properties:
      - { key: id, displayName: { en: ID, zh-CN: 主键 }, type: text, required: true, unique: true }
      - { key: ticket_key, displayName: { en: Key, zh-CN: 编号 }, type: text, required: true, indexed: true }
      - { key: title, displayName: { en: Title, zh-CN: 标题 }, type: text, required: true }
      - { key: status_category, displayName: { en: Status, zh-CN: 状态 }, type: single_select, enumValues: ["todo", "in_progress", "blocked", "done"], required: true }
      - { key: priority, displayName: { en: Priority, zh-CN: 优先级 }, type: single_select, enumValues: ["P0", "P1", "P2", "P3"], default: "P2" }
      - { key: assignee_id, displayName: { en: Assignee, zh-CN: 负责人 }, type: text, indexed: true }
      - { key: internal_cost_cents, displayName: { en: Cost, zh-CN: 内部成本 }, type: currency, sensitivity: confidential }
    policies:
      rowFilter: "principal.role == 'admin' or object.assignee_id == principal.user_id"
      propertyMasks:
        - property: internal_cost_cents
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
          maskValue: null

actionTypes:
  - id: escalate_ticket
    displayName: { en: Escalate Ticket, zh-CN: 升级工单 }
    riskLevel: L2
    parameters:
      - { name: ticket, type: object_ref, objectType: desk_ticket, required: true }
      - { name: new_priority, type: text, required: true }
    validations:
      - { expr: "params.new_priority in ['P0', 'P1', 'P2', 'P3']", message: "Invalid priority" }
    hitl:
      requireApprovalWhen: "params.new_priority == 'P0'"
      approverRoles: [ops_lead]
    effects:
      - kind: mutate_object
        target: ticket
        patch: { priority: "${params.new_priority}" }
`

func TestConformanceOntologyWireProviderGoldAndFail(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "servicedesk.ontology.yaml")
	if err := os.WriteFile(p, []byte(testGoldWireProviderOntologyYAML), 0o600); err != nil {
		t.Fatalf("write wire_provider ontology: %v", err)
	}

	var out, errBuf bytes.Buffer
	code := run(context.Background(), []string{"ontology", p, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("expected exitPass for wire_provider Gold ontology, got %d (out=%s err=%s)", code, out.String(), errBuf.String())
	}
	var rep Report
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("decode report: %v", err)
	}
	if !rep.Passed || rep.Certification != TierGold {
		t.Fatalf("expected Gold certification for wire_provider ontology, got passed=%v cert=%s checks=%+v", rep.Passed, rep.Certification, rep.Checks)
	}
	foundWPCheck := false
	for _, c := range rep.Checks {
		if c.ID == "ontology.wire_provider_contract" && c.Status == StatusPass {
			foundWPCheck = true
		}
	}
	if !foundWPCheck {
		t.Fatalf("expected ontology.wire_provider_contract PASS check, got %+v", rep.Checks)
	}

	// Negative case: wire_provider missing pluginSlug must fail conformance.
	badPath := filepath.Join(dir, "bad_wp.ontology.yaml")
	badYAML := strings.ReplaceAll(testGoldWireProviderOntologyYAML, "pluginSlug: ext-servicedesk", "")
	if err := os.WriteFile(badPath, []byte(badYAML), 0o600); err != nil {
		t.Fatalf("write bad ontology: %v", err)
	}
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"ontology", badPath, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code == exitPass {
		t.Fatalf("expected failure for wire_provider missing pluginSlug, got pass: %s", out.String())
	}
}
