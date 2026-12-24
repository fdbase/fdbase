package packs_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestOntologyTradeStarter_GoldFitoutAndOntologyContracts(t *testing.T) {
	packDir := "ontology-trade-starter"

	// 1. Validate ManifestV2.
	extRaw, err := os.ReadFile(filepath.Join(packDir, "fdbase-extension.json"))
	if err != nil {
		t.Fatalf("read fdbase-extension.json: %v", err)
	}
	mV2, err := extsdk.ParseManifestV2(extRaw)
	if err != nil {
		t.Fatalf("ParseManifestV2: %v", err)
	}
	if mV2.Slug != "ontology-trade-starter" || mV2.Runtime.Tier != extsdk.TierDeclarative {
		t.Fatalf("unexpected ManifestV2 slug/tier: %+v", mV2)
	}
	if mV2.Storage == nil || mV2.Storage.PGIsolation != extsdk.IsolationAppSchema || mV2.Storage.SchemaName != "app_ontology_trade_starter" {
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
	if files < 8 || blocks < 1 || skills < 1 {
		t.Fatalf("unexpected archive counts: files=%d blocks=%d skills=%d", files, blocks, skills)
	}

	// 3. Validate ontology.yaml via extsdk.ParseOntologyYAML (all 3 backing kinds, links, OSP/PSP, HITL).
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
