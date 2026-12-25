package samples

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	modrefinery "github.com/fdbase/fdbase/server/internal/modules/refinery"
	modsamples "github.com/fdbase/fdbase/server/internal/modules/samples"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func setupSamplesHandlerWithTestKernel(t *testing.T, withRefinery bool) (*testkernel.TestKernel, *Handler) {
	t.Helper()

	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	var refinerySvc *modrefinery.RefineryService
	if withRefinery {
		refinerySvc, err = modrefinery.NewRefineryService(modrefinery.RefineryConfig{
			DataDir:  tk.DataDir,
			VFS:      vfs,
			EventBus: tk.EventBus,
		})
		if err != nil {
			t.Fatalf("refinery.NewRefineryService: %v", err)
		}
		t.Cleanup(func() { _ = refinerySvc.Close() })
	}

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Approvals = tk.Approvals
	h.Tables = apibridge.NewTables(tables.NewStore(tk.Pool))
	h.KBVFS = apibridge.NewKBVFS(vfs)
	if refinerySvc != nil {
		h.KBRefinery = refinerySvc
	}

	return tk, h
}

func TestHandlerPublicRoutesAndRegisterRaw(t *testing.T) {
	h := &Handler{}
	pub := h.PublicRoutes()
	if len(pub) != 1 || pub[0].Method != http.MethodGet || pub[0].Path != "/api/v1/samples" {
		t.Fatalf("unexpected PublicRoutes: %+v", pub)
	}
	// RegisterRaw is a safe no-op.
	h.RegisterRaw(nil, nil)
}

