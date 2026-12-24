package samples

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

type stubFileWriterFunc func(ctx context.Context, in FileWriteInput) (FileWriteResult, error)

func (f stubFileWriterFunc) WriteAndIndexFile(ctx context.Context, in FileWriteInput) (FileWriteResult, error) {
	return f(ctx, in)
}

type stubTableSeederFunc func(ctx context.Context, in TableSeedInput) (TableSeedResult, error)

func (f stubTableSeederFunc) EnsureSampleTable(ctx context.Context, in TableSeedInput) (TableSeedResult, error) {
	return f(ctx, in)
}

type stubApprovalSeederFunc func(ctx context.Context, in ApprovalSeedInput) (ApprovalSeedResult, error)

func (f stubApprovalSeederFunc) EnsureSampleApproval(ctx context.Context, in ApprovalSeedInput) (ApprovalSeedResult, error) {
	return f(ctx, in)
}

func TestInstallSalesCRMKitAndAliases(t *testing.T) {
	ctx := context.Background()

	// Alias resolution in normalizeKitID / GetKit / InstallKit
	if got := normalizeKitID("  trade-quote-starter  "); got != KitTradeQuoteBilingual {
		t.Fatalf("normalizeKitID alias = %q, want %q", got, KitTradeQuoteBilingual)
	}
	if kit, ok := GetKit("trade-quote-starter"); !ok || kit.ID != KitTradeQuoteBilingual {
		t.Fatalf("GetKit alias failed: ok=%v kit=%+v", ok, kit)
	}

	// Verify deterministic ordering: flagship kits first, then alphabetical by ID.
	kits := ListKits()
	if len(kits) < 2 || !kits[0].Flagship || kits[0].ID != KitTradeQuoteBilingual {
		t.Fatalf("expected flagship kit %q first, got %+v", KitTradeQuoteBilingual, kits)
	}

	// InstallSalesCRMKit direct entry point + idempotency
	fw := newMemFileWriter()
	ts := newMemTableSeeder()
	as := newMemApprovalSeeder()
	deps := Dependencies{Files: fw, Tables: ts, Approvals: as}
	in := InstallInput{
		OrgID:     "00000000-0000-0000-0000-000000000001",
		SpaceID:   "00000000-0000-0000-0000-000000000002",
		SpaceSlug: "sales-team",
		ActorID:   "00000000-0000-0000-0000-000000000003",
	}

	res1, err := InstallSalesCRMKit(ctx, deps, in)
	if err != nil {
		t.Fatalf("InstallSalesCRMKit first: %v", err)
	}
	if res1.AlreadyInstalled || res1.KitID != KitSalesCRMStarter || res1.TableSlug != SalesOpportunitiesTableSlug {
		t.Fatalf("unexpected first CRM install result: %+v", res1)
	}
	if res1.LowMarginHighlight {
		t.Fatal("expected LowMarginHighlight=false for sales-crm-starter")
	}
	apv := as.byKey["sales-team:"+SalesCRMSampleApprovalKey]
	if apv.SampleKey != SalesCRMSampleApprovalKey || apv.Payload["table_id"] != res1.TableID {
		t.Fatalf("unexpected CRM approval seed: %+v", apv)
	}

	res2, err := InstallSalesCRMKit(ctx, deps, in)
	if err != nil {
		t.Fatalf("InstallSalesCRMKit second: %v", err)
	}
	if !res2.AlreadyInstalled || res2.TableID != res1.TableID || res2.ApprovalID != res1.ApprovalID {
		t.Fatalf("expected idempotent second CRM install: res1=%+v res2=%+v", res1, res2)
	}

	// Install via alias "trade-quote-starter" resolves to canonical KitTradeQuoteBilingual.
	aliasRes, err := InstallKit(ctx, "trade-quote-starter", deps, in)
	if err != nil {
		t.Fatalf("InstallKit alias: %v", err)
	}
	if aliasRes.KitID != KitTradeQuoteBilingual || aliasRes.TableSlug != TradeQuotesTableSlug {
		t.Fatalf("unexpected alias install result: %+v", aliasRes)
	}
}

