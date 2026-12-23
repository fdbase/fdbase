package samples

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type memFileWriter struct {
	files map[string]FileWriteInput
	ids   map[string]string
	calls int
}

func newMemFileWriter() *memFileWriter {
	return &memFileWriter{
		files: make(map[string]FileWriteInput),
		ids:   make(map[string]string),
	}
}

func (m *memFileWriter) WriteAndIndexFile(_ context.Context, in FileWriteInput) (FileWriteResult, error) {
	m.calls++
	key := in.SpaceSlug + ":" + in.RelPath
	_, existed := m.files[key]
	m.files[key] = in
	id, ok := m.ids[key]
	if !ok {
		id = uuid.NewString()
		m.ids[key] = id
	}
	sum := sha256.Sum256(in.Content)
	return FileWriteResult{
		FileID:    id,
		RelPath:   in.RelPath,
		SourceURI: "fdb://" + in.SpaceSlug + "/vfs/file/" + id,
		SHA256:    hex.EncodeToString(sum[:]),
		Skipped:   existed,
	}, nil
}

type memTableSeeder struct {
	tables   map[string]TableSeedInput
	tableIDs map[string]string
	rowIDs   map[string]string
}

func newMemTableSeeder() *memTableSeeder {
	return &memTableSeeder{
		tables:   make(map[string]TableSeedInput),
		tableIDs: make(map[string]string),
		rowIDs:   make(map[string]string),
	}
}

func (m *memTableSeeder) EnsureSampleTable(_ context.Context, in TableSeedInput) (TableSeedResult, error) {
	key := in.SpaceSlug + ":" + in.Slug
	if id, exists := m.tableIDs[key]; exists {
		return TableSeedResult{
			TableID:        id,
			Slug:           in.Slug,
			Created:        false,
			RecordsSeeded:  0,
			FirstRecordID:  m.rowIDs[key],
			LowMarginRowID: m.rowIDs[key],
		}, nil
	}
	tableID := uuid.NewString()
	rowID := uuid.NewString()
	m.tables[key] = in
	m.tableIDs[key] = tableID
	m.rowIDs[key] = rowID
	return TableSeedResult{
		TableID:        tableID,
		Slug:           in.Slug,
		Created:        true,
		RecordsSeeded:  len(in.Records),
		FirstRecordID:  rowID,
		LowMarginRowID: rowID,
	}, nil
}

type memApprovalSeeder struct {
	byKey map[string]ApprovalSeedInput
	ids   map[string]string
}

func newMemApprovalSeeder() *memApprovalSeeder {
	return &memApprovalSeeder{
		byKey: make(map[string]ApprovalSeedInput),
		ids:   make(map[string]string),
	}
}

func (m *memApprovalSeeder) EnsureSampleApproval(_ context.Context, in ApprovalSeedInput) (ApprovalSeedResult, error) {
	key := in.SpaceSlug + ":" + in.SampleKey
	if id, exists := m.ids[key]; exists {
		return ApprovalSeedResult{
			ApprovalID: id,
			Created:    false,
		}, nil
	}
	id := uuid.NewString()
	m.byKey[key] = in
	m.ids[key] = id
	return ApprovalSeedResult{
		ApprovalID: id,
		Created:    true,
	}, nil
}

func TestListKits_And_GetKit(t *testing.T) {
	kits := ListKits()
	if len(kits) == 0 {
		t.Fatal("expected at least 1 built-in sample kit")
	}

	kit, ok := GetKit(KitTradeQuoteBilingual)
	if !ok {
		t.Fatalf("GetKit(%q) not found", KitTradeQuoteBilingual)
	}
	if kit.RequiresAPIKey {
		t.Fatal("flagship sample kit must work with zero API keys (RequiresAPIKey=false)")
	}
	if !kit.Flagship || kit.NameZh == "" || kit.NameEn == "" {
		t.Fatalf("unexpected flagship kit metadata: %+v", kit)
	}
	if len(kit.Includes.Files) != 3 || len(kit.Includes.Tables) != 1 || kit.Includes.Approvals != 1 {
		t.Fatalf("unexpected kit includes: %+v", kit.Includes)
	}
	if _, exists := GetKit("non-existent-kit"); exists {
		t.Fatal("expected GetKit to return false for unknown kit")
	}
}

