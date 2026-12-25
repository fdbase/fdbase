package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const wireProviderOntologyYAML = `
schemaVersion: fdbase.ontology/v1
namespace: operations
description: Industry-neutral wire_provider + polymorphic interface ontology test fixture

interfaces:
  - id: work_record
    displayName: { en: Work Record, zh-CN: 工作记录 }
    properties: [record_key, title, status_category, priority, assignee_id, context_project_uri]

objectTypes:
  - id: tracked_record
    displayName: { en: Tracked Record, zh-CN: 追踪记录 }
    implements: [work_record]
    interfaceMappings:
      work_record:
        record_key: record_key
        title: title
        status_category: status_category
        priority: priority
        assignee_id: assignee_id
        context_project_uri: context_project_uri
    backing:
      kind: wire_provider
      pluginSlug: ext-tracker
      resourceType: work_record
    primaryKey: id
    titleProperty: title
    properties:
      - { key: id, type: text, required: true, unique: true }
      - { key: record_key, type: text, required: true, indexed: true }
      - { key: title, type: text, required: true }
      - { key: status_category, type: single_select, enumValues: ["todo", "in_progress", "blocked", "done"], required: true }
      - { key: priority, type: single_select, enumValues: ["P0", "P1", "P2", "P3"], default: "P2" }
      - { key: assignee_id, type: text, indexed: true }
      - { key: cost_cents, type: currency, sensitivity: confidential }
      - { key: context_project_uri, type: uri }
    policies:
      rowFilter: "principal.role == 'admin' or object.assignee_id == principal.user_id"
      propertyMasks:
        - property: cost_cents
          allowWhen: "principal.role == 'admin' or principal.attrs.department == 'finance'"
          maskValue: null
`

func TestWireProviderOntologyValidation(t *testing.T) {
	schema, err := extsdk.ParseOntologyYAML([]byte(wireProviderOntologyYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML wire_provider failed: %v", err)
	}
	b := schema.ObjectTypes[0].Backing
	if b.Kind != extsdk.BackingKindWireProvider {
		t.Fatalf("expected wire_provider kind, got %q", b.Kind)
	}
	if b.ResolvedPluginSlug() != "ext-tracker" || b.ResolvedResourceType() != "work_record" {
		t.Fatalf("unexpected resolved wire_provider fields: plugin=%q resource=%q", b.ResolvedPluginSlug(), b.ResolvedResourceType())
	}

	// Alias syntax (`plugin` + `resourceKind`) must also validate cleanly.
	aliasYAML := strings.ReplaceAll(wireProviderOntologyYAML, "pluginSlug: ext-tracker", "plugin: ext-tracker")
	aliasYAML = strings.ReplaceAll(aliasYAML, "resourceType: work_record", "resourceKind: work_record")
	aliasSchema, err := extsdk.ParseOntologyYAML([]byte(aliasYAML))
	if err != nil {
		t.Fatalf("ParseOntologyYAML alias wire_provider failed: %v", err)
	}
	if aliasSchema.ObjectTypes[0].Backing.ResolvedPluginSlug() != "ext-tracker" ||
		aliasSchema.ObjectTypes[0].Backing.ResolvedResourceType() != "work_record" {
		t.Fatalf("alias resolution failed: %+v", aliasSchema.ObjectTypes[0].Backing)
	}

	// Negative validation cases.
	badCases := []struct {
		name string
		mut  func(*extsdk.OntologySchema)
	}{
		{
			name: "missing pluginSlug",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing.PluginSlug = ""
				s.ObjectTypes[0].Backing.Plugin = ""
			},
		},
		{
			name: "invalid pluginSlug",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing.PluginSlug = "../evil"
			},
		},
		{
			name: "conflicting pluginSlug and plugin",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing.PluginSlug = "ext-a"
				s.ObjectTypes[0].Backing.Plugin = "ext-b"
			},
		},
		{
			name: "missing resourceType",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing.ResourceType = ""
				s.ObjectTypes[0].Backing.ResourceKind = ""
			},
		},
		{
			name: "conflicting resourceType and resourceKind",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing.ResourceType = "item_a"
				s.ObjectTypes[0].Backing.ResourceKind = "item_b"
			},
		},
		{
			name: "mixing tableSlug on wire_provider",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing.TableSlug = "tbl"
			},
		},
		{
			name: "missing primaryKey on wire_provider",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].PrimaryKey = ""
			},
		},
		{
			name: "wire fields forbidden on native_table",
			mut: func(s *extsdk.OntologySchema) {
				s.ObjectTypes[0].Backing = extsdk.BackingSourceDef{
					Kind:       extsdk.BackingKindNativeTable,
					TableSlug:  "records",
					PluginSlug: "ext-tracker",
				}
			},
		},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			cp, err := extsdk.ParseOntologyYAML([]byte(wireProviderOntologyYAML))
			if err != nil {
				t.Fatalf("baseline parse failed: %v", err)
			}
			tc.mut(cp)
			if err := cp.Validate(); err == nil {
				t.Fatalf("expected validation error for %s, got nil", tc.name)
			}
		})
	}
}