func TestSamplesHTTP_ListPublicAndInstallLifecycle(t *testing.T) {
	tk, h := setupSamplesHandlerWithTestKernel(t, true)

	// 1. GET /api/v1/samples is publicly accessible without credentials.
	resp, raw := tk.DoRequest(t, http.MethodGet, "/api/v1/samples", nil, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/samples unauthenticated expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var listResp struct {
		Items []modsamples.SampleKitInfo `json:"items"`
	}
	if err := json.Unmarshal(raw, &listResp); err != nil {
		t.Fatalf("unmarshal list response: %v", err)
	}
	if len(listResp.Items) < 2 || listResp.Items[0].ID != modsamples.KitTradeQuoteBilingual {
		t.Fatalf("unexpected sample kits list: %+v", listResp.Items)
	}

	sp := tk.CreateSpace(t, "trade-demo", "Trade Demo Space")

	// 2. Unauthenticated POST install must return 401.
	resp, raw = tk.DoRequest(t, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated install expected 401, got %d: %s", resp.StatusCode, raw)
	}

	// 3. RBAC enforcement: non-member (403), read-only member (403), write member (200).
	member := tk.CreateUser(t, "smp_member", "smp_member@example.com", "Passw0rd!123", "member")
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member install expected 403, got %d: %s", resp.StatusCode, raw)
	}
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, "read")
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("read-only member install expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 4. Non-existent space -> 404; unknown kit -> 404.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/no-such-space/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing space install expected 404, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/non-existent-kit/install", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown kit install expected 404, got %d: %s", resp.StatusCode, raw)
	}

	// 5. First install of flagship trade-quote-bilingual with KBRefinery wired.
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, "write")
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first trade-quote install expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var out1 struct {
		Installed          bool     `json:"installed"`
		AlreadyInstalled   bool     `json:"already_installed"`
		KitID              string   `json:"kit_id"`
		SpaceID            string   `json:"space_id"`
		SpaceSlug          string   `json:"space_slug"`
		TablesCreated      int      `json:"tables_created"`
		FilesCreated       int      `json:"files_created"`
		ApprovalsCreated   int      `json:"approvals_created"`
		FilesWritten       []string `json:"files_written"`
		TableID            string   `json:"table_id"`
		TableSlug          string   `json:"table_slug"`
		RecordsSeeded      int      `json:"records_seeded"`
		ApprovalID         string   `json:"approval_id"`
		LowMarginHighlight bool     `json:"low_margin_highlight"`
	}
	if err := json.Unmarshal(raw, &out1); err != nil {
		t.Fatalf("unmarshal install output: %v", err)
	}
	if !out1.Installed || out1.AlreadyInstalled ||
		out1.KitID != modsamples.KitTradeQuoteBilingual ||
		out1.SpaceID != sp.ID || out1.SpaceSlug != sp.Slug ||
		out1.TablesCreated != 1 || out1.ApprovalsCreated != 1 || out1.FilesCreated != 3 ||
		len(out1.FilesWritten) != 3 || out1.TableID == "" || out1.TableSlug != modsamples.TradeQuotesTableSlug ||
		out1.RecordsSeeded != 4 || out1.ApprovalID == "" || !out1.LowMarginHighlight {
		t.Fatalf("unexpected first trade-quote install response: %+v", out1)
	}

	// 6. Idempotent second install of trade-quote-bilingual.
	resp, raw = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("second trade-quote install expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var out2 = out1
	out2 = struct {
		Installed          bool     `json:"installed"`
		AlreadyInstalled   bool     `json:"already_installed"`
		KitID              string   `json:"kit_id"`
		SpaceID            string   `json:"space_id"`
		SpaceSlug          string   `json:"space_slug"`
		TablesCreated      int      `json:"tables_created"`
		FilesCreated       int      `json:"files_created"`
		ApprovalsCreated   int      `json:"approvals_created"`
		FilesWritten       []string `json:"files_written"`
		TableID            string   `json:"table_id"`
		TableSlug          string   `json:"table_slug"`
		RecordsSeeded      int      `json:"records_seeded"`
		ApprovalID         string   `json:"approval_id"`
		LowMarginHighlight bool     `json:"low_margin_highlight"`
	}{}
	if err := json.Unmarshal(raw, &out2); err != nil {
		t.Fatalf("unmarshal second install output: %v", err)
	}
	if !out2.Installed || !out2.AlreadyInstalled || out2.TablesCreated != 0 || out2.ApprovalsCreated != 0 ||
		out2.TableID != out1.TableID || out2.ApprovalID != out1.ApprovalID {
		t.Fatalf("unexpected idempotent reinstall response: out1=%+v out2=%+v", out1, out2)
	}

	// 7. Install sales-crm-starter with KBRefinery == nil (covers nil refinery branch).
	h.KBRefinery = nil
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitSalesCRMStarter+"/install", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first sales-crm install expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var crmOut1 struct {
		Installed          bool   `json:"installed"`
		AlreadyInstalled   bool   `json:"already_installed"`
		KitID              string `json:"kit_id"`
		TablesCreated      int    `json:"tables_created"`
		ApprovalsCreated   int    `json:"approvals_created"`
		TableID            string `json:"table_id"`
		TableSlug          string `json:"table_slug"`
		RecordsSeeded      int    `json:"records_seeded"`
		ApprovalID         string `json:"approval_id"`
		LowMarginHighlight bool   `json:"low_margin_highlight"`
	}
	if err := json.Unmarshal(raw, &crmOut1); err != nil {
		t.Fatalf("unmarshal crm output: %v", err)
	}
	if !crmOut1.Installed || crmOut1.AlreadyInstalled || crmOut1.KitID != modsamples.KitSalesCRMStarter ||
		crmOut1.TablesCreated != 1 || crmOut1.ApprovalsCreated != 1 ||
		crmOut1.TableSlug != modsamples.SalesOpportunitiesTableSlug || crmOut1.RecordsSeeded != 4 || crmOut1.LowMarginHighlight {
		t.Fatalf("unexpected sales-crm first install: %+v", crmOut1)
	}

	// Second install of sales-crm-starter is idempotent.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitSalesCRMStarter+"/install", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("second sales-crm install expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var crmOut2 struct {
		AlreadyInstalled bool   `json:"already_installed"`
		TableID          string `json:"table_id"`
		ApprovalID       string `json:"approval_id"`
	}
	if err := json.Unmarshal(raw, &crmOut2); err != nil {
		t.Fatalf("unmarshal crm second output: %v", err)
	}
	if !crmOut2.AlreadyInstalled || crmOut2.TableID != crmOut1.TableID || crmOut2.ApprovalID != crmOut1.ApprovalID {
		t.Fatalf("expected idempotent sales-crm reinstall: out1=%+v out2=%+v", crmOut1, crmOut2)
	}
}