func TestInstallTradeQuoteKit_Idempotent_WithDecoupledStubs(t *testing.T) {
	ctx := context.Background()
	fw := newMemFileWriter()
	ts := newMemTableSeeder()
	as := newMemApprovalSeeder()

	deps := Dependencies{
		Files:     fw,
		Tables:    ts,
		Approvals: as,
	}
	in := InstallInput{
		OrgID:     "00000000-0000-0000-0000-000000000001",
		SpaceID:   "00000000-0000-0000-0000-000000000002",
		SpaceSlug: "org-all",
		ActorID:   "00000000-0000-0000-0000-000000000003",
	}

	// First install.
	res1, err := InstallKit(ctx, KitTradeQuoteBilingual, deps, in)
	if err != nil {
		t.Fatalf("first InstallKit failed: %v", err)
	}
	if res1.AlreadyInstalled {
		t.Fatal("expected first install AlreadyInstalled=false")
	}
	if len(res1.FilesWritten) != 3 {
		t.Fatalf("expected 3 sample files written, got %v", res1.FilesWritten)
	}
	if res1.TableSlug != TradeQuotesTableSlug || res1.RecordsSeeded != 4 || res1.ApprovalID == "" {
		t.Fatalf("unexpected first install result: %+v", res1)
	}

	// Verify sample files content and page anchors.
	rfq := string(fw.files["org-all:"+sampleFileInquiry].Content)
	if !strings.Contains(rfq, "ACME-2026-RFQ-089") || !strings.Contains(rfq, "<!-- anchor: page=1 -->") || !strings.Contains(rfq, "FOB Shenzhen") {
		t.Fatalf("inquiry file missing expected RFQ fields or page anchors")
	}
	csv := string(fw.files["org-all:"+sampleFileFactory].Content)
	if !strings.Contains(csv, "192.60,CNY") || !strings.Contains(csv, "ACME-DRV-48V-20A") {
		t.Fatalf("factory CSV missing expected floor cost data")
	}
	pi := string(fw.files["org-all:"+sampleFileTemplate].Content)
	if !strings.Contains(pi, "PROFORMA INVOICE") || !strings.Contains(pi, "{{quote_no}}") {
		t.Fatalf("PI template missing expected placeholders")
	}

	// Verify trade_quotes schema: all 9 columns, sensitive floor cost, FX() formula.
	tbl := ts.tables["org-all:"+TradeQuotesTableSlug]
	if len(tbl.Fields) != 9 {
		t.Fatalf("expected 9 fields in trade_quotes, got %d", len(tbl.Fields))
	}
	fieldByKey := make(map[string]FieldSpec, len(tbl.Fields))
	for _, f := range tbl.Fields {
		fieldByKey[f.FieldKey] = f
	}
	if f, ok := fieldByKey["factory_cost_cny"]; !ok || f.Type != "currency" || !f.Sensitive {
		t.Fatalf("factory_cost_cny must be currency with sensitive=true, got %+v", f)
	}
	if f, ok := fieldByKey["margin_pct"]; !ok || f.Type != "formula" || !strings.Contains(f.Options["expression"].(string), "FX(") {
		t.Fatalf("margin_pct must be formula using FX(), got %+v", f)
	}
	if f, ok := fieldByKey["bilingual_note"]; !ok || f.Type != "ai" {
		t.Fatalf("bilingual_note must be ai field, got %+v", f)
	}
	if f, ok := fieldByKey["quote_no"]; !ok || f.Type != "auto_number" {
		t.Fatalf("quote_no must be auto_number field, got %+v", f)
	}

	// Verify 4 rows, 1 low-margin < 15% row, and valid fdb:// cell_sources URIs.
	if len(tbl.Records) != 4 {
		t.Fatalf("expected 4 seeded records, got %d", len(tbl.Records))
	}
	lowMarginCount := 0
	for i, rec := range tbl.Records {
		if m, ok := rec.Computed["margin_pct"].(float64); ok && m < 15.0 {
			lowMarginCount++
		}
		for col, src := range rec.CellSources {
			uri, _ := src["uri"].(string)
			if _, err := extsdk.ParseURI(uri); err != nil {
				t.Fatalf("row[%d] col %q invalid fdb:// cell_source URI %q: %v", i, col, uri, err)
			}
		}
	}
	if lowMarginCount != 1 {
		t.Fatalf("expected exactly 1 low-margin (<15%%) exception row, got %d", lowMarginCount)
	}

	// Verify approval context summary includes floor cost, 11.4% margin, customer, and impact amount.
	apv := as.byKey["org-all:"+TradeQuoteSampleApprovalKey]
	if apv.Kind != approvals.KindToolL3 {
		t.Fatalf("sample approval kind = %q, want %q", apv.Kind, approvals.KindToolL3)
	}
	if apv.ContextSummary["current_margin_pct"] != 11.4 ||
		apv.ContextSummary["historical_floor_cost_cny"] != 192.60 ||
		apv.ContextSummary["impact_amount_usd"] != 75000.00 ||
		apv.ContextSummary["customer"] != "ACME Industrial Corp (USA)" {
		t.Fatalf("approval context_summary missing key decision fields: %+v", apv.ContextSummary)
	}

	// Second install must be idempotent: no error, same table ID and approval ID, AlreadyInstalled=true.
	res2, err := InstallKit(ctx, KitTradeQuoteBilingual, deps, in)
	if err != nil {
		t.Fatalf("second (idempotent) InstallKit failed: %v", err)
	}
	if !res2.AlreadyInstalled {
		t.Fatal("expected second install AlreadyInstalled=true")
	}
	if res2.TableID != res1.TableID || res2.ApprovalID != res1.ApprovalID {
		t.Fatalf("idempotent reinstall created duplicate resources: first=%+v second=%+v", res1, res2)
	}
	if len(ts.tables) != 1 || len(as.byKey) != 1 {
		t.Fatalf("expected exactly 1 table and 1 approval after reinstall, got tables=%d approvals=%d", len(ts.tables), len(as.byKey))
	}
}