func TestInstallDeclarativeKit_DependencyAndErrorPaths(t *testing.T) {
	ctx := context.Background()
	in := InstallInput{SpaceSlug: "demo"}

	// Missing Tables dependency
	if _, err := InstallKit(ctx, KitTradeQuoteBilingual, Dependencies{Files: newMemFileWriter()}, in); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil Tables, got %v", err)
	}
	// Missing Approvals dependency
	if _, err := InstallKit(ctx, KitTradeQuoteBilingual, Dependencies{
		Files:  newMemFileWriter(),
		Tables: newMemTableSeeder(),
	}, in); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil Approvals, got %v", err)
	}

	// File writer error propagation
	boomFile := errors.New("disk full")
	if _, err := InstallKit(ctx, KitTradeQuoteBilingual, Dependencies{
		Files: stubFileWriterFunc(func(context.Context, FileWriteInput) (FileWriteResult, error) {
			return FileWriteResult{}, boomFile
		}),
		Tables:    newMemTableSeeder(),
		Approvals: newMemApprovalSeeder(),
	}, in); !errors.Is(err, boomFile) {
		t.Fatalf("expected boomFile, got %v", err)
	}

	// Table seeder error propagation + empty FileWriteResult.RelPath fallback
	boomTable := errors.New("table boom")
	if _, err := InstallKit(ctx, KitTradeQuoteBilingual, Dependencies{
		Files: stubFileWriterFunc(func(_ context.Context, fi FileWriteInput) (FileWriteResult, error) {
			// Return empty RelPath to cover fallback res.RelPath = doc.RelPath.
			return FileWriteResult{FileID: "fid-1"}, nil
		}),
		Tables: stubTableSeederFunc(func(context.Context, TableSeedInput) (TableSeedResult, error) {
			return TableSeedResult{}, boomTable
		}),
		Approvals: newMemApprovalSeeder(),
	}, in); !errors.Is(err, boomTable) {
		t.Fatalf("expected boomTable, got %v", err)
	}

	// Approval seeder error propagation
	boomApv := errors.New("approval boom")
	if _, err := InstallKit(ctx, KitTradeQuoteBilingual, Dependencies{
		Files:  newMemFileWriter(),
		Tables: newMemTableSeeder(),
		Approvals: stubApprovalSeederFunc(func(context.Context, ApprovalSeedInput) (ApprovalSeedResult, error) {
			return ApprovalSeedResult{}, boomApv
		}),
	}, in); !errors.Is(err, boomApv) {
		t.Fatalf("expected boomApv, got %v", err)
	}
}

func TestBuildProvenanceURIAndPayloadSampleKey(t *testing.T) {
	// 1. Valid SourceURI with existing anchor stripped and replaced by new anchor
	got := buildProvenanceURI("sp1", FileWriteResult{
		FileID:    "f1",
		SourceURI: "fdb://sp1/vfs/file/f1#old=1",
	}, "docs/a.md", "page=2")
	if got != "fdb://sp1/vfs/file/f1#page=2" {
		t.Fatalf("buildProvenanceURI replace anchor = %q", got)
	}

	// 2. Valid SourceURI without anchor
	gotNoAnchor := buildProvenanceURI("sp1", FileWriteResult{
		FileID:    "f1",
		SourceURI: "fdb://sp1/vfs/file/f1",
	}, "docs/a.md", "")
	if gotNoAnchor != "fdb://sp1/vfs/file/f1" {
		t.Fatalf("buildProvenanceURI no anchor = %q", gotNoAnchor)
	}

	// 3. Invalid SourceURI falls back to FileID
	gotFallbackFileID := buildProvenanceURI("sp1", FileWriteResult{
		FileID:    "f-fallback",
		SourceURI: "not-a-valid-uri",
	}, "docs/a.md", "page=1")
	if gotFallbackFileID != "fdb://sp1/vfs/file/f-fallback#page=1" {
		t.Fatalf("buildProvenanceURI fallback FileID = %q", gotFallbackFileID)
	}

	// 4. Empty SourceURI and empty FileID falls back to trimmed relPath
	gotFallbackRel := buildProvenanceURI("sp1", FileWriteResult{}, "/docs/spec.md", "row=3")
	if gotFallbackRel != "fdb://sp1/vfs/file/docs/spec.md#row=3" {
		t.Fatalf("buildProvenanceURI fallback relPath = %q", gotFallbackRel)
	}

	// payloadSampleKey edge cases
	if k := payloadSampleKey(nil); k != "" {
		t.Fatalf("payloadSampleKey(nil) = %q, want empty", k)
	}
	if k := payloadSampleKey(json.RawMessage(`{invalid`)); k != "" {
		t.Fatalf("payloadSampleKey(invalid) = %q, want empty", k)
	}
	if k := payloadSampleKey(json.RawMessage(`{"sample_key": 123}`)); k != "" {
		t.Fatalf("payloadSampleKey(non-string) = %q, want empty", k)
	}
	if k := payloadSampleKey(json.RawMessage(`{"sample_key": "  my-key  "}`)); k != "my-key" {
		t.Fatalf("payloadSampleKey(valid) = %q, want my-key", k)
	}
}

