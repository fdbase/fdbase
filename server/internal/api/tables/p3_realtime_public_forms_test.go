package tables_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestP3_HTTP_RealtimeSSE_CellPatch_PublicForms_And_AdminEndpoints(t *testing.T) {
	ctx := context.Background()
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	if err := coretables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	hub := coretables.NewRealtimeHub()
	tblStore := coretables.NewStoreWithPools(tk.Pool, tk.Pool,
		coretables.WithEventBus(tk.EventBus),
		coretables.WithRealtimeHub(hub),
	)
	tblStore.SetApprovalRequester(coretables.ApprovalRequesterFunc(func(_ context.Context, _ coretables.TableApprovalRequest) (string, string, error) {
		return "app-http-001", "pending", nil
	}))
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = tblStore

	sp := tk.CreateSpace(t, "p3-http-"+uuid.NewString()[:6], "P3 HTTP Space")
	tws, err := tblStore.CreateTable(ctx, coretables.CreateTableInput{
		OrgID:              tk.Org.ID,
		SpaceID:            sp.ID,
		Slug:               "orders_http",
		Name:               "Orders HTTP",
		ApprovalLockFields: []string{"approved_price"},
		Fields: []coretables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: coretables.FieldTypeText},
			{FieldKey: "status", Name: "Status", Type: coretables.FieldTypeText},
			{FieldKey: "approved_price", Name: "Approved Price", Type: coretables.FieldTypeNumber},
			{FieldKey: "cost_secret", Name: "Cost Secret", Type: coretables.FieldTypeNumber, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	rec, err := tblStore.UpsertRecord(ctx, tws.Table.ID, coretables.Actor{Type: coretables.ActorUser, ID: tk.Owner.User.ID}, coretables.UpsertRecordInput{
		Data: map[string]any{"title": "Order-1", "status": "draft", "cost_secret": 888},
	})
	if err != nil {
		t.Fatalf("seed record: %v", err)
	}

	// 1. SSE /api/v1/tables/{id}/events + POST /presence + PATCH /cells
	sseCtx, sseCancel := context.WithTimeout(ctx, 5*time.Second)
	defer sseCancel()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, tk.BaseURL+"/api/v1/tables/"+tws.Table.ID+"/events", nil)
	if err != nil {
		t.Fatalf("new SSE req: %v", err)
	}
	sseReq.AddCookie(tk.Owner.Cookie)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK || !strings.Contains(sseResp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected 200 text/event-stream, got %d %s", sseResp.StatusCode, sseResp.Header.Get("Content-Type"))
	}

	linesCh := make(chan string, 32)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			linesCh <- sc.Text()
		}
	}()

	// Trigger presence broadcast.
	presResp, presRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/presence", map[string]any{
		"record_id": rec.ID,
		"field_key": "title",
		"editing":   true,
	})
	if presResp.StatusCode != http.StatusOK {
		t.Fatalf("POST presence failed: %d %s", presResp.StatusCode, string(presRaw))
	}

	// Trigger cell patch on unlocked field.
	patchResp, patchRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+tws.Table.ID+"/records/"+rec.ID+"/cells", map[string]any{
		"cells":           map[string]any{"title": "Order-1-Edited"},
		"base_field_hash": coretables.ComputeCellValueHash("Order-1"),
	})
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH cells failed: %d %s", patchResp.StatusCode, string(patchRaw))
	}

	// Stale same-cell patch -> HTTP 409 CELL_CONFLICT with current value!
	confResp, confRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+tws.Table.ID+"/records/"+rec.ID+"/cells", map[string]any{
		"cells":           map[string]any{"title": "Stale-Edit"},
		"base_field_hash": coretables.ComputeCellValueHash("Order-1"),
	})
	if confResp.StatusCode != http.StatusConflict || !strings.Contains(string(confRaw), "CELL_CONFLICT") || !strings.Contains(string(confRaw), "Order-1-Edited") {
		t.Fatalf("expected 409 CELL_CONFLICT with current value, got %d %s", confResp.StatusCode, string(confRaw))
	}

	// Locked-field patch -> HTTP 202 APPROVAL_REQUIRED with approval_id & batch_id!
	lockResp, lockRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+tws.Table.ID+"/records/"+rec.ID+"/cells", map[string]any{
		"cells": map[string]any{"approved_price": 9999},
	})
	if lockResp.StatusCode != http.StatusAccepted || !strings.Contains(string(lockRaw), "app-http-001") || !strings.Contains(string(lockRaw), "approved_price") {
		t.Fatalf("expected 202 APPROVAL_REQUIRED, got %d %s", lockResp.StatusCode, string(lockRaw))
	}

	// Confirm SSE received both presence and cell_patch events.
	var sawPresence, sawCellPatch bool
	collectDeadline := time.After(3 * time.Second)
	for !(sawPresence && sawCellPatch) {
		select {
		case line := <-linesCh:
			if strings.Contains(line, "event: presence") {
				sawPresence = true
			}
			if strings.Contains(line, "Order-1-Edited") {
				sawCellPatch = true
			}
		case <-collectDeadline:
			t.Fatalf("timed out waiting for SSE frames: sawPresence=%v sawCellPatch=%v", sawPresence, sawCellPatch)
		}
	}
	sseCancel()

	// 2. Public Form Admin CRUD + Anonymous GET/POST + Cookie Ignored + Rate Limit (429)!
	createFormResp, createFormRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/public-forms", map[string]any{
		"title":              "External Intake",
		"rate_limit_per_min": 2,
	})
	if createFormResp.StatusCode != http.StatusCreated {
		t.Fatalf("create public form failed: %d %s", createFormResp.StatusCode, string(createFormRaw))
	}
	var createdForm coretables.PublicForm
	if err := json.Unmarshal(createFormRaw, &createdForm); err != nil || createdForm.PublicToken == "" {
		t.Fatalf("decode created public form: %v raw=%s", err, string(createFormRaw))
	}

	// Anonymous GET (no cookie) -> 200 sanitized schema, zero records/sensitive columns!
	anonGetResp, anonGetRaw := doRawRequest(t, tk, testkernel.TestActor{}, http.MethodGet, "/api/v1/public/forms/"+createdForm.PublicToken, "", nil)
	if anonGetResp.StatusCode != http.StatusOK {
		t.Fatalf("anonymous GET public form failed: %d %s", anonGetResp.StatusCode, string(anonGetRaw))
	}
	if strings.Contains(string(anonGetRaw), "cost_secret") || strings.Contains(string(anonGetRaw), "Order-1") {
		t.Fatalf("anonymous public form GET leaked sensitive/record data: %s", string(anonGetRaw))
	}

	// Unauthenticated request to private table query endpoint MUST return 401!
	privResp, _ := doRawRequest(t, tk, testkernel.TestActor{}, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/records/query", "application/json", []byte(`{}`))
	if privResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated private table query, got %d", privResp.StatusCode)
	}

	// Anonymous POST x2 succeed (even when sending Owner cookie, cookie is ignored!), 3rd hits 429!
	for i := 0; i < 2; i++ {
		body, _ := json.Marshal(map[string]any{"data": map[string]any{"title": "Anon Lead"}})
		req, _ := http.NewRequest(http.MethodPost, tk.BaseURL+"/api/v1/public/forms/"+createdForm.PublicToken, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(tk.Owner.Cookie) // Must be ignored by public form endpoint.
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("anon POST %d: %v", i, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("anon POST %d expected 201, got %d", i, resp.StatusCode)
		}
	}
	body3, _ := json.Marshal(map[string]any{"data": map[string]any{"title": "Rate Limited Lead"}})
	rlResp, rlRaw := doRawRequest(t, tk, testkernel.TestActor{}, http.MethodPost, "/api/v1/public/forms/"+createdForm.PublicToken, "application/json", body3)
	if rlResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 3rd submission (limit=2/min), got %d %s", rlResp.StatusCode, string(rlRaw))
	}

	// 3. Admin endpoints: POST /promote-physical & PATCH /api/v1/tables/{id} (readonly_view_enabled & backing_mode)
	promoResp, promoRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/promote-physical", nil)
	if promoResp.StatusCode != http.StatusOK || !strings.Contains(string(promoRaw), "mod_tables_data") {
		t.Fatalf("promote-physical failed: %d %s", promoResp.StatusCode, string(promoRaw))
	}
	patchTblResp, patchTblRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+tws.Table.ID, map[string]any{
		"readonly_view_enabled": true,
		"backing_mode":          coretables.BackingModeNativeTable,
	})
	if patchTblResp.StatusCode != http.StatusOK || !strings.Contains(string(patchTblRaw), `"readonly_view_enabled":true`) {
		t.Fatalf("PATCH table readonly_view_enabled failed: %d %s", patchTblResp.StatusCode, string(patchTblRaw))
	}

	// 4. P0-1/P0-9 Regression: POST /presence MUST accept null record_id/field_key (frontend blur -> 200, never 422).
	blurResp, blurRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/presence", map[string]any{
		"record_id": nil,
		"field_key": nil,
	})
	if blurResp.StatusCode != http.StatusOK {
		t.Fatalf("POST presence with null blur payload failed (422 regression): %d %s", blurResp.StatusCode, string(blurRaw))
	}

	// 5. P0-1 Regression: Member 409 conflict on Sensitive column MUST scrub CurrentValue & CurrentHash!
	member := tk.CreateUser(t, "p01member", "p01member@test.local", "MemberPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, "write")
	memConfResp, memConfRaw := tk.AuthRequest(t, member, http.MethodPatch, "/api/v1/tables/"+tws.Table.ID+"/records/"+rec.ID+"/cells", map[string]any{
		"cells":           map[string]any{"cost_secret": 1},
		"base_field_hash": "forged_hash",
	})
	if memConfResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 CELL_CONFLICT for member on sensitive field, got %d %s", memConfResp.StatusCode, string(memConfRaw))
	}
	if strings.Contains(string(memConfRaw), "888") {
		t.Fatalf("P0-1 REGRESSION: 409 CELL_CONFLICT leaked sensitive cost_secret plaintext 888: %s", string(memConfRaw))
	}

	// 6. P0-1 Regression: SSE ?since=999999 gap MUST immediately emit batch_invalidation hint!
	sinceCtx, sinceCancel := context.WithTimeout(ctx, 3*time.Second)
	defer sinceCancel()
	sinceReq, _ := http.NewRequestWithContext(sinceCtx, http.MethodGet, tk.BaseURL+"/api/v1/tables/"+tws.Table.ID+"/events?since=999999", nil)
	sinceReq.AddCookie(tk.Owner.Cookie)
	sinceResp, err := http.DefaultClient.Do(sinceReq)
	if err != nil {
		t.Fatalf("open SSE ?since=999999: %v", err)
	}
	defer sinceResp.Body.Close()
	scSince := bufio.NewScanner(sinceResp.Body)
	sawInv := false
	for scSince.Scan() {
		if strings.Contains(scSince.Text(), "event: batch_invalidation") {
			sawInv = true
			break
		}
	}
	sinceCancel()
	if !sawInv {
		t.Fatalf("expected immediate event: batch_invalidation for out-of-range ?since=999999")
	}
}