func TestInstallTradeQuoteKit_UnknownKitAndValidation(t *testing.T) {
	ctx := context.Background()
	deps := Dependencies{
		Files:     newMemFileWriter(),
		Tables:    newMemTableSeeder(),
		Approvals: newMemApprovalSeeder(),
	}

	if _, err := InstallKit(ctx, "does-not-exist", deps, InstallInput{SpaceSlug: "org-all"}); !errors.Is(err, ErrUnknownKit) {
		t.Fatalf("expected ErrUnknownKit, got %v", err)
	}
	if _, err := InstallTradeQuoteKit(ctx, deps, InstallInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty space_slug, got %v", err)
	}
	if _, err := InstallTradeQuoteKit(ctx, Dependencies{}, InstallInput{SpaceSlug: "org-all"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil dependencies, got %v", err)
	}
}

func TestInstallTradeQuoteKit_PG_IdempotentWithRealApprovalsService(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "smp-test-org-" + suffix
	spaceSlug := "smp-space-" + suffix
	username := "smp_user_" + suffix

	var orgID, userID, spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'opc', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "Samples Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Sample Tester', 'owner', 'active')
		RETURNING id::text
	`, orgID, username, username+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Samples Test Space', $4)
		RETURNING id::text
	`, orgID, userID, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	t.Cleanup(func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cCancel()
		_, _ = pool.Exec(cCtx, `DELETE FROM audit_logs WHERE org_id = $1::uuid`, orgID)
		_, _ = pool.Exec(cCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	apvSvc := approvals.NewService(pool, nil)
	deps := Dependencies{
		Files:     newMemFileWriter(),
		Tables:    newMemTableSeeder(),
		Approvals: NewApprovalSeeder(apvSvc),
	}
	in := InstallInput{
		OrgID:     orgID,
		SpaceID:   spaceID,
		SpaceSlug: spaceSlug,
		ActorID:   userID,
	}

	res1, err := InstallTradeQuoteKit(ctx, deps, in)
	if err != nil {
		t.Fatalf("first InstallTradeQuoteKit (PG) failed: %v", err)
	}
	if res1.AlreadyInstalled || res1.ApprovalID == "" {
		t.Fatalf("unexpected first PG install result: %+v", res1)
	}

	// Second call must reuse the exact same PG approval_requests row.
	res2, err := InstallTradeQuoteKit(ctx, deps, in)
	if err != nil {
		t.Fatalf("second InstallTradeQuoteKit (PG) failed: %v", err)
	}
	if !res2.AlreadyInstalled || res2.ApprovalID != res1.ApprovalID {
		t.Fatalf("expected idempotent PG reinstall with same approval_id: res1=%+v res2=%+v", res1, res2)
	}

	listed, err := apvSvc.List(ctx, approvals.ListFilter{OrgID: orgID, SpaceID: spaceID})
	if err != nil {
		t.Fatalf("approvals.List failed: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("expected exactly 1 approval_requests row in PG after reinstall, got %d", len(listed))
	}

	// Verify the seeded approval builds a valid Channel Protocol v1.0 AbstractCardIR.
	card, err := apvSvc.BuildAbstractCard(listed[0], "https://fdbase.local")
	if err != nil {
		t.Fatalf("BuildAbstractCard on seeded sample approval failed: %v", err)
	}
	if err := card.Validate(); err != nil {
		t.Fatalf("seeded sample approval card invalid: %v", err)
	}

	// Verify context_summary persisted intact as JSONB.
	var ctxSummary map[string]any
	if err := json.Unmarshal(listed[0].ContextSummary, &ctxSummary); err != nil {
		t.Fatalf("unmarshal seeded context_summary: %v", err)
	}
	if ctxSummary["current_margin_pct"] != 11.4 {
		t.Fatalf("expected persisted current_margin_pct=11.4, got %v", ctxSummary["current_margin_pct"])
	}

	// Verify ImpactSummary already reflects the seeded kit metrics.
	impact, err := apvSvc.ImpactSummary(ctx, orgID, 7)
	if err != nil {
		t.Fatalf("ImpactSummary failed: %v", err)
	}
	if impact.DocumentsProcessed != 3 || impact.RisksBlocked != 1 || impact.PendingApprovals != 1 {
		t.Fatalf("unexpected Impact summary after sample kit install: %+v", impact)
	}
}