func TestApprovalServiceSeeder_EdgeCasesAndPG(t *testing.T) {
	ctx := context.Background()

	// Nil receiver / nil service
	var nilSeeder *ApprovalServiceSeeder
	if _, err := nilSeeder.EnsureSampleApproval(ctx, ApprovalSeedInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil receiver expected ErrInvalidInput, got %v", err)
	}
	if _, err := NewApprovalSeeder(nil).EnsureSampleApproval(ctx, ApprovalSeedInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil svc expected ErrInvalidInput, got %v", err)
	}

	tk := testkernel.NewTestKernel(t)
	sp := tk.CreateSpace(t, "smp-apv-edge", "Samples Approval Edge")
	seeder := NewApprovalSeeder(tk.Approvals)

	// Unmarshalable ContextSummary
	if _, err := seeder.EnsureSampleApproval(ctx, ApprovalSeedInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		Kind:           approvals.KindToolL3,
		ContextSummary: map[string]any{"bad": make(chan int)},
	}); err == nil || !strings.Contains(err.Error(), "context_summary") {
		t.Fatalf("expected context_summary marshal error, got %v", err)
	}

	// Unmarshalable Payload
	if _, err := seeder.EnsureSampleApproval(ctx, ApprovalSeedInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Kind:      approvals.KindToolL3,
		Payload:   map[string]any{"bad": make(chan int)},
	}); err == nil || !strings.Contains(err.Error(), "payload") {
		t.Fatalf("expected payload marshal error, got %v", err)
	}

	// Empty SampleKey skips dedup and creates directly
	resNoKey, err := seeder.EnsureSampleApproval(ctx, ApprovalSeedInput{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		Kind:           approvals.KindToolL3,
		RequestedBy:    tk.Owner.User.ID,
		ContextSummary: map[string]any{"title": "no key card"},
		Payload:        map[string]any{"note": "direct"},
	})
	if err != nil || !resNoKey.Created || resNoKey.ApprovalID == "" {
		t.Fatalf("EnsureSampleApproval without sample_key failed: res=%+v err=%v", resNoKey, err)
	}

	// Canceled context propagates List error when SampleKey is set, and Create error when SampleKey is empty.
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := seeder.EnsureSampleApproval(cCtx, ApprovalSeedInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Kind:      approvals.KindToolL3,
		SampleKey: "k1",
	}); err == nil {
		t.Fatal("expected error from canceled List")
	}
	if _, err := seeder.EnsureSampleApproval(cCtx, ApprovalSeedInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		Kind:        approvals.KindToolL3,
		RequestedBy: tk.Owner.User.ID,
	}); err == nil {
		t.Fatal("expected error from canceled Create")
	}
}
