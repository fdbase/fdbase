package fitoutwire_test

import (
	"context"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/fitoutwire"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestMaterializer_MaterializesOntologyIdempotently_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)

	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	ontSvc := ontology.NewService(ontology.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		EventBus:   tk.EventBus,
	})
	sp := tk.CreateSpace(t, "fitout-ont-test", "Fitout Ontology Space")

	mat := fitoutwire.NewMaterializer(fitoutwire.Deps{
		Store:       tk.Store,
		Ontology:    ontSvc,
		Container:   tk.Container,
		ExtRegistry: tk.ExtRegistry,
	})

	ontV1 := []byte(`schemaVersion: fdbase.ontology/v1
namespace: fitout_demo
objectTypes:
  - id: quote
    displayName:
      en: Quote
    primaryKey: quote_no
    backing:
      kind: native_table
      tableSlug: quotes
    properties:
      - key: quote_no
        type: text
`)
	ontV2 := []byte(`schemaVersion: fdbase.ontology/v1
namespace: fitout_demo
objectTypes:
  - id: quote
    displayName:
      en: Quote v2
    primaryKey: quote_no
    backing:
      kind: native_table
      tableSlug: quotes
    properties:
      - key: quote_no
        type: text
      - key: total_usd
        type: number
`)

	req := fitout.MaterializeRequest{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "demo-ont-pack",
		Version: "1.0.0",
		Actor:   tk.Owner.User.ID,
		Spec: fitout.Spec{
			SchemaVersion: fitout.SpecSchemaVersion,
			Slug:          "demo-ont-pack",
			Version:       "1.0.0",
			Ontology:      "ontology.yaml",
		},
		Files: map[string][]byte{
			"ontology.yaml": ontV1,
		},
	}

	// 1. First materialization deploys ontology namespace v1.
	if _, err := mat.Materialize(ctx, req); err != nil {
		t.Fatalf("Materialize v1: %v", err)
	}
	rec1, err := ontSvc.GetSchema(ctx, sp.ID, "fitout_demo")
	if err != nil {
		t.Fatalf("GetSchema after v1: %v", err)
	}
	if rec1.Version != 1 || len(rec1.Effective.ObjectTypes) != 1 {
		t.Fatalf("unexpected ontology v1 record: version=%d objs=%d", rec1.Version, len(rec1.Effective.ObjectTypes))
	}

	// 2. Re-running with identical ontology.yaml is strictly idempotent (version stays 1).
	if _, err := mat.Materialize(ctx, req); err != nil {
		t.Fatalf("Materialize idempotent repeat: %v", err)
	}
	recRepeat, err := ontSvc.GetSchema(ctx, sp.ID, "fitout_demo")
	if err != nil {
		t.Fatalf("GetSchema after repeat: %v", err)
	}
	if recRepeat.Version != 1 {
		t.Fatalf("expected idempotent materialization to keep version 1, got %d", recRepeat.Version)
	}

	// 3. Upgrading ontology.yaml deploys version 2 with new property.
	req.Version = "1.1.0"
	req.Spec.Version = "1.1.0"
	req.Files["ontology.yaml"] = ontV2
	if _, err := mat.Materialize(ctx, req); err != nil {
		t.Fatalf("Materialize v2: %v", err)
	}
	rec2, err := ontSvc.GetSchema(ctx, sp.ID, "fitout_demo")
	if err != nil {
		t.Fatalf("GetSchema after v2: %v", err)
	}
	if rec2.Version != 2 || len(rec2.Effective.ObjectTypes[0].Properties) != 2 {
		t.Fatalf("expected upgraded ontology v2 with 2 properties, got version=%d props=%d", rec2.Version, len(rec2.Effective.ObjectTypes[0].Properties))
	}
}
