package tables

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/storage"
)

func TestCreateTable_OrgTenantIsolationOnSpaceLookup(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_TEST_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 tables tenant isolation test")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	orgA := uuid.NewString()
	orgB := uuid.NewString()
	spaceA := uuid.NewString()
	spaceB := uuid.NewString()
	sharedSlug := "shared-" + orgA[:8]

	for _, o := range []struct{ id, slug string }{{orgA, "org-a-" + orgA[:8]}, {orgB, "org-b-" + orgB[:8]}} {
		if _, err := pool.Exec(ctx, `INSERT INTO organizations (id, slug, name) VALUES ($1::uuid, $2, $2)`, o.id, o.slug); err != nil {
			t.Fatalf("seed org %s: %v", o.slug, err)
		}
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM organizations WHERE id IN ($1::uuid, $2::uuid)`, orgA, orgB)
	})

	for _, sp := range []struct{ id, org string }{{spaceA, orgA}, {spaceB, orgB}} {
		if _, err := pool.Exec(ctx, `INSERT INTO spaces (id, org_id, kind, slug, name, mount_path) VALUES ($1::uuid, $2::uuid, 'department', $3, 'Shared', $4)`, sp.id, sp.org, sharedSlug, "spaces/"+sp.id); err != nil {
			t.Fatalf("seed space: %v", err)
		}
	}

	store := NewStore(pool)

	// Creating table in orgB by shared spaceSlug MUST bind to spaceB (not orgA's spaceA).
	tblB, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:     orgB,
		SpaceSlug: sharedSlug,
		Slug:      "orders-" + orgB[:8],
		Name:      "Org B Orders",
	})
	if err != nil {
		t.Fatalf("CreateTable for orgB by shared slug: %v", err)
	}
	if tblB.Table.OrgID != orgB || tblB.Table.SpaceID != spaceB {
		t.Fatalf("cross-org space resolution leak! got org=%s space=%s, want org=%s space=%s", tblB.Table.OrgID, tblB.Table.SpaceID, orgB, spaceB)
	}

	// Creating table in orgA passing orgB's spaceID MUST fail with ErrNotFound (cross-org rejection).
	if _, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   orgA,
		SpaceID: spaceB,
		Slug:    "cross-org-attempt",
		Name:    "Cross Org",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for cross-org spaceID, got %v", err)
	}
}