func TestWireOntologyAndCallbackRequestValidation(t *testing.T) {
	// OntologyQueryRequest
	q := extsdk.OntologyQueryRequest{
		SpaceSlug:    "ops",
		Namespace:    "operations",
		ObjectType:   "tracked_record",
		ResourceType: "work_record",
		Filters:      []extsdk.WireOntologyFilter{{Property: "status_category", Op: "eq", Value: "todo"}},
		Sort:         []extsdk.WireOntologySort{{Property: "priority", Desc: false}},
		Limit:        50,
	}
	if err := q.Validate(); err != nil {
		t.Fatalf("valid OntologyQueryRequest rejected: %v", err)
	}
	qBad := q
	qBad.Limit = extsdk.MaxWireOntologyQueryLimit + 1
	if err := qBad.Validate(); err == nil {
		t.Fatal("expected oversized limit to fail validation")
	}

	// OntologyGetRequest
	g := extsdk.OntologyGetRequest{
		SpaceSlug:    "ops",
		Namespace:    "operations",
		ObjectType:   "tracked_record",
		ResourceType: "work_record",
		ObjectID:     "rec-1",
	}
	if err := g.Validate(); err != nil {
		t.Fatalf("valid OntologyGetRequest rejected: %v", err)
	}
	gBad := g
	gBad.ObjectID = ""
	if err := gBad.Validate(); err == nil {
		t.Fatal("expected empty ObjectID to fail validation")
	}

	// OntologyMutateRequest
	m := extsdk.OntologyMutateRequest{
		SpaceSlug:    "ops",
		Namespace:    "operations",
		ObjectType:   "tracked_record",
		ResourceType: "work_record",
		Operation:    extsdk.OntologyMutateUpdate,
		ObjectID:     "rec-1",
		Patch:        map[string]any{"priority": "P1"},
		Principal:    extsdk.Principal{UserID: "u-1"},
	}
	if err := m.Validate(); err != nil {
		t.Fatalf("valid OntologyMutateRequest rejected: %v", err)
	}
	mNoUser := m
	mNoUser.Principal.UserID = ""
	if err := mNoUser.Validate(); err == nil {
		t.Fatal("expected missing principal.user_id to fail ontology.mutate validation")
	}
	mNoPatch := m
	mNoPatch.Patch = nil
	if err := mNoPatch.Validate(); err == nil {
		t.Fatal("expected empty patch on update to fail validation")
	}

	// EventPublishRequest
	ev := extsdk.EventPublishRequest{
		Type: "ext.tracker.item.updated",
		Data: json.RawMessage(`{"id":"1"}`),
	}
	if err := ev.Validate(); err != nil {
		t.Fatalf("valid EventPublishRequest rejected: %v", err)
	}
	bigPayload := make([]byte, extsdk.MaxWireEventPayloadBytes+10)
	for i := range bigPayload {
		bigPayload[i] = 'a'
	}
	evBig := extsdk.EventPublishRequest{
		Type: "ext.tracker.item.updated",
		Data: json.RawMessage(`"` + string(bigPayload) + `"`),
	}
	if err := evBig.Validate(); err == nil {
		t.Fatal("expected >7500B payload to fail EventPublishRequest validation")
	}
	evWildcard := extsdk.EventPublishRequest{Type: "ext.tracker.*"}
	if err := evWildcard.Validate(); err == nil {
		t.Fatal("expected wildcard event type to fail validation")
	}

	// ApprovalCreateRequest
	ac := extsdk.ApprovalCreateRequest{
		SpaceSlug: "ops",
		Kind:      "ext.tracker:delete_item",
		RiskLevel: extsdk.RiskL2,
		Principal: extsdk.Principal{UserID: "u-1"},
	}
	if err := ac.Validate(); err != nil {
		t.Fatalf("valid ApprovalCreateRequest rejected: %v", err)
	}
	acL0 := ac
	acL0.RiskLevel = extsdk.RiskL0
	if err := acL0.Validate(); err == nil {
		t.Fatal("expected RiskL0 to be rejected on approval.create")
	}
	acNoUser := ac
	acNoUser.Principal.UserID = ""
	if err := acNoUser.Validate(); err == nil {
		t.Fatal("expected missing user_id to fail approval.create validation")
	}

	// SpaceLifecycleEvent
	sl := extsdk.SpaceLifecycleEvent{
		Action:  extsdk.SpaceLifecycleDeleted,
		SpaceID: "sp-1",
	}
	if err := sl.Validate(); err != nil {
		t.Fatalf("valid SpaceLifecycleEvent rejected: %v", err)
	}
	if err := (extsdk.SpaceLifecycleEvent{Action: "space.hacked", SpaceID: "sp-1"}).Validate(); err == nil {
		t.Fatal("expected invalid space.lifecycle action to fail validation")
	}
}