func TestSamplesHTTP_NilDependenciesReturn503(t *testing.T) {
	tk, h := setupSamplesHandlerWithTestKernel(t, false)
	sp := tk.CreateSpace(t, "nil-deps-sp", "Nil Deps Space")

	origStore, origVFS, origTables, origApprovals := h.Store, h.KBVFS, h.Tables, h.Approvals

	cases := []struct {
		name   string
		mutate func()
	}{
		{"nil_kb_vfs", func() { h.KBVFS = nil }},
		{"nil_tables", func() { h.Tables = nil }},
		{"nil_approvals", func() { h.Approvals = nil }},
		{"nil_store", func() { h.Store = nil }},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h.Store, h.KBVFS, h.Tables, h.Approvals = origStore, origVFS, origTables, origApprovals
			tc.mutate()
			resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/samples/"+modsamples.KitTradeQuoteBilingual+"/install", nil)
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("%s expected 503, got %d: %s", tc.name, resp.StatusCode, raw)
			}
			if !strings.Contains(string(raw), "DATABASE_REQUIRED") {
				t.Fatalf("%s expected DATABASE_REQUIRED code, got %s", tc.name, raw)
			}
		})
	}
}

func TestAdapters_FileWriterAndTableSeederEdgeCases(t *testing.T) {
	tk, h := setupSamplesHandlerWithTestKernel(t, false)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "adapter-edge", "Adapter Edge Space")

	// 1. kbSampleFileWriter error on non-existent space
	fw := &kbSampleFileWriter{vfs: h.KBVFS, refinery: nil}
	if _, err := fw.WriteAndIndexFile(ctx, modsamples.FileWriteInput{
		SpaceSlug: "does-not-exist",
		RelPath:   "notes/a.md",
		MimeType:  "text/markdown",
		Content:   []byte("hello"),
		ActorID:   tk.Owner.User.ID,
	}); err == nil {
		t.Fatal("expected VFS WriteFile error for unknown space")
	}

	// 2. pgSampleTableSeeder edge cases:
	//    - empty SpaceID falls back to SpaceSlug
	//    - empty ActorID falls back to "sample_kit_installer"
	//    - CellSources with source_uri fallback, int page, float64 page, file_id, anchor, confidence
	ts := &pgSampleTableSeeder{store: h.Tables}
	seedRes, err := ts.EnsureSampleTable(ctx, modsamples.TableSeedInput{
		OrgID:       tk.Org.ID,
		SpaceID:     "", // exercises SpaceSlug fallback
		SpaceSlug:   sp.Slug,
		Slug:        "edge_quotes",
		Name:        "Edge Quotes",
		Description: "Testing seeder edge cases",
		ActorID:     "", // exercises sample_kit_installer fallback
		Fields: []modsamples.FieldSpec{
			{FieldKey: "sku", Name: "SKU", Type: "text", Position: 1},
			{FieldKey: "price", Name: "Price", Type: "number", Position: 2},
		},
		Records: []modsamples.RecordSpec{
			{
				Data: map[string]any{"sku": "SKU-1", "price": 100.0},
				CellSources: map[string]map[string]any{
					"sku": {
						"source_uri": "fdb://" + sp.Slug + "/vfs/file/f1#page=1",
						"file_id":    "f1",
						"anchor":     "page=1",
						"page":       int(1),
						"confidence": 0.95,
					},
					"price": {
						"uri":        "fdb://" + sp.Slug + "/vfs/file/f2#page=2",
						"page":       float64(2),
						"confidence": 0.88,
					},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("EnsureSampleTable edge case failed: %v", err)
	}
	if !seedRes.Created || seedRes.TableID == "" || seedRes.RecordsSeeded != 1 || seedRes.FirstRecordID == "" {
		t.Fatalf("unexpected TableSeedResult: %+v", seedRes)
	}

	// Second call with empty SpaceID hits existing table via SpaceSlug lookup.
	seedRes2, err := ts.EnsureSampleTable(ctx, modsamples.TableSeedInput{
		SpaceSlug: sp.Slug,
		Slug:      "edge_quotes",
	})
	if err != nil || seedRes2.Created || seedRes2.TableID != seedRes.TableID {
		t.Fatalf("expected idempotent existing table by SpaceSlug: res1=%+v res2=%+v err=%v", seedRes, seedRes2, err)
	}

	// Non-NotFound error from GetTableBySlug (canceled context) propagates cleanly.
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := ts.EnsureSampleTable(cCtx, modsamples.TableSeedInput{
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Slug:      "another_table",
	}); err == nil {
		t.Fatal("expected error from canceled GetTableBySlug")
	}

	// Error from CreateTable (invalid slug) propagates cleanly.
	if _, err := ts.EnsureSampleTable(ctx, modsamples.TableSeedInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Slug:      "INVALID SLUG !!!",
		Name:      "Bad",
	}); err == nil {
		t.Fatal("expected CreateTable error for invalid slug")
	}
}
