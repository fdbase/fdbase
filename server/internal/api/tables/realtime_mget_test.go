package tables_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPG17_Wave2_HTTP_PointerSSE_RecordsMGet_And_HybridSearch(t *testing.T) {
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
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = tblStore

	sp := tk.CreateSpace(t, "w2-http-"+uuid.NewString()[:6], "Wave2 HTTP Space")
	pol := &contracts.TableGovernancePolicy{
		SpaceID:   sp.ID,
		TableSlug: "orders_w2",
		RowFilter: `object.region == 'APAC' || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
			{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
		},
	}
	tblStore.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == sp.ID && tableSlug == "orders_w2" {
				return pol.Clone(), nil
			}
			return nil, nil
		},
	))

	tws, err := tblStore.CreateTable(ctx, coretables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "orders_w2",
		Name:    "Orders Wave2",
		Fields: []coretables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: coretables.FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: coretables.FieldTypeText},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: coretables.FieldTypeNumber},
			{FieldKey: "margin_pct", Name: "Margin Pct", Type: coretables.FieldTypeNumber},
			{FieldKey: "cost_secret", Name: "Cost Secret", Type: coretables.FieldTypeNumber, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	ownerCtx := coretables.WithPrincipal(ctx, extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: "owner"})
	actor := coretables.Actor{Type: coretables.ActorUser, ID: tk.Owner.User.ID}
	apacRec, err := tblStore.UpsertRecord(ownerCtx, tws.Table.ID, actor, coretables.UpsertRecordInput{
		Data: map[string]any{"title": "APAC Motor Order", "region": "APAC", "cost_usd": 1200, "margin_pct": 0.4, "cost_secret": 999},
	})
	if err != nil {
		t.Fatalf("seed apac: %v", err)
	}
	euRec, err := tblStore.UpsertRecord(ownerCtx, tws.Table.ID, actor, coretables.UpsertRecordInput{
		Data: map[string]any{"title": "EU Hidden Order", "region": "EU", "cost_usd": 8800, "margin_pct": 0.7, "cost_secret": 777},
	})
	if err != nil {
		t.Fatalf("seed eu: %v", err)
	}

	member := tk.CreateUser(t, "w2member", "w2member@test.local", "MemberPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, "read")

	// 1. SSE pointer mode (`?mode=pointer`) MUST emit pointer_only:true and ZERO plaintext!
	sseCtx, sseCancel := context.WithTimeout(ctx, 5*time.Second)
	defer sseCancel()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, tk.BaseURL+"/api/v1/tables/"+tws.Table.ID+"/realtime?mode=pointer", nil)
	if err != nil {
		t.Fatalf("new pointer SSE req: %v", err)
	}
	sseReq.AddCookie(member.Cookie)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("open pointer SSE: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for pointer SSE, got %d", sseResp.StatusCode)
	}
	linesCh := make(chan string, 32)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			linesCh <- sc.Text()
		}
	}()

	// Patch APAC record as Owner -> member's pointer SSE MUST receive pointer_only:true without plaintext!
	patchResp, patchRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+tws.Table.ID+"/records/"+apacRec.ID+"/cells", map[string]any{
		"cells": map[string]any{"title": "APAC-POINTER-HYDRATED-TITLE", "cost_secret": 555},
	})
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH cells failed: %d %s", patchResp.StatusCode, string(patchRaw))
	}

	var ptrPayload string
	deadline := time.After(3 * time.Second)
	for ptrPayload == "" {
		select {
		case line := <-linesCh:
			if strings.HasPrefix(line, "data: ") && strings.Contains(line, apacRec.ID) {
				ptrPayload = strings.TrimPrefix(line, "data: ")
			}
		case <-deadline:
			t.Fatalf("timed out waiting for pointer SSE frame")
		}
	}
	sseCancel()

	if strings.Contains(ptrPayload, "APAC-POINTER-HYDRATED-TITLE") || strings.Contains(ptrPayload, "cost_secret") || strings.Contains(ptrPayload, `"changed_fields"`) {
		t.Fatalf("pointer SSE leaked plaintext or sensitive key: %s", ptrPayload)
	}
	var ptrEnv coretables.RealtimeEnvelope
	if err := json.Unmarshal([]byte(ptrPayload), &ptrEnv); err != nil {
		t.Fatalf("unmarshal pointer SSE frame: %v", err)
	}
	if !ptrEnv.PointerOnly || ptrEnv.RecordID != apacRec.ID || len(ptrEnv.ChangedKeys) != 1 || ptrEnv.ChangedKeys[0] != "title" {
		t.Fatalf("unexpected pointer SSE envelope: %+v", ptrEnv)
	}

	// 2. POST /api/v1/tables/{id}/records:mget — limit > 200 returns 400!
	tooMany := make([]string, 201)
	for i := range tooMany {
		tooMany[i] = uuid.NewString()
	}
	overResp, _ := tk.AuthRequest(t, member, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/records:mget", map[string]any{
		"record_ids": tooMany,
	})
	if overResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for >200 record_ids in records:mget, got %d", overResp.StatusCode)
	}

	verifyMGetAndSearch := func(tier string) {
		t.Helper()
		if _, err := tblStore.RebuildTableSearchIndex(ctx, tws.Table.ID); err != nil {
			t.Fatalf("[%s] RebuildTableSearchIndex: %v", tier, err)
		}

		// Member calls records:mget with BOTH APAC + EU IDs -> receives ONLY APAC (with PSP + Sensitive stripped), EU in missing_ids!
		mgetResp, mgetRaw := tk.AuthRequest(t, member, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/records:mget", map[string]any{
			"record_ids": []string{apacRec.ID, euRec.ID},
		})
		if mgetResp.StatusCode != http.StatusOK {
			t.Fatalf("[%s] POST records:mget failed: %d %s", tier, mgetResp.StatusCode, string(mgetRaw))
		}
		var mgetBody struct {
			Items      []coretables.Record `json:"items"`
			MissingIDs []string            `json:"missing_ids"`
		}
		if err := json.Unmarshal(mgetRaw, &mgetBody); err != nil {
			t.Fatalf("[%s] decode records:mget: %v", tier, err)
		}
		if len(mgetBody.Items) != 1 || mgetBody.Items[0].ID != apacRec.ID {
			t.Fatalf("[%s] records:mget OSP leak! items=%+v", tier, mgetBody.Items)
		}
		if len(mgetBody.MissingIDs) != 1 || mgetBody.MissingIDs[0] != euRec.ID {
			t.Fatalf("[%s] expected EU row in missing_ids, got %v", tier, mgetBody.MissingIDs)
		}
		got := mgetBody.Items[0]
		if got.Data["title"] != "APAC-POINTER-HYDRATED-TITLE" || got.Data["cost_usd"] != "***" {
			t.Fatalf("[%s] records:mget unexpected hydrated data: %+v", tier, got.Data)
		}
		if _, leaked := got.Data["margin_pct"]; leaked {
			t.Fatalf("[%s] records:mget leaked PSP-stripped margin_pct", tier)
		}
		if _, leaked := got.Data["cost_secret"]; leaked {
			t.Fatalf("[%s] records:mget leaked Sensitive cost_secret", tier)
		}

		// Member calls POST /api/v1/tables/{id}/records:search -> receives scored hit for APAC, zero leak for EU/Sensitive!
		srResp, srRaw := tk.AuthRequest(t, member, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/records:search", map[string]any{
			"query":      "HYDRATED",
			"limit":      10,
			"index_only": true,
		})
		if srResp.StatusCode != http.StatusOK {
			t.Fatalf("[%s] POST records:search failed: %d %s", tier, srResp.StatusCode, string(srRaw))
		}
		var srBody struct {
			Items []coretables.TableRecordHit `json:"items"`
			Total int                         `json:"total"`
		}
		if err := json.Unmarshal(srRaw, &srBody); err != nil {
			t.Fatalf("[%s] decode records:search: %v", tier, err)
		}
		if srBody.Total != 1 || len(srBody.Items) != 1 || srBody.Items[0].RecordID != apacRec.ID || srBody.Items[0].Score <= 0 || srBody.Items[0].MatchSnippet == "" {
			t.Fatalf("[%s] unexpected records:search output: %+v", tier, srBody)
		}
	}

	verifyMGetAndSearch("tier1-jsonb")

	// Promote to Tier-2 physical table and re-verify records:mget + records:search!
	promoResp, promoRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/promote-physical", nil)
	if promoResp.StatusCode != http.StatusOK {
		t.Fatalf("promote-physical failed: %d %s", promoResp.StatusCode, string(promoRaw))
	}
	verifyMGetAndSearch("tier2-physical")
}
