package kb_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/xuri/excelize/v2"

	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type capturedEvent struct {
	Type       string
	SubjectURI string
	Data       map[string]any
}

func mountGovernanceTestKernel(t *testing.T, nowFn func() time.Time) (*testkernel.TestKernel, *kb.Plugin, *apikb.Handler) {
	t.Helper()
	kbHandler := &apikb.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(kbHandler))

	vfsPlugin := kb.NewPlugin(kb.PluginConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		Store:     tk.Store,
		BlobStore: tk.BlobStore,
		EventBus:  tk.EventBus,
		Approvals: tk.Approvals,
		Auth:      tk.Auth,
		Now:       nowFn,
		MountHTTP: func(s *extruntime.Scope, vfs *kb.VFSService, search *kb.SearchService) error {
			kbHandler.Auth = tk.Auth
			kbHandler.Store = tk.Store
			kbHandler.Audit = tk.Audit
			kbHandler.KBVFS = vfs
			kbHandler.KBSearch = search
			s.Defer(func(context.Context) error {
				kbHandler.KBVFS = nil
				kbHandler.KBSearch = nil
				return nil
			})
			return nil
		},
	})
	tk.MountPlugin(t, vfsPlugin)
	return tk, vfsPlugin, kbHandler
}

func subscribeEvents(t *testing.T, bus drivers.EventBus, types ...string) func() []capturedEvent {
	t.Helper()
	var mu sync.Mutex
	var events []capturedEvent
	for _, et := range types {
		evtType := et
		sub, err := bus.Subscribe(evtType, func(_ context.Context, evt drivers.Event) {
			var m map[string]any
			_ = json.Unmarshal(evt.Data, &m)
			mu.Lock()
			events = append(events, capturedEvent{
				Type:       evt.Type,
				SubjectURI: evt.SubjectURI,
				Data:       m,
			})
			mu.Unlock()
		})
		if err != nil {
			t.Fatalf("subscribe %s: %v", evtType, err)
		}
		t.Cleanup(sub.Unsubscribe)
	}
	return func() []capturedEvent {
		mu.Lock()
		defer mu.Unlock()
		cp := make([]capturedEvent, len(events))
		copy(cp, events)
		return cp
	}
}

