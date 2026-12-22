package samples

import (
	"context"
	"testing"
)

func TestSalesCRMStarterCatalogAndInstall(t *testing.T) {
	kits := ListKits()
	if len(kits) < 2 {
		t.Fatalf("expected at least 2 sample kits, got %d", len(kits))
	}
	crm, ok := GetKit(KitSalesCRMStarter)
	if !ok {
		t.Fatalf("expected %q to be registered in GetKit", KitSalesCRMStarter)
	}
	if crm.RequiresAPIKey {
		t.Fatalf("expected %q to be zero-key", KitSalesCRMStarter)
	}
	if len(crm.Includes.Tables) != 1 || crm.Includes.Tables[0] != SalesOpportunitiesTableSlug {
		t.Fatalf("unexpected tables in CRM kit: %+v", crm.Includes.Tables)
	}

	fw := newMemFileWriter()
	ts := newMemTableSeeder()
	as := newMemApprovalSeeder()

	deps := Dependencies{Files: fw, Tables: ts, Approvals: as}
	in := InstallInput{
		OrgID:     "00000000-0000-0000-0000-000000000001",
		SpaceID:   "00000000-0000-0000-0000-000000000002",
		SpaceSlug: "org-all",
		ActorID:   "00000000-0000-0000-0000-000000000003",
	}

	res1, err := InstallKit(context.Background(), KitSalesCRMStarter, deps, in)
	if err != nil {
		t.Fatalf("InstallKit sales-crm-starter failed: %v", err)
	}
	if res1.AlreadyInstalled {
		t.Fatalf("expected AlreadyInstalled=false on first install")
	}
	if res1.TableSlug != SalesOpportunitiesTableSlug || res1.RecordsSeeded != 4 || res1.ApprovalID == "" {
		t.Fatalf("unexpected first install result: %+v", res1)
	}
	if len(res1.FilesWritten) != 3 {
		t.Fatalf("expected 3 files written, got %v", res1.FilesWritten)
	}

	// Second install must be idempotent.
	res2, err := InstallKit(context.Background(), KitSalesCRMStarter, deps, in)
	if err != nil {
		t.Fatalf("second InstallKit sales-crm-starter failed: %v", err)
	}
	if !res2.AlreadyInstalled {
		t.Fatalf("expected AlreadyInstalled=true on second install")
	}
	if res2.TableID != res1.TableID || res2.ApprovalID != res1.ApprovalID {
		t.Fatalf("expected idempotent table/approval IDs, got %+v vs %+v", res2, res1)
	}
}
