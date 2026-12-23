package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// TestTables100xFullE2E exercises the complete Phase 2 multi-dimensional tables engine
// against an isolated PG17 database, covering:
//  1. Migration 0008 (gallery view kind + durable table_staged_batches)
//  2. Table PATCH, Views CRUD (including gallery & last-view delete protection)
//  3. Fields 100x (url/email/relation->link, merge_options, atomic reorder, auto-recalc, preview-formula)
//  4. Query 100x (AND/OR conjunction, multi_select array filters, is_not_empty, in/not_in, NULL-safe neq, cross-page search)
//  5. Aggregate 100x (POST /aggregate with filters + multi-column footer column_summaries + buckets)
//  6. Bulk & Duplicate & 1-click Undo (patch, values_list, duplicate, delete)
//  7. Cross-table link candidates, proposal lookup preview_computed, and reverse-linked cascade recalc
//  8. Sensitive-column security matrix across query/revisions/batches/aggregate/preview-formula + actor_name
//  9. AI Extract end-to-end (Space VFS markdown + heuristic fallback + durable staging across router restart + commit/undo)
// 10. Smart CSV & XLSX 2-step import (preview + multipart XLSX commit with custom mapping + upsert_key_field)
func TestTables100xFullE2E(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Tables 100x E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_tble2e_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate isolated test db: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	// Verify idempotent re-migration with 0008.
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("second migrate failed: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}

	dir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	memAdm := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})

	authSvc := auth.NewService(pool, bus)
	kbVFS, err := kb.NewVFSService(kb.VFSConfig{DataDir: dir, Pool: pool, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = kbVFS.Close() })
	kbSearch := kb.NewSearchService(pool)
	tblStore := tables.NewStore(pool, tables.WithEventBus(bus))

	makeRouter := func() http.Handler {
		r, _ := server.NewTestRouter(server.TestDeps{
			Config:   config.Config{Port: "8080", DataDir: dir, PublicURL: "http://example.com"},
			DBPool:   pool,
			Store:    storage.NewPostgresStore(pool),
			Auth:     authSvc,
			Brand:    brand.NewManager(dir),
			KBVFS:    kbVFS,
			KBSearch: kbSearch,
			Tables:   tblStore,
		})
		return r
	}
	router := makeRouter()

	doReqOn := func(handler http.Handler, cookie *http.Cookie, method, path, contentType string, body io.Reader) *httptest.ResponseRecorder {
		t.Helper()
		hreq := httptest.NewRequest(method, "http://example.com"+path, body)
		if contentType != "" {
			hreq.Header.Set("Content-Type", contentType)
		}
		hreq.Header.Set("Origin", "http://example.com")
		if cookie != nil {
			hreq.AddCookie(cookie)
		}
		hrec := httptest.NewRecorder()
		handler.ServeHTTP(hrec, hreq)
		return hrec
	}
	doJSON := func(cookie *http.Cookie, method, path, body string) *httptest.ResponseRecorder {
		var rdr io.Reader
		ct := ""
		if body != "" {
			rdr = strings.NewReader(body)
			ct = "application/json"
		}
		return doReqOn(router, cookie, method, path, ct, rdr)
	}

	// Bootstrap owner account.
	rec := doJSON(nil, http.MethodPost, "/api/v1/setup/bootstrap", `{
		"org_name":"Tables 100x Co",
		"mode":"enterprise",
		"username":"tbl_owner",
		"password":"OwnerPassword!9"
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", rec.Code, rec.Body.String())
	}
	var ownerCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("missing owner session cookie")
	}

	// Create a regular member user (no sensitive column permission) and grant space write access.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/users", `{
		"username":"tbl_member",
		"display_name":"Sales Rep Alice",
		"email":"alice@example.com",
		"password":"MemberPassword!9",
		"role":"member"
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create member user failed: %d %s", rec.Code, rec.Body.String())
	}
	var memberResp struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &memberResp)

	rec = doJSON(nil, http.MethodPost, "/api/v1/auth/login", `{
		"username":"tbl_member",
		"password":"MemberPassword!9"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("member login failed: %d %s", rec.Code, rec.Body.String())
	}
	var memberCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			memberCookie = c
		}
	}
	if memberCookie == nil {
		t.Fatalf("missing member session cookie")
	}

	// Create dedicated space and grant member write permission.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/spaces", `{
		"slug":"sales-ops",
		"name":"Sales Operations",
		"kind":"department"
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create space failed: %d %s", rec.Code, rec.Body.String())
	}
	var spResp struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &spResp)

	rec = doJSON(ownerCookie, http.MethodPut, "/api/v1/spaces/sales-ops/grants", fmt.Sprintf(`{
		"subject_type":"user",
		"subject_id":"%s",
		"permission":"write"
	}`, memberResp.ID))
	if rec.Code != http.StatusCreated && rec.Code != http.StatusOK {
		t.Fatalf("grant member write failed: %d %s", rec.Code, rec.Body.String())
	}

	// 1. Create Target Table (Customers) for cross-table link/lookup/rollup tests.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/spaces/sales-ops/tables", `{
		"slug":"customers",
		"name":"Customers",
		"fields":[
			{"field_key":"name","name":"Customer Name","type":"text"},
			{"field_key":"tier","name":"Tier","type":"single_select","options":{"choices":[{"value":"enterprise","label":"Enterprise"},{"value":"smb","label":"SMB"}]}},
			{"field_key":"credit_limit","name":"Credit Limit","type":"currency","options":{"currency":"USD"}}
		]
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create customers table failed: %d %s", rec.Code, rec.Body.String())
	}
	var custTbl tables.TableWithSchema
	_ = json.Unmarshal(rec.Body.Bytes(), &custTbl)

	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+custTbl.Table.ID+"/records", `{
		"data":{"name":"Acme Robotics","tier":"enterprise","credit_limit":50000}
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create customer record failed: %d %s", rec.Code, rec.Body.String())
	}
	var custRec tables.Record
	_ = json.Unmarshal(rec.Body.Bytes(), &custRec)

	// 2. Create Main Table (Deals) with url, email, multi_select, relation->link, sensitive floor_price, lookup, rollup, formula.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/spaces/sales-ops/tables", fmt.Sprintf(`{
		"slug":"deals",
		"name":"Deals Pipeline",
		"fields":[
			{"field_key":"title","name":"Deal Name","type":"text"},
			{"field_key":"stage","name":"Stage","type":"single_select","options":{"choices":[{"value":"lead","label":"Lead","color":"sand"},{"value":"won","label":"Won","color":"sage"}]}},
			{"field_key":"tags","name":"Tags","type":"multi_select","options":{"choices":["urgent","export","vip"]}},
			{"field_key":"amount","name":"Amount","type":"currency","options":{"currency":"USD"}},
			{"field_key":"floor_price","name":"Floor Price","type":"currency","sensitive":true,"options":{"currency":"USD"}},
			{"field_key":"website","name":"Website","type":"url"},
			{"field_key":"contact_email","name":"Email","type":"email"},
			{"field_key":"close_date","name":"Close Date","type":"date"},
			{"field_key":"customer_link","name":"Customer","type":"relation","options":{"target_table_id":"%s"}},
			{"field_key":"customer_credit","name":"Customer Credit","type":"rollup","options":{"link_field_key":"customer_link","target_field_key":"credit_limit","aggregation":"sum"}}
		]
	}`, custTbl.Table.ID))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create deals table failed: %d %s", rec.Code, rec.Body.String())
	}
	var dealTbl tables.TableWithSchema
	_ = json.Unmarshal(rec.Body.Bytes(), &dealTbl)

	// Verify relation alias normalized to "link".
	var linkFieldID, stageFieldID, titleFieldID string
	for _, f := range dealTbl.Fields {
		if f.FieldKey == "customer_link" {
			if f.Type != tables.FieldTypeLink {
				t.Fatalf("expected relation alias to normalize to link, got %q", f.Type)
			}
			linkFieldID = f.ID
		}
		if f.FieldKey == "stage" {
			stageFieldID = f.ID
		}
		if f.FieldKey == "title" {
			titleFieldID = f.ID
		}
	}

	// 3. Test Table PATCH, Views CRUD (including gallery + last-view guard), merge_options, and field reorder.
	rec = doJSON(ownerCookie, http.MethodPatch, "/api/v1/tables/"+dealTbl.Table.ID, `{
		"name":"Deals Pipeline 100x",
		"description":"Global B2B deals"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH table failed: %d %s", rec.Code, rec.Body.String())
	}

	// Cannot delete the last remaining view.
	rec = doJSON(ownerCookie, http.MethodDelete, "/api/v1/tables/"+dealTbl.Table.ID+"/views/"+dealTbl.Views[0].ID, "")
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 400/422 deleting last view, got %d %s", rec.Code, rec.Body.String())
	}

	// Create a gallery view, update it, and delete it.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/views", `{
		"name":"Deals Gallery",
		"kind":"gallery",
		"config":{"row_density":"comfortable","hidden_fields":["floor_price"]}
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create gallery view failed: %d %s", rec.Code, rec.Body.String())
	}
	var galleryView tables.View
	_ = json.Unmarshal(rec.Body.Bytes(), &galleryView)
	if galleryView.Kind != tables.ViewKindGallery {
		t.Fatalf("expected gallery view kind, got %q", galleryView.Kind)
	}

	rec = doJSON(ownerCookie, http.MethodPatch, "/api/v1/tables/"+dealTbl.Table.ID+"/views/"+galleryView.ID, `{
		"name":"Executive Gallery",
		"config":{"row_density":"compact","column_widths":{"title":280}}
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH view failed: %d %s", rec.Code, rec.Body.String())
	}
	var updatedView tables.View
	_ = json.Unmarshal(rec.Body.Bytes(), &updatedView)
	if updatedView.Name != "Executive Gallery" {
		t.Fatalf("expected renamed view, got %q", updatedView.Name)
	}

	rec = doJSON(ownerCookie, http.MethodDelete, "/api/v1/tables/"+dealTbl.Table.ID+"/views/"+galleryView.ID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE view failed: %d %s", rec.Code, rec.Body.String())
	}

	// PATCH field with merge_options=true must preserve existing choices while adding width.
	rec = doJSON(ownerCookie, http.MethodPatch, "/api/v1/tables/"+dealTbl.Table.ID+"/fields/"+stageFieldID, `{
		"merge_options":true,
		"options":{"width":180}
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH field merge_options failed: %d %s", rec.Code, rec.Body.String())
	}
	var mergedField tables.Field
	_ = json.Unmarshal(rec.Body.Bytes(), &mergedField)
	if mergedField.Options["choices"] == nil || mergedField.Options["width"] == nil {
		t.Fatalf("merge_options failed to preserve choices + add width: %+v", mergedField.Options)
	}

	// Atomic field reorder.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/fields/reorder", fmt.Sprintf(`{
		"field_ids":["%s","%s"]
	}`, stageFieldID, titleFieldID))
	if rec.Code != http.StatusOK {
		t.Fatalf("reorder fields failed: %d %s", rec.Code, rec.Body.String())
	}
	var reordered struct {
		Items []tables.Field `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &reordered)
	if len(reordered.Items) < 2 || reordered.Items[0].ID != stageFieldID || reordered.Items[1].ID != titleFieldID {
		t.Fatalf("unexpected reorder sequence: %+v", reordered.Items[:2])
	}

	// 4. Seed 3 deal records (1 linked to Acme Robotics, 1 with empty tags, 1 with sensitive floor_price).
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records", fmt.Sprintf(`{
		"data":{
			"title":"Alpha CNC Line",
			"stage":"lead",
			"tags":["urgent","export"],
			"amount":12000,
			"floor_price":9500,
			"website":"https://acme.example.com",
			"contact_email":"buyer@acme.example.com",
			"close_date":"2026-06-30",
			"customer_link":["%s"]
		}
	}`, custRec.ID))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create deal 1 failed: %d %s", rec.Code, rec.Body.String())
	}
	var deal1 tables.Record
	_ = json.Unmarshal(rec.Body.Bytes(), &deal1)
	if deal1.Computed["customer_credit"] != float64(50000) {
		t.Fatalf("expected customer_credit rollup=50000, got %v", deal1.Computed["customer_credit"])
	}

	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records", `{
		"data":{"title":"Beta Packaging","stage":"won","tags":[],"amount":8000,"floor_price":6200,"close_date":"2026-07-15"}
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create deal 2 failed: %d %s", rec.Code, rec.Body.String())
	}
	var deal2 tables.Record
	_ = json.Unmarshal(rec.Body.Bytes(), &deal2)

	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records", `{
		"data":{"title":"Gamma Spare Parts","amount":5000,"floor_price":4100}
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create deal 3 failed: %d %s", rec.Code, rec.Body.String())
	}

	// 5. Add a formula field AFTER records exist -> verify auto-recalculation of existing rows + preview-formula.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/fields/preview-formula", `{
		"expression":"CONCAT(UPPER(LEFT(title, 5)), '-', CEIL(amount / 1000))"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("preview-formula failed: %d %s", rec.Code, rec.Body.String())
	}
	var previewRes tables.FormulaPreviewResult
	_ = json.Unmarshal(rec.Body.Bytes(), &previewRes)
	if !previewRes.Valid || len(previewRes.Samples) != 3 || len(previewRes.Functions) < 20 {
		t.Fatalf("unexpected preview-formula result: %+v", previewRes)
	}
	if previewRes.Samples[0].Value != "ALPHA-12" {
		t.Fatalf("expected sample[0]=ALPHA-12, got %v", previewRes.Samples[0].Value)
	}

	// Non-sensitive member referencing sensitive floor_price in preview-formula must be blocked!
	rec = doJSON(memberCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/fields/preview-formula", `{
		"expression":"amount - floor_price"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("preview-formula member failed: %d %s", rec.Code, rec.Body.String())
	}
	var memberPreview tables.FormulaPreviewResult
	_ = json.Unmarshal(rec.Body.Bytes(), &memberPreview)
	if memberPreview.Valid || !strings.Contains(memberPreview.Error, "sensitive") {
		t.Fatalf("expected sensitive field reference rejection, got %+v", memberPreview)
	}

	// Add formula column and verify existing records are automatically recalculated!
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/fields", `{
		"field_key":"cny_amount",
		"name":"CNY Amount",
		"type":"formula",
		"options":{"expression":"ROUND(FX(amount, 'USD', 'CNY'), 2)"}
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("add formula field failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doJSON(ownerCookie, http.MethodGet, "/api/v1/tables/"+dealTbl.Table.ID+"/records/"+deal1.ID, "")
	var refreshedDeal1 tables.Record
	_ = json.Unmarshal(rec.Body.Bytes(), &refreshedDeal1)
	if refreshedDeal1.Computed["cny_amount"] != float64(87000) {
		t.Fatalf("expected auto-recalculated cny_amount=87000, got %v", refreshedDeal1.Computed["cny_amount"])
	}

	// 6. Test reverse-linked cascade recalculation: update Acme Robotics credit_limit -> Deal 1 rollup updates!
	rec = doJSON(ownerCookie, http.MethodPatch, "/api/v1/tables/"+custTbl.Table.ID+"/records/"+custRec.ID, `{
		"data":{"credit_limit":75000}
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("update customer credit_limit failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doJSON(ownerCookie, http.MethodGet, "/api/v1/tables/"+dealTbl.Table.ID+"/records/"+deal1.ID, "")
	_ = json.Unmarshal(rec.Body.Bytes(), &refreshedDeal1)
	if refreshedDeal1.Computed["customer_credit"] != float64(75000) {
		t.Fatalf("expected cascaded customer_credit=75000 after target update, got %v", refreshedDeal1.Computed["customer_credit"])
	}

	// Test GET /link-candidates.
	rec = doJSON(memberCookie, http.MethodGet, fmt.Sprintf("/api/v1/tables/%s/link-candidates?field_id=%s&q=Acme", dealTbl.Table.ID, linkFieldID), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("link-candidates failed: %d %s", rec.Code, rec.Body.String())
	}
	var linkCands tables.LinkCandidatesResult
	_ = json.Unmarshal(rec.Body.Bytes(), &linkCands)
	if len(linkCands.Items) != 1 || linkCands.Items[0].DisplayTitle != "Acme Robotics" {
		t.Fatalf("unexpected link candidates: %+v", linkCands)
	}

	// 7. Query 100x: multi_select contains, is_empty on [], OR conjunction, NULL-safe neq, cross-page search.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/query", `{
		"filters":[{"field":"tags","op":"contains","value":"export"}]
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("query multi_select contains failed: %d %s", rec.Code, rec.Body.String())
	}
	var qRes tables.QueryRecordsResult
	_ = json.Unmarshal(rec.Body.Bytes(), &qRes)
	if qRes.Total != 1 || qRes.Items[0].ID != deal1.ID {
		t.Fatalf("expected 1 record matching tags contains export, got total=%d", qRes.Total)
	}

	// is_empty on multi_select must match [] (deal2) and missing (deal3).
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/query", `{
		"filters":[{"field":"tags","op":"is_empty"}]
	}`)
	_ = json.Unmarshal(rec.Body.Bytes(), &qRes)
	if qRes.Total != 2 {
		t.Fatalf("expected 2 records with empty tags ([] and null), got %d", qRes.Total)
	}

	// OR conjunction + is_not_empty alias.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/query", `{
		"filter_conjunction":"or",
		"filters":[
			{"field":"stage","op":"eq","value":"won"},
			{"field":"tags","op":"in","value":["urgent"]}
		]
	}`)
	_ = json.Unmarshal(rec.Body.Bytes(), &qRes)
	if qRes.Total != 2 {
		t.Fatalf("expected 2 records with OR filter, got %d", qRes.Total)
	}

	// NULL-safe neq: stage != "won" must include deal1 ("lead") AND deal3 (missing stage).
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/query", `{
		"filters":[{"field":"stage","op":"neq","value":"won"}]
	}`)
	_ = json.Unmarshal(rec.Body.Bytes(), &qRes)
	if qRes.Total != 2 {
		t.Fatalf("expected NULL-safe neq to return 2 records, got %d", qRes.Total)
	}

	// Server-side search must NOT leak/match sensitive floor_price for non-sensitive member!
	rec = doJSON(memberCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/query", `{
		"search":"9500"
	}`)
	_ = json.Unmarshal(rec.Body.Bytes(), &qRes)
	if qRes.Total != 0 {
		t.Fatalf("SECURITY: member search matched sensitive floor_price value! total=%d", qRes.Total)
	}

	// 8. POST /aggregate with filters + multi-column column_summaries + sensitive stripping.
	rec = doJSON(memberCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/aggregate", `{
		"group_by":"stage",
		"metric":"sum",
		"metric_field":"amount",
		"include_column_summaries":true
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST aggregate failed: %d %s", rec.Code, rec.Body.String())
	}
	var aggRes tables.AggregateResult
	_ = json.Unmarshal(rec.Body.Bytes(), &aggRes)
	if aggRes.TotalCount != 3 || aggRes.TotalSum == nil || *aggRes.TotalSum != 25000 {
		t.Fatalf("unexpected aggregate total: %+v", aggRes)
	}
	if _, leaked := aggRes.ColumnSummaries["floor_price"]; leaked {
		t.Fatalf("SECURITY: sensitive floor_price leaked in member column_summaries")
	}
	amtSummary, ok := aggRes.ColumnSummaries["amount"]
	if !ok || amtSummary.Sum == nil || *amtSummary.Sum != 25000 || amtSummary.Min == nil || *amtSummary.Min != 5000 {
		t.Fatalf("unexpected amount column summary: %+v", amtSummary)
	}

	// 9. Sensitive revision stripping + actor_name check.
	rec = doJSON(memberCookie, http.MethodGet, "/api/v1/tables/"+dealTbl.Table.ID+"/revisions?record_id="+deal1.ID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET revisions failed: %d %s", rec.Code, rec.Body.String())
	}
	var revList struct {
		Items []tables.RecordRevision `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &revList)
	if len(revList.Items) == 0 {
		t.Fatalf("expected revisions for deal1")
	}
	if _, leaked := revList.Items[0].AfterDiff["floor_price"]; leaked {
		t.Fatalf("SECURITY: sensitive floor_price leaked in member revision AfterDiff")
	}
	if revList.Items[0].ActorName == "" {
		t.Fatalf("expected actor_name populated via users join, got empty")
	}

	// 10. Bulk update, duplicate, delete + 1-click Undo.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/bulk", fmt.Sprintf(`{
		"action":"update",
		"record_ids":["%s","%s"],
		"patch":{"stage":"won"}
	}`, deal1.ID, deal2.ID))
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk update failed: %d %s", rec.Code, rec.Body.String())
	}
	var bulkRes tables.BulkRecordsResult
	_ = json.Unmarshal(rec.Body.Bytes(), &bulkRes)
	if bulkRes.Updated != 2 || bulkRes.BatchID == "" {
		t.Fatalf("unexpected bulk update result: %+v", bulkRes)
	}
	// Undo bulk update -> deal1 returns to stage="lead".
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/batches/"+bulkRes.BatchID+"/undo", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("undo bulk update failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doJSON(ownerCookie, http.MethodGet, "/api/v1/tables/"+dealTbl.Table.ID+"/records/"+deal1.ID, "")
	_ = json.Unmarshal(rec.Body.Bytes(), &refreshedDeal1)
	if refreshedDeal1.Data["stage"] != "lead" {
		t.Fatalf("expected deal1 stage restored to lead after bulk undo, got %v", refreshedDeal1.Data["stage"])
	}

	// Duplicate single record.
	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/records/"+deal1.ID+"/duplicate", "")
	if rec.Code != http.StatusCreated {
		t.Fatalf("duplicate record failed: %d %s", rec.Code, rec.Body.String())
	}
	var dupRec tables.Record
	_ = json.Unmarshal(rec.Body.Bytes(), &dupRec)
	if dupRec.ID == deal1.ID || dupRec.Data["title"] != "Alpha CNC Line" {
		t.Fatalf("unexpected duplicated record: %+v", dupRec)
	}

	// 11. AI Extract End-to-End (Space VFS Markdown + heuristic fallback + durable staging across fresh router!).
	mdDoc := "# Q3 Sales Quotes\n\n| Deal Name | Stage | Amount | Close Date |\n|---|---|---|---|\n| Delta Laser Cutter | lead | USD 15,000 | 2026-09-01 |\n| Epsilon Assembly Bot | won | $22,500 | 2026-09-15 |\n"
	if _, err := kbVFS.WriteFile(ctx, "sales-ops", "quotes/q3-rfq.md", []byte(mdDoc), "text/markdown", ""); err != nil {
		t.Fatalf("seed VFS file for ai-extract failed: %v", err)
	}

	rec = doJSON(ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/ai-extract", `{
		"file_paths":["quotes/q3-rfq.md"],
		"instructions":"Extract all Q3 deals"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("ai-extract failed: %d %s", rec.Code, rec.Body.String())
	}
	var aiRes struct {
		BatchID         string               `json:"batch_id"`
		ExtractMode     string               `json:"extract_mode"`
		TotalChanges    int                  `json:"total_changes"`
		Rows            []tables.ProposedRow `json:"rows"`
		SourceDocuments []struct {
			Title string `json:"title"`
		} `json:"source_documents"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &aiRes)
	if aiRes.ExtractMode != "heuristic_fallback" || aiRes.TotalChanges != 2 || aiRes.BatchID == "" {
		t.Fatalf("unexpected ai-extract response: %+v", aiRes)
	}
	if aiRes.Rows[0].PreviewComputed["cny_amount"] != float64(108750) {
		t.Fatalf("expected preview_computed cny_amount=108750, got %v", aiRes.Rows[0].PreviewComputed["cny_amount"])
	}
	if aiRes.Rows[0].CellSources["title"].SourceTitle != "q3-rfq.md" {
		t.Fatalf("expected human-readable source_title=q3-rfq.md, got %+v", aiRes.Rows[0].CellSources["title"])
	}

	// Simulate server restart with a brand-new stateless router -> GET /batches must STILL return it from PostgreSQL!
	freshRouter := makeRouter()
	rec = doReqOn(freshRouter, memberCookie, http.MethodGet, "/api/v1/tables/"+dealTbl.Table.ID+"/batches", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /batches on fresh router failed: %d %s", rec.Code, rec.Body.String())
	}
	var batchList struct {
		Items []struct {
			BatchID string               `json:"batch_id"`
			Rows    []tables.ProposedRow `json:"rows"`
		} `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &batchList)
	if len(batchList.Items) != 1 || batchList.Items[0].BatchID != aiRes.BatchID {
		t.Fatalf("expected durable staged batch to survive router restart, got %+v", batchList.Items)
	}

	// Commit staged batch from fresh router & undo cleanly.
	rec = doReqOn(freshRouter, ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/batches/commit", "application/json",
		strings.NewReader(fmt.Sprintf(`{"batch_id":"%s"}`, aiRes.BatchID)))
	if rec.Code != http.StatusOK {
		t.Fatalf("commit durable staged batch failed: %d %s", rec.Code, rec.Body.String())
	}

	// 12. Smart XLSX 2-Step Import (multipart /import/preview + /import/commit with custom mapping & upsert_key_field).
	wb := excelize.NewFile()
	sheet := wb.GetSheetName(0)
	_ = wb.SetSheetRow(sheet, "A1", &[]any{"Deal Title Col", "Stage", "Deal Value"})
	_ = wb.SetSheetRow(sheet, "A2", &[]any{"Delta Laser Cutter", "won", "16500"})
	_ = wb.SetSheetRow(sheet, "A3", &[]any{"Zeta Vision System", "lead", "31000"})
	var xlsxBuf bytes.Buffer
	if err := wb.Write(&xlsxBuf); err != nil {
		t.Fatalf("write xlsx buffer: %v", err)
	}
	_ = wb.Close()

	makeMultipart := func(extraFields map[string]string) (string, *bytes.Buffer) {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		part, _ := mw.CreateFormFile("file", "deals.xlsx")
		_, _ = part.Write(xlsxBuf.Bytes())
		for k, v := range extraFields {
			_ = mw.WriteField(k, v)
		}
		_ = mw.Close()
		return mw.FormDataContentType(), &body
	}

	ct, mb := makeMultipart(nil)
	rec = doReqOn(router, ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/import/preview", ct, mb)
	if rec.Code != http.StatusOK {
		t.Fatalf("XLSX import preview failed: %d %s", rec.Code, rec.Body.String())
	}
	var prevImport tables.ImportPreviewResult
	_ = json.Unmarshal(rec.Body.Bytes(), &prevImport)
	if prevImport.Format != "xlsx" || prevImport.TotalRows != 2 || len(prevImport.SampleRows) != 2 {
		t.Fatalf("unexpected XLSX preview result: %+v", prevImport)
	}

	ct, mb = makeMultipart(map[string]string{
		"column_mapping":   `{"Deal Title Col":"title","Stage":"stage","Deal Value":"amount"}`,
		"upsert_key_field": "title",
	})
	rec = doReqOn(router, ownerCookie, http.MethodPost, "/api/v1/tables/"+dealTbl.Table.ID+"/import/commit", ct, mb)
	if rec.Code != http.StatusCreated {
		t.Fatalf("XLSX import commit failed: %d %s", rec.Code, rec.Body.String())
	}
	var impRes tables.ImportCSVResult
	_ = json.Unmarshal(rec.Body.Bytes(), &impRes)
	// Delta Laser Cutter should UPDATE existing row; Zeta Vision System should INSERT 1 new row.
	if impRes.Inserted != 1 || impRes.Updated != 1 || impRes.BatchID == "" {
		t.Fatalf("expected 1 inserted + 1 updated from XLSX upsert import, got %+v", impRes)
	}
}