func waitForEvent(t *testing.T, getEvents func() []capturedEvent, evtType string, minCount int) []capturedEvent {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		all := getEvents()
		var matched []capturedEvent
		for _, e := range all {
			if e.Type == evtType {
				matched = append(matched, e)
			}
		}
		if len(matched) >= minCount {
			return matched
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d %q event(s); captured=%+v", minCount, evtType, getEvents())
	return nil
}

func TestGovernance_DualTrackHITLPublish_SelfApprovalBlocked_AndPublishedSnapshotIsolation(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)

	getEvents := subscribeEvents(t, tk.EventBus,
		kb.EventKBDocDraftCreated,
		kb.EventKBDocReviewRequested,
		kb.EventKBDocPublished,
		kb.EventKBDocDeprecated,
	)

	// Create an enterprise high-risk space so L1 enforces ErrSelfApprovalForbidden.
	entSpace, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "ent-gov-" + uuid.NewString()[:6],
		Name:    "Enterprise Governance Space",
		Kind:    "enterprise",
	})
	if err != nil {
		t.Fatalf("create enterprise space: %v", err)
	}

	editor := tk.CreateUser(t, "editor-"+uuid.NewString()[:6], "editor@example.com", "StrongPass!123", coreauth.RoleMember)
	approver := tk.CreateUser(t, "approver-"+uuid.NewString()[:6], "approver@example.com", "StrongPass!123", coreauth.RoleAdmin)
	viewer := tk.CreateUser(t, "viewer-"+uuid.NewString()[:6], "viewer@example.com", "StrongPass!123", coreauth.RoleMember)

	tk.GrantSpaceAccess(t, entSpace.Slug, editor.User.ID, coreauth.PermWrite)
	tk.GrantSpaceAccess(t, entSpace.Slug, viewer.User.ID, coreauth.PermRead)

	// 1. Editor creates v1 draft -> emits kb.doc.draft_created.
	v1Body := "# Security Handbook v1\n\nApproved production policy.\n"
	resp, raw := tk.AuthRequest(t, editor, http.MethodPut, "/api/v1/spaces/"+entSpace.Slug+"/file", map[string]any{
		"path":    "policies/handbook.md",
		"content": v1Body,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT v1 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	waitForEvent(t, getEvents, kb.EventKBDocDraftCreated, 1)

	// Governance record starts in draft with candidate_version_no=1, published_version_no=nil.
	resp, raw = tk.AuthRequest(t, editor, http.MethodGet, "/api/v1/spaces/"+entSpace.Slug+"/files/governance?path="+url.QueryEscape("policies/handbook.md"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET governance expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var gov kb.DocGovernance
	if err := json.Unmarshal(raw, &gov); err != nil {
		t.Fatalf("decode governance: %v", err)
	}
	if gov.LifecycleStatus != kb.LifecycleDraft || gov.CandidateVersionNo == nil || *gov.CandidateVersionNo != 1 || gov.PublishedVersionNo != nil {
		t.Fatalf("unexpected initial governance: %+v", gov)
	}

	// 2. Editor requests publish (even if direct_publish is passed, enterprise space enforces HITL).
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/spaces/"+entSpace.Slug+"/files/publish", map[string]any{
		"path":           "policies/handbook.md",
		"publish_policy": "direct_publish",
		"note":           "Initial release",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /files/publish expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var pubRes kb.PublishDocResult
	if err := json.Unmarshal(raw, &pubRes); err != nil {
		t.Fatalf("decode publish result: %v", err)
	}
	if pubRes.DirectPublished || pubRes.ApprovalID == "" || pubRes.Status != kb.LifecycleInReview {
		t.Fatalf("enterprise publish must trigger HITL approval, got %+v", pubRes)
	}
	waitForEvent(t, getEvents, kb.EventKBDocReviewRequested, 1)

	// Verify L1 approval_request has kind="kb:doc_publish", high risk, and unified diff in context_summary.
	apv, err := tk.Approvals.Get(ctx, pubRes.ApprovalID)
	if err != nil {
		t.Fatalf("Approvals.Get(%s): %v", pubRes.ApprovalID, err)
	}
	if apv.Kind != kb.ApprovalKindDocPublish {
		t.Fatalf("approval kind = %q, want %q", apv.Kind, kb.ApprovalKindDocPublish)
	}
	if !strings.Contains(string(apv.ContextSummary), "unified_diff") || !strings.Contains(string(apv.ContextSummary), "+# Security Handbook v1") {
		t.Fatalf("context_summary missing unified_diff: %s", string(apv.ContextSummary))
	}

	// 3. Self-approval by requester MUST be blocked by L1 ErrSelfApprovalForbidden!
	if _, err := tk.Approvals.Decide(ctx, pubRes.ApprovalID, editor.User.ID, approvals.DecisionApproved, "self-approve attempt"); !errors.Is(err, approvals.ErrSelfApprovalForbidden) {
		t.Fatalf("SECURITY: self-approval err = %v, want ErrSelfApprovalForbidden", err)
	}

	// 4. Independent approver approves -> ext-vfs ApprovalHook advances to published & emits kb.doc.published.
	if _, err := tk.Approvals.Decide(ctx, pubRes.ApprovalID, approver.User.ID, approvals.DecisionApproved, "LGTM"); err != nil {
		t.Fatalf("independent approve failed: %v", err)
	}
	waitForEvent(t, getEvents, kb.EventKBDocPublished, 1)

	// Verify governance state advanced cleanly by ApprovalHook.
	govAfterPub, err := vfsPlugin.VFS().GetFileGovernance(ctx, entSpace.Slug, "policies/handbook.md")
	if err != nil {
		t.Fatalf("GetFileGovernance after approve: %v", err)
	}
	if govAfterPub.LifecycleStatus != kb.LifecyclePublished || govAfterPub.PublishedVersionNo == nil || *govAfterPub.PublishedVersionNo != 1 || govAfterPub.PublishedSHA256 == "" {
		t.Fatalf("expected published v1 after ApprovalHook, got %+v", govAfterPub)
	}
	if govAfterPub.PendingApprovalID != "" {
		t.Fatalf("expected pending_approval_id cleared after publish, got %q", govAfterPub.PendingApprovalID)
	}

	// 5. Editor edits document again -> workspace becomes draft (candidate=2), published_version_no remains 1!
	v2Body := "# Security Handbook v2 (WIP DRAFT)\n\nUnapproved draft changes that readers MUST NOT see.\n"
	resp, raw = tk.AuthRequest(t, editor, http.MethodPut, "/api/v1/spaces/"+entSpace.Slug+"/file", map[string]any{
		"path":    "policies/handbook.md",
		"content": v2Body,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT v2 draft expected 200, got %d: %s", resp.StatusCode, raw)
	}
	waitForEvent(t, getEvents, kb.EventKBDocDraftCreated, 2)

	govDraft2, err := vfsPlugin.VFS().GetFileGovernance(ctx, entSpace.Slug, "policies/handbook.md")
	if err != nil {
		t.Fatalf("GetFileGovernance after v2 edit: %v", err)
	}
	if govDraft2.LifecycleStatus != kb.LifecycleDraft || govDraft2.PublishedVersionNo == nil || *govDraft2.PublishedVersionNo != 1 || govDraft2.CandidateVersionNo == nil || *govDraft2.CandidateVersionNo != 2 {
		t.Fatalf("expected dual-track draft(candidate=2, published=1), got %+v", govDraft2)
	}

	// 6. Read-only viewer MUST read stable v1 published snapshot on BOTH GET /file and GET /download!
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/spaces/"+entSpace.Slug+"/file?path="+url.QueryEscape("policies/handbook.md"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("viewer GET /file expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var viewerFC kb.FileContent
	if err := json.Unmarshal(raw, &viewerFC); err != nil {
		t.Fatalf("decode viewer FileContent: %v", err)
	}
	if viewerFC.Content != v1Body {
		t.Fatalf("DUAL-TRACK VIOLATION: read-only viewer saw %q, want published v1 %q", viewerFC.Content, v1Body)
	}

	dlReq, _ := http.NewRequest(http.MethodGet, tk.BaseURL+"/api/v1/spaces/"+entSpace.Slug+"/download?path="+url.QueryEscape("policies/handbook.md"), nil)
	dlReq.Header.Set("Authorization", "Bearer "+viewer.BearerToken)
	dlResp, err := http.DefaultClient.Do(dlReq)
	if err != nil {
		t.Fatalf("viewer download: %v", err)
	}
	dlBytes, _ := io.ReadAll(dlResp.Body)
	_ = dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK || string(dlBytes) != v1Body {
		t.Fatalf("DUAL-TRACK VIOLATION: viewer download status=%d body=%q, want published v1 %q", dlResp.StatusCode, string(dlBytes), v1Body)
	}

	// Editor sees v2 draft by default, and can inspect v1 via ?view=published.
	resp, raw = tk.AuthRequest(t, editor, http.MethodGet, "/api/v1/spaces/"+entSpace.Slug+"/file?path="+url.QueryEscape("policies/handbook.md"), nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "WIP DRAFT") {
		t.Fatalf("editor GET /file expected v2 draft, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, editor, http.MethodGet, "/api/v1/spaces/"+entSpace.Slug+"/file?path="+url.QueryEscape("policies/handbook.md")+"&view=published", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Approved production policy") {
		t.Fatalf("editor GET /file?view=published expected v1 snapshot, got %d: %s", resp.StatusCode, raw)
	}

	// Blocker 2 regression: read-only viewer resolving fdb:// URI via Resolver MUST see published v1 summary, NEVER v2 WIP draft!
	docURI, err := extsdk.ParseURI("fdb://" + entSpace.Slug + "/kb/doc/" + govDraft2.FileID)
	if err != nil {
		t.Fatalf("ParseURI doc: %v", err)
	}
	viewerResolved, err := tk.Container.Resolvers().Resolve(ctx, extsdk.Principal{
		UserID: viewer.User.ID,
		OrgID:  tk.Org.ID,
		Role:   coreauth.RoleMember,
	}, docURI)
	if err != nil || viewerResolved == nil {
		t.Fatalf("viewer Resolve(%s) = (%+v, %v), want non-nil published view", docURI.Format(), viewerResolved, err)
	}
	if strings.Contains(viewerResolved.Summary, "WIP DRAFT") || !strings.Contains(viewerResolved.Summary, "Approved production policy") {
		t.Fatalf("DUAL-TRACK RESOLVER VIOLATION: viewer resolved summary=%q, must show v1 published not v2 draft", viewerResolved.Summary)
	}

	// Regression (Audit Round 2 P1 #2): GET /preview/sheet MUST also serve published snapshot to read-only viewers,
	// never leaking an unapproved WIP draft workbook!
	makeXlsx := func(cellVal string) []byte {
		f := excelize.NewFile()
		defer f.Close()
		_ = f.SetCellValue("Sheet1", "A1", "Status")
		_ = f.SetCellValue("Sheet1", "A2", cellVal)
		buf, wErr := f.WriteToBuffer()
		if wErr != nil {
			t.Fatalf("build xlsx: %v", wErr)
		}
		return buf.Bytes()
	}
	if _, err := vfsPlugin.VFS().WriteFile(ctx, entSpace.Slug, "policies/budget.xlsx", makeXlsx("PUBLISHED_V1_BUDGET"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", editor.User.ID); err != nil {
		t.Fatalf("WriteFile v1 xlsx: %v", err)
	}
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/spaces/"+entSpace.Slug+"/files/publish", map[string]any{
		"path": "policies/budget.xlsx",
		"note": "Initial xlsx release",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("publish v1 xlsx expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var xlsxPubRes kb.PublishDocResult
	_ = json.Unmarshal(raw, &xlsxPubRes)
	if _, err := tk.Approvals.Decide(ctx, xlsxPubRes.ApprovalID, approver.User.ID, approvals.DecisionApproved, "Approve xlsx"); err != nil {
		t.Fatalf("approve v1 xlsx: %v", err)
	}
	waitForEvent(t, getEvents, kb.EventKBDocPublished, 2)

	// Overwrite with unapproved v2 WIP draft workbook.
	if _, err := vfsPlugin.VFS().WriteFile(ctx, entSpace.Slug, "policies/budget.xlsx", makeXlsx("UNAPPROVED_V2_DRAFT_SECRET"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", editor.User.ID); err != nil {
		t.Fatalf("WriteFile v2 draft xlsx: %v", err)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/spaces/"+entSpace.Slug+"/preview/sheet?path="+url.QueryEscape("policies/budget.xlsx"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("viewer GET /preview/sheet expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "UNAPPROVED_V2_DRAFT_SECRET") || !strings.Contains(string(raw), "PUBLISHED_V1_BUDGET") {
		t.Fatalf("DUAL-TRACK SHEET PREVIEW VIOLATION: viewer saw %s, want PUBLISHED_V1_BUDGET", raw)
	}
	resp, raw = tk.AuthRequest(t, editor, http.MethodGet, "/api/v1/spaces/"+entSpace.Slug+"/preview/sheet?path="+url.QueryEscape("policies/budget.xlsx"), nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "UNAPPROVED_V2_DRAFT_SECRET") {
		t.Fatalf("editor GET /preview/sheet expected v2 draft, got %d: %s", resp.StatusCode, raw)
	}

	// 7. Deprecate via HITL kb:doc_deprecate hook — even explicit require_approval=false MUST NOT bypass enterprise HITL!
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/spaces/"+entSpace.Slug+"/files/deprecate", map[string]any{
		"path":             "policies/handbook.md",
		"target_status":    "deprecated",
		"reason":           "Superseded by 2027 handbook",
		"require_approval": false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /files/deprecate expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var depRes kb.DeprecateDocResult
	if err := json.Unmarshal(raw, &depRes); err != nil {
		t.Fatalf("decode deprecate result: %v", err)
	}
	if depRes.ApprovalID == "" || depRes.Status != kb.LifecycleInReview {
		t.Fatalf("SECURITY: require_approval=false bypassed enterprise HITL deprecate! got %+v", depRes)
	}
	if _, err := tk.Approvals.Decide(ctx, depRes.ApprovalID, approver.User.ID, approvals.DecisionApproved, "Approved deprecation"); err != nil {
		t.Fatalf("approve deprecate: %v", err)
	}
	waitForEvent(t, getEvents, kb.EventKBDocDeprecated, 1)

	govDep, err := vfsPlugin.VFS().GetFileGovernance(ctx, entSpace.Slug, "policies/handbook.md")
	if err != nil {
		t.Fatalf("GetFileGovernance after deprecate: %v", err)
	}
	if govDep.LifecycleStatus != kb.LifecycleDeprecated {
		t.Fatalf("expected deprecated status, got %q", govDep.LifecycleStatus)
	}

	// 8. Non-enterprise department space supports direct_publish cleanly.
	deptSpace := tk.CreateSpace(t, "dept-direct-"+uuid.NewString()[:6], "Dept Direct Space")
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+deptSpace.Slug+"/file", map[string]any{
		"path":    "notes/readme.md",
		"content": "# Team Notes\nDirect publish OK.\n",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT dept note: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+deptSpace.Slug+"/files/publish", map[string]any{
		"path":           "notes/readme.md",
		"publish_policy": "direct_publish",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"direct_published":true`) {
		t.Fatalf("direct_publish expected 200 with direct_published=true, got %d: %s", resp.StatusCode, raw)
	}
}

func TestGovernance_ReviewSLASweep_Verify_Taxonomy_AndURIResolution(t *testing.T) {
	ctx := context.Background()

	var clockMu sync.RWMutex
	curTime := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.RLock()
		defer clockMu.RUnlock()
		return curTime
	}
	setClock := func(tm time.Time) {
		clockMu.Lock()
		curTime = tm
		clockMu.Unlock()
	}

	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nowFn)
	getEvents := subscribeEvents(t, tk.EventBus, kb.EventKBDocReviewDue, kb.EventKBDocReviewOverdue)

	sp := tk.CreateSpace(t, "sla-tax-"+uuid.NewString()[:6], "SLA & Taxonomy Space")

	// 1. Taxonomy CRUD (parent + child term) + canonical URI resolution.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/taxonomy", map[string]any{
		"slug":        "hr",
		"name":        "Human Resources",
		"description": "HR policies and playbooks",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST parent taxonomy expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var parentTerm kb.TaxonomyTerm
	_ = json.Unmarshal(raw, &parentTerm)
	if !strings.HasPrefix(parentTerm.URI, "fdb://"+sp.Slug+"/kb/collection/") {
		t.Fatalf("unexpected taxonomy URI: %q", parentTerm.URI)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/taxonomy", map[string]any{
		"parent_id": parentTerm.ID,
		"slug":      "hr-benefits",
		"name":      "Benefits",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST child taxonomy expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var childTerm kb.TaxonomyTerm
	_ = json.Unmarshal(raw, &childTerm)

	// 2. Create folder & document, patch owner + 30-day review SLA + taxonomy tag.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/folders", map[string]any{
		"path": "hr-docs",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST folder: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    "hr-docs/leave-policy.md",
		"content": "# Annual Leave Policy\nEveryone gets 15 days paid leave.\n",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT file: %d %s", resp.StatusCode, raw)
	}

	cycle := 30
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/files/governance?path="+url.QueryEscape("hr-docs/leave-policy.md"), map[string]any{
		"owner_id":          tk.Owner.User.ID,
		"review_cycle_days": cycle,
		"authority_tier":    "canonical",
		"tags": []map[string]any{
			{"term_id": childTerm.ID, "tag_name": "Benefits"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH governance expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var patched kb.DocGovernance
	_ = json.Unmarshal(raw, &patched)
	if patched.ReviewState != kb.ReviewStateOK || patched.ReviewCycleDays == nil || *patched.ReviewCycleDays != 30 {
		t.Fatalf("unexpected patched governance: %+v", patched)
	}
	if len(patched.Tags) != 1 || patched.Tags[0].TermID != childTerm.ID {
		t.Fatalf("expected 1 taxonomy tag linked to %s, got %+v", childTerm.ID, patched.Tags)
	}

	// Verify GET /kb/governance filtering by tag & owner_id.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/governance?tag=hr-benefits&owner_id="+tk.Owner.User.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "hr-docs/leave-policy.md") {
		t.Fatalf("GET /kb/governance filtered expected hit, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Advance clock to +25 days (inside 7-day window) -> sweep transitions ok -> due_soon & emits kb.doc.review_due once.
	setClock(curTime.Add(25 * 24 * time.Hour))
	rep1, err := vfsPlugin.VFS().SweepReviewSLA(ctx)
	if err != nil {
		t.Fatalf("SweepReviewSLA (due_soon): %v", err)
	}
	if rep1.DueSoonCount != 1 || rep1.OverdueCount != 0 {
		t.Fatalf("expected DueSoonCount=1 OverdueCount=0, got %+v", rep1)
	}
	waitForEvent(t, getEvents, kb.EventKBDocReviewDue, 1)

	// Re-running sweep at same timestamp is multi-replica idempotent (0 duplicate transitions).
	repDup, err := vfsPlugin.VFS().SweepReviewSLA(ctx)
	if err != nil {
		t.Fatalf("SweepReviewSLA (idempotent): %v", err)
	}
	if repDup.DueSoonCount != 0 || repDup.OverdueCount != 0 {
		t.Fatalf("expected 0 duplicate transitions on second sweep, got %+v", repDup)
	}

	// 4. Advance clock to +31 days (past next_review_at) -> sweep transitions due_soon -> overdue & emits kb.doc.review_overdue.
	setClock(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).Add(31 * 24 * time.Hour))
	rep2, err := vfsPlugin.VFS().SweepReviewSLA(ctx)
	if err != nil {
		t.Fatalf("SweepReviewSLA (overdue): %v", err)
	}
	if rep2.OverdueCount != 1 {
		t.Fatalf("expected OverdueCount=1, got %+v", rep2)
	}
	waitForEvent(t, getEvents, kb.EventKBDocReviewOverdue, 1)

	// 5. POST /files/verify resets review_state -> ok and extends next_review_at by +30d.
	verifyNow := nowFn()
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/verify", map[string]any{
		"path": "hr-docs/leave-policy.md",
		"note": "Confirmed accurate for Q1",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /files/verify expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var verified kb.DocGovernance
	_ = json.Unmarshal(raw, &verified)
	if verified.ReviewState != kb.ReviewStateOK || verified.LastVerifiedAt == nil || verified.NextReviewAt == nil {
		t.Fatalf("verify did not reset SLA properly: %+v", verified)
	}
	expectedNext := verifyNow.Add(30 * 24 * time.Hour)
	if verified.NextReviewAt.Sub(expectedNext).Abs() > 2*time.Second {
		t.Fatalf("next_review_at = %v, want ~%v", verified.NextReviewAt, expectedNext)
	}

	// 6. URI Resolution: canonical fdb://<space>/kb/doc/<file_id>, legacy vfs/file/<id>, and kb/collection/<term_id>.
	principal := extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: extsdk.RoleOwner}
	for _, rawURI := range []string{
		"fdb://" + sp.Slug + "/kb/doc/" + patched.FileID,
		"fdb://" + sp.Slug + "/kb/doc/" + patched.FileID + "#v1",
		"fdb://" + sp.Slug + "/vfs/file/" + patched.FileID,
		"fdb://" + sp.Slug + "/vfs/file/hr-docs/leave-policy.md",
	} {
		parsed, err := extsdk.ParseURI(rawURI)
		if err != nil {
			t.Fatalf("ParseURI(%q): %v", rawURI, err)
		}
		res, err := tk.Container.Resolvers().Resolve(ctx, principal, parsed)
		if err != nil || res == nil || res.Title != "leave-policy.md" {
			t.Fatalf("Resolve(%q) = (%+v, %v), want leave-policy.md", rawURI, res, err)
		}
	}

	colURI, err := extsdk.ParseURI(childTerm.URI)
	if err != nil {
		t.Fatalf("ParseURI(%q): %v", childTerm.URI, err)
	}
	colRes, err := tk.Container.Resolvers().Resolve(ctx, principal, colURI)
	if err != nil || colRes == nil || colRes.Title != "Benefits" || colRes.Kind != "collection" {
		t.Fatalf("Resolve collection URI %q = (%+v, %v)", childTerm.URI, colRes, err)
	}

	// 7. Delete taxonomy term cleanly.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+sp.Slug+"/kb/taxonomy?id="+childTerm.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE taxonomy expected 200, got %d: %s", resp.StatusCode, raw)
	}
}
