package tables_test

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/xuri/excelize/v2"

	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func doRawRequest(
	t *testing.T,
	tk *testkernel.TestKernel,
	actor testkernel.TestActor,
	method, path, contentType string,
	body []byte,
) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, tk.BaseURL+path, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new raw request %s %s: %v", method, path, err)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if actor.Cookie != nil {
		req.AddCookie(actor.Cookie)
		req.Header.Set("Origin", tk.BaseURL)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do raw request %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp, raw
}

func buildMultipart(t *testing.T, fields map[string]string, fileField, fileName string, fileBytes []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("write multipart field %s: %v", k, err)
		}
	}
	if fileField != "" {
		fw, err := mw.CreateFormFile(fileField, fileName)
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		if _, err := fw.Write(fileBytes); err != nil {
			t.Fatalf("write form file: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	return buf.Bytes(), mw.FormDataContentType()
}

func TestTablesHTTP_IsolatedBrickFullContract(t *testing.T) {
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	tk.AssertZeroL3Tables(t)

	ctx := context.Background()
	if err := coretables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = coretables.NewStore(tk.Pool)
	h.Gateway = tk.GatewayStore

	// Seed space and RBAC actors: owner, editor (write), viewer (read), outsider (none).
	sp := tk.CreateSpace(t, "sales", "Sales Space")
	editor := tk.CreateUser(t, "tbeditor", "tbeditor@test.local", "EditorPass!2026", "member")
	viewer := tk.CreateUser(t, "tbviewer", "tbviewer@test.local", "ViewerPass!2026", "member")
	outsider := tk.CreateUser(t, "tboutsider", "tboutsider@test.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, editor.User.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, viewer.User.ID, "read")

	// 1. Create target table (suppliers) and main table (deals) + verify RBAC 403.
	resp, raw := tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/spaces/sales/tables", map[string]any{"name": "Forbidden"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer create table expected 403, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/sales/tables", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider list space tables expected 403, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/sales/tables", map[string]any{
		"slug": "suppliers",
		"name": "Suppliers",
		"fields": []map[string]any{
			{"field_key": "company", "name": "Company", "type": "text"},
			{"field_key": "score", "name": "Score", "type": "number"},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create suppliers expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var supSchema coretables.TableWithSchema
	if err := json.Unmarshal(raw, &supSchema); err != nil {
		t.Fatalf("decode suppliers schema: %v", err)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+supSchema.Table.ID+"/records", map[string]any{
		"data": map[string]any{"company": "Acme Factory", "score": 95},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("seed supplier record expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var supRec coretables.Record
	_ = json.Unmarshal(raw, &supRec)

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/sales/tables", map[string]any{
		"slug":        "deals",
		"name":        "Deals",
		"description": "Quarterly deals",
		"fields": []map[string]any{
			{"field_key": "title", "name": "Title", "type": "text"},
			{"field_key": "region", "name": "Region", "type": "single_select"},
			{"field_key": "amount", "name": "Amount", "type": "currency"},
			{"field_key": "secret_cost", "name": "Secret Cost", "type": "currency", "sensitive": true},
			{"field_key": "supplier", "name": "Supplier", "type": "link", "options": map[string]any{"target_table_id": supSchema.Table.ID}},
			{"field_key": "margin", "name": "Margin", "type": "formula", "options": map[string]any{"expression": "amount - secret_cost"}},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create deals expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var dealsSchema coretables.TableWithSchema
	_ = json.Unmarshal(raw, &dealsSchema)
	dealsID := dealsSchema.Table.ID

	// 2. List tables (global + ?space=sales + space route) and GetTableSchema.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/tables?space=sales", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), dealsID) {
		t.Fatalf("list tables?space=sales failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/tables?space=sales", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider list tables?space=sales expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/spaces/sales/tables", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), dealsID) {
		t.Fatalf("viewer list space tables failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("viewer get table schema expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/tables/"+dealsID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider get table schema expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/tables/"+uuid.NewString(), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing table expected 404, got %d", resp.StatusCode)
	}

	// 3. UpdateTable + Views CRUD.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+dealsID, map[string]any{
		"name":        "Enterprise Deals",
		"description": "Updated",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Enterprise Deals") {
		t.Fatalf("update table failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, viewer, http.MethodPatch, "/api/v1/tables/"+dealsID, map[string]any{"name": "Hack"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer update table expected 403, got %d", resp.StatusCode)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/views", map[string]any{
		"name":   "Pipeline Kanban",
		"kind":   "kanban",
		"config": map[string]any{"group_by": "region"},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create view failed: %d %s", resp.StatusCode, raw)
	}
	var view2 coretables.View
	_ = json.Unmarshal(raw, &view2)

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+dealsID+"/views/"+view2.ID, map[string]any{
		"name": "Updated Kanban",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Updated Kanban") {
		t.Fatalf("update view failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, viewer, http.MethodDelete, "/api/v1/tables/"+dealsID+"/views/"+view2.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer delete view expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/tables/"+dealsID+"/views/"+view2.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner delete view expected 200, got %d", resp.StatusCode)
	}

	// 4. Fields CRUD, Reorder, Impact, ToggleFieldIndex, DeleteField.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields", map[string]any{
		"field_key": "notes",
		"name":      "Notes",
		"type":      "text",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("add field failed: %d %s", resp.StatusCode, raw)
	}
	var notesFld coretables.Field
	_ = json.Unmarshal(raw, &notesFld)

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+dealsID+"/fields/"+notesFld.ID, map[string]any{
		"name": "Deal Notes",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Deal Notes") {
		t.Fatalf("update field failed: %d %s", resp.StatusCode, raw)
	}

	// Check impact on amount (referenced by margin formula) -> delete without force returns 409.
	amountFieldID := dealsSchema.Fields[2].ID
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/fields/"+amountFieldID+"/impact", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"has_impact":true`) {
		t.Fatalf("field impact expected has_impact=true, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/tables/"+dealsID+"/fields/"+amountFieldID, nil)
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "FIELD_HAS_DEPENDENTS") {
		t.Fatalf("delete dependent field expected 409 FIELD_HAS_DEPENDENTS, got %d: %s", resp.StatusCode, raw)
	}

	// Reorder fields
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields/reorder", map[string]any{
		"field_ids": []string{notesFld.ID, dealsSchema.Fields[0].ID},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reorder fields failed: %d %s", resp.StatusCode, raw)
	}

	// ToggleFieldIndex: non-admin editor gets 403; owner enables & disables index.
	resp, _ = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields/"+notesFld.ID+"/index", map[string]any{"enable": true})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("editor toggle index expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields/"+notesFld.ID+"/index", map[string]any{"enable": true})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"indexed":true`) {
		t.Fatalf("owner enable index failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields/"+notesFld.ID+"/index", map[string]any{"enable": false})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"indexed":false`) {
		t.Fatalf("owner disable index failed: %d %s", resp.StatusCode, raw)
	}

	// Delete non-dependent notes field
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/tables/"+dealsID+"/fields/"+notesFld.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete notes field expected 200, got %d", resp.StatusCode)
	}

	// 5. Records CRUD + Sensitive Stripping + Optimistic Lock + Duplicate + Bulk + SoftDelete.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/records", map[string]any{
		"data": map[string]any{
			"title":       "Deal Alpha",
			"region":      "US",
			"amount":      1000.0,
			"secret_cost": 400.0,
			"supplier":    []string{supRec.ID},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create record expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var rec1 coretables.Record
	_ = json.Unmarshal(raw, &rec1)
	if rec1.Data["secret_cost"] != 400.0 {
		t.Fatalf("owner should see secret_cost, got %+v", rec1.Data)
	}

	// Editor creates record -> sensitive stripped in response for non-admin member!
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+dealsID+"/records", map[string]any{
		"data": map[string]any{"title": "Deal Beta", "region": "EU", "amount": 500.0, "secret_cost": 200.0},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("editor create record expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var rec2 coretables.Record
	_ = json.Unmarshal(raw, &rec2)
	if _, leaked := rec2.Data["secret_cost"]; leaked {
		t.Fatalf("editor create response leaked secret_cost: %+v", rec2.Data)
	}

	// GET /records & GET /records/{id} & POST /records/query (viewer sees stripped sensitive)
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/records?limit=10", nil)
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), `"secret_cost":400`) {
		t.Fatalf("viewer list records failed or leaked sensitive: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/records/"+rec1.ID, nil)
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), "secret_cost") {
		t.Fatalf("viewer get record failed or leaked sensitive: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/records/query", map[string]any{
		"filter": map[string]any{"region": "US"},
		"sort":   []map[string]any{{"field": "amount", "dir": "desc"}},
		"limit":  10,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Deal Alpha") {
		t.Fatalf("query records failed: %d %s", resp.StatusCode, raw)
	}

	// Preview formula (owner sees values; viewer blocked from sensitive reference)
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields/preview-formula", map[string]any{
		"expression":   "amount * 2",
		"sample_limit": 5,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"valid":true`) {
		t.Fatalf("preview formula failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/"+dealsID+"/fields/preview-formula", map[string]any{
		"expression": "secret_cost * 2",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"valid":false`) {
		t.Fatalf("viewer preview sensitive formula expected valid=false, got %d: %s", resp.StatusCode, raw)
	}

	// PATCH record: version conflict 409 + valid update + lock 409
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+dealsID+"/records/"+rec1.ID, map[string]any{
		"data":             map[string]any{"amount": 1200.0},
		"expected_version": 999,
	})
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "VERSION_CONFLICT") {
		t.Fatalf("expected 409 VERSION_CONFLICT, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/tables/"+dealsID+"/records/"+rec1.ID, map[string]any{
		"data":             map[string]any{"amount": 1200.0},
		"expected_version": rec1.DataVersion,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("patch record expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Duplicate, Bulk, Delete record
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/records/"+rec1.ID+"/duplicate", nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("duplicate record expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var dupRec coretables.Record
	_ = json.Unmarshal(raw, &dupRec)

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/records/bulk", map[string]any{
		"action":     "update",
		"record_ids": []string{dupRec.ID},
		"patch":      map[string]any{"region": "APAC"},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"updated":1`) {
		t.Fatalf("bulk records expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/tables/"+dealsID+"/records/"+dupRec.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete record expected 200, got %d", resp.StatusCode)
	}

	// 6. Link candidates & Revisions (with sensitive stripping for viewer).
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/link-candidates?field_id=supplier&q=Acme", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Acme Factory") {
		t.Fatalf("link candidates failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/revisions?record_id="+rec1.ID, nil)
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), "secret_cost") {
		t.Fatalf("viewer revisions failed or leaked secret_cost: %d %s", resp.StatusCode, raw)
	}

	// 7. Batches: Propose -> List -> Delete, then Propose -> Commit (by proposal_id) -> Undo.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/batches/propose", map[string]any{
		"summary": "Discardable proposal",
		"operations": []map[string]any{
			{"data": map[string]any{"title": "Deal Temp", "region": "US", "amount": 300.0, "secret_cost": 100.0}},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("propose batch 1 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var prop1 struct {
		ProposalID string `json:"proposal_id"`
	}
	_ = json.Unmarshal(raw, &prop1)

	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/batches", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), prop1.ProposalID) || strings.Contains(string(raw), "secret_cost") {
		t.Fatalf("viewer list batches failed or leaked sensitive: %d %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/tables/"+dealsID+"/batches/"+prop1.ProposalID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete batch expected 200, got %d", resp.StatusCode)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/batches/propose", map[string]any{
		"summary": "Committable proposal",
		"rows": []map[string]any{
			{"data": map[string]any{"title": "Deal Gamma", "region": "US", "amount": 750.0}},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("propose batch 2 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var prop2 struct {
		ProposalID string `json:"proposal_id"`
	}
	_ = json.Unmarshal(raw, &prop2)

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/batches/commit", map[string]any{
		"proposal_id": prop2.ProposalID,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"inserted":1`) {
		t.Fatalf("commit staged batch failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/batches/"+prop2.ProposalID+"/undo", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"deleted":1`) {
		t.Fatalf("undo batch failed: %d %s", resp.StatusCode, raw)
	}

	// 8. Huma Import CSV & Aggregate (GET + POST).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/csv", map[string]any{
		"csv": "title,region,amount\nDeal Delta,APAC,800\n",
	})
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), `"inserted":1`) {
		t.Fatalf("import csv huma failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/aggregate?group_by=region&metric=sum&metric_field=amount&include_column_summaries=true", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "APAC") {
		t.Fatalf("GET aggregate failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/"+dealsID+"/aggregate", map[string]any{
		"group_by":                 "region",
		"agg_fn":                   "avg",
		"metric_field":             "amount",
		"include_column_summaries": true,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"metric":"avg"`) {
		t.Fatalf("POST aggregate failed: %d %s", resp.StatusCode, raw)
	}

	// 9. Raw Streaming Routes: Export CSV, Export XLSX, Import Preview (JSON & Multipart), Import Commit (JSON stage_only & Multipart).
	resp, raw = doRawRequest(t, tk, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/export/csv", "", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/csv") || strings.Contains(string(raw), "secret_cost") {
		t.Fatalf("viewer export csv failed or leaked sensitive: %d %s", resp.StatusCode, raw)
	}
	if rows, err := csv.NewReader(bytes.NewReader(raw)).ReadAll(); err != nil || len(rows) < 3 {
		t.Fatalf("exported csv malformed: len=%d err=%v", len(rows), err)
	}
	resp, _ = doRawRequest(t, tk, outsider, http.MethodGet, "/api/v1/tables/"+dealsID+"/export/csv", "", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider export csv expected 403, got %d", resp.StatusCode)
	}

	resp, xlsxBytes := doRawRequest(t, tk, viewer, http.MethodGet, "/api/v1/tables/"+dealsID+"/export.xlsx", "", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "spreadsheetml") {
		t.Fatalf("viewer export xlsx failed: %d", resp.StatusCode)
	}
	ef, err := excelize.OpenReader(bytes.NewReader(xlsxBytes))
	if err != nil {
		t.Fatalf("exported xlsx invalid: %v", err)
	}
	_ = ef.Close()
	resp, _ = doRawRequest(t, tk, outsider, http.MethodGet, "/api/v1/tables/"+dealsID+"/export.xlsx", "", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider export xlsx expected 403, got %d", resp.StatusCode)
	}

	// Import Preview: JSON, multipart file (.xlsx), multipart csv, and bad payload 400
	resp, raw = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", "application/json", []byte(`{"csv":"title,amount\nDeal Prev,420\n"}`))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"total_rows":1`) {
		t.Fatalf("import preview json failed: %d %s", resp.StatusCode, raw)
	}
	mpBody, mpCT := buildMultipart(t, map[string]string{}, "file", "deals.xlsx", xlsxBytes)
	resp, raw = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", mpCT, mpBody)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"format":"xlsx"`) {
		t.Fatalf("import preview multipart xlsx failed: %d %s", resp.StatusCode, raw)
	}
	mpCSVBody, mpCSVCT := buildMultipart(t, map[string]string{"csv": "title,amount\nM1,100\n"}, "", "", nil)
	resp, raw = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", mpCSVCT, mpCSVBody)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("import preview multipart csv failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", "application/json", []byte(`{"csv":""}`))
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty import preview expected 400, got %d", resp.StatusCode)
	}
	resp, _ = doRawRequest(t, tk, viewer, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", "application/json", []byte(`{"csv":"title\nx\n"}`))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer import preview expected 403, got %d", resp.StatusCode)
	}

	// Import Commit: JSON stage_only=true (persists staged proposal!), multipart xlsx, multipart csv, bad column_mapping 400
	resp, raw = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", "application/json", []byte(`{"csv":"title,region,amount\nStaged Deal,US,999\n","stage_only":true}`))
	if resp.StatusCode != http.StatusCreated || !strings.Contains(string(raw), `"staged_proposal"`) {
		t.Fatalf("import commit stage_only failed: %d %s", resp.StatusCode, raw)
	}
	mpCommitBody, mpCommitCT := buildMultipart(t, map[string]string{
		"column_mapping":   `{"Title":"title","Amount":"amount"}`,
		"upsert_key_field": "title",
	}, "file", "deals.xlsx", xlsxBytes)
	resp, raw = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", mpCommitCT, mpCommitBody)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("import commit multipart xlsx failed: %d %s", resp.StatusCode, raw)
	}
	mpCommitCSV, mpCommitCSVCT := buildMultipart(t, map[string]string{"csv": "title,amount\nMP CSV Deal,333\n"}, "", "", nil)
	resp, raw = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", mpCommitCSVCT, mpCommitCSV)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("import commit multipart csv failed: %d %s", resp.StatusCode, raw)
	}
	mpBadMap, mpBadMapCT := buildMultipart(t, map[string]string{"csv": "title\nx\n", "column_mapping": "{bad"}, "", "", nil)
	resp, _ = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", mpBadMapCT, mpBadMap)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid column_mapping expected 400, got %d", resp.StatusCode)
	}

	// 10. AI Extract endpoint (ai.go): viewer 403, no-model fallback, 422 ErrNoExtractedRecords, and real httptest LLM!
	resp, _ = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/"+dealsID+"/ai-extract", map[string]any{"raw_text": "Title: X"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer ai-extract expected 403, got %d", resp.StatusCode)
	}
	// No model configured -> ClassifyLLMError(ErrNoUsableModel) + heuristic fallback
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/ai-extract", map[string]any{
		"raw_text": "Title: AI Deal One\nRegion: US\nAmount: $4500",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"extract_mode":"heuristic_fallback"`) {
		t.Fatalf("ai-extract fallback failed: %d %s", resp.StatusCode, raw)
	}
	// Unextractable -> 422
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/ai-extract", map[string]any{
		"raw_text":      "---",
		"target_fields": []string{"amount"},
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("ai-extract empty rows expected 422, got %d: %s", resp.StatusCode, raw)
	}

	// Register local mock OpenAI server in GatewayStore -> test real LLM path!
	llmFail := false
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if llmFail {
			http.Error(w, "upstream overloaded", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":     "chatcmpl-test",
			"object": "chat.completion",
			"model":  "mock-llm",
			"choices": []map[string]any{
				{
					"index": 0,
					"message": map[string]any{
						"role":    "assistant",
						"content": `{"rows":[{"data":{"title":"LLM Extracted Deal","region":"EU","amount":8888},"sources":{"title":{"chunk_id":"C1","quote":"LLM Extracted Deal","confidence":0.94}}}]}`,
					},
					"finish_reason": "stop",
				},
			},
			"usage": map[string]any{"prompt_tokens": 50, "completion_tokens": 30, "total_tokens": 80},
		})
	}))
	defer mockLLM.Close()

	isLocal := true
	prov, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:          tk.Org.ID,
		Slug:           "mock-local-llm",
		Name:           "Mock Local LLM",
		ProviderPreset: "ollama",
		Protocol:       "openai",
		BaseURL:        mockLLM.URL + "/v1",
		IsLocal:        &isLocal,
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	if _, err := tk.GatewayStore.UpsertAlias(ctx, gateway.UpsertAliasInput{
		OrgID:         tk.Org.ID,
		Alias:         "default",
		ProviderID:    prov.ID,
		UpstreamModel: "mock-llm",
	}); err != nil {
		t.Fatalf("UpsertAlias: %v", err)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/ai-extract", map[string]any{
		"raw_text": "Customer signed LLM Extracted Deal for $8888 in EU",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"extract_mode":"llm"`) || !strings.Contains(string(raw), "LLM Extracted Deal") {
		t.Fatalf("ai-extract LLM path failed: %d %s", resp.StatusCode, raw)
	}

	// Upstream LLM 503 -> ClassifyLLMError generic branch + heuristic fallback
	llmFail = true
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/ai-extract", map[string]any{
		"raw_text": "Title: Fallback Deal\nAmount: $1234",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"extract_mode":"heuristic_fallback"`) {
		t.Fatalf("ai-extract upstream error fallback failed: %d %s", resp.StatusCode, raw)
	}

	// 10b. Exhaustive RBAC 403 & 404 / 400 error mapping assertions across all routes.
	missingID := uuid.NewString()
	rbac403 := []struct {
		actor  testkernel.TestActor
		method string
		path   string
		body   any
	}{
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/fields", map[string]any{"name": "X", "type": "text"}},
		{viewer, http.MethodPatch, "/api/v1/tables/" + dealsID + "/fields/" + amountFieldID, map[string]any{"name": "X"}},
		{viewer, http.MethodDelete, "/api/v1/tables/" + dealsID + "/fields/" + amountFieldID, nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/fields/reorder", map[string]any{"field_ids": []string{amountFieldID}}},
		{outsider, http.MethodPost, "/api/v1/tables/" + dealsID + "/fields/preview-formula", map[string]any{"expression": "1+1"}},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/fields/" + amountFieldID + "/impact", nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/views", map[string]any{"name": "V", "kind": "grid"}},
		{viewer, http.MethodPatch, "/api/v1/tables/" + dealsID + "/views/" + dealsSchema.Views[0].ID, map[string]any{"name": "V"}},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/records", nil},
		{outsider, http.MethodPost, "/api/v1/tables/" + dealsID + "/records/query", map[string]any{}},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/records/" + rec1.ID, nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/records", map[string]any{"data": map[string]any{"title": "X"}}},
		{viewer, http.MethodPatch, "/api/v1/tables/" + dealsID + "/records/" + rec1.ID, map[string]any{"data": map[string]any{"title": "X"}}},
		{viewer, http.MethodDelete, "/api/v1/tables/" + dealsID + "/records/" + rec1.ID, nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/records/" + rec1.ID + "/duplicate", nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/records/bulk", map[string]any{"action": "delete", "record_ids": []string{rec1.ID}}},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/link-candidates?field_id=supplier", nil},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/revisions", nil},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/batches", nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/batches/propose", map[string]any{"rows": []map[string]any{{"data": map[string]any{"title": "X"}}}}},
		{viewer, http.MethodDelete, "/api/v1/tables/" + dealsID + "/batches/" + missingID, nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/batches/commit", map[string]any{"rows": []map[string]any{{"data": map[string]any{"title": "X"}}}}},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/batches/" + missingID + "/undo", nil},
		{viewer, http.MethodPost, "/api/v1/tables/" + dealsID + "/import/csv", map[string]any{"csv": "title\nx\n"}},
		{outsider, http.MethodGet, "/api/v1/tables/" + dealsID + "/aggregate", nil},
		{outsider, http.MethodPost, "/api/v1/tables/" + dealsID + "/aggregate", map[string]any{}},
	}
	for _, tc := range rbac403 {
		resp, raw := tk.AuthRequest(t, tc.actor, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("RBAC %s %s expected 403, got %d: %s", tc.method, tc.path, resp.StatusCode, raw)
		}
	}

	// Not-found 404 & bad request 400 checks on Huma & Raw endpoints.
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/v1/tables?space=no-such-space", nil},
		{http.MethodGet, "/api/v1/spaces/no-such-space/tables", nil},
		{http.MethodPost, "/api/v1/spaces/no-such-space/tables", map[string]any{"name": "X"}},
		{http.MethodPatch, "/api/v1/tables/" + missingID, map[string]any{"name": "X"}},
		{http.MethodDelete, "/api/v1/tables/" + missingID, nil},
		{http.MethodPost, "/api/v1/tables/" + missingID + "/ai-extract", map[string]any{"raw_text": "x"}},
	} {
		resp, _ := tk.AuthRequest(t, tk.Owner, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("404 check %s %s got %d", tc.method, tc.path, resp.StatusCode)
		}
	}
	// Raw 404 & 400 checks.
	for _, p := range []string{
		"/api/v1/tables/" + missingID + "/export/csv",
		"/api/v1/tables/" + missingID + "/export.xlsx",
		"/api/v1/tables/" + missingID + "/import/preview",
		"/api/v1/tables/" + missingID + "/import/commit",
	} {
		method := http.MethodGet
		if strings.Contains(p, "/import/") {
			method = http.MethodPost
		}
		resp, _ := doRawRequest(t, tk, tk.Owner, method, p, "application/json", []byte(`{"csv":"a\n1\n"}`))
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("raw 404 %s %s got %d", method, p, resp.StatusCode)
		}
	}
	resp, _ = doRawRequest(t, tk, viewer, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", "application/json", []byte(`{"csv":"title\nx\n"}`))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer import commit expected 403, got %d", resp.StatusCode)
	}
	resp, _ = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", "application/json", []byte(`{invalid-json`))
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad json import preview expected 400, got %d", resp.StatusCode)
	}
	resp, _ = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", "application/json", []byte(`{"csv":""}`))
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty json import commit expected 400, got %d", resp.StatusCode)
	}
	mpEmpty, mpEmptyCT := buildMultipart(t, map[string]string{"sheet_name": "S1"}, "", "", nil)
	resp, _ = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/preview", mpEmptyCT, mpEmpty)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty multipart preview expected 400, got %d", resp.StatusCode)
	}
	resp, _ = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+dealsID+"/import/commit", mpEmptyCT, mpEmpty)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty multipart commit expected 400, got %d", resp.StatusCode)
	}

	// 11. DeleteTable: editor (write-only) gets 403, owner gets 200.
	resp, _ = tk.AuthRequest(t, editor, http.MethodDelete, "/api/v1/tables/"+dealsID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("editor delete table expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/tables/"+dealsID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner delete table expected 200, got %d", resp.StatusCode)
	}
}

func TestTablesHTTP_NilTablesServiceUnavailable(t *testing.T) {
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	h.Auth = tk.Auth
	h.Store = tk.Store
	// Intentionally leave h.Tables == nil.

	// Read list endpoints return 200 with empty items when h.Tables == nil.
	for _, path := range []string{
		"/api/v1/tables",
		"/api/v1/spaces/any/tables",
		"/api/v1/tables/" + uuid.NewString() + "/batches",
		"/api/v1/tables/" + uuid.NewString() + "/revisions",
	} {
		resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, path, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
			t.Errorf("GET %s with nil Tables expected 200 items:[], got %d: %s", path, resp.StatusCode, raw)
		}
	}

	// Mutation / detail / streaming / AI endpoints return 503.
	tid := uuid.NewString()
	fid := uuid.NewString()
	rid := uuid.NewString()
	vid := uuid.NewString()
	bid := uuid.NewString()

	unavailable := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/spaces/any/tables", map[string]any{"name": "T"}},
		{http.MethodGet, "/api/v1/tables/" + tid, nil},
		{http.MethodPatch, "/api/v1/tables/" + tid, map[string]any{"name": "T"}},
		{http.MethodDelete, "/api/v1/tables/" + tid, nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/fields", map[string]any{"name": "F", "type": "text"}},
		{http.MethodPatch, "/api/v1/tables/" + tid + "/fields/" + fid, map[string]any{"name": "F"}},
		{http.MethodDelete, "/api/v1/tables/" + tid + "/fields/" + fid, nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/fields/" + fid + "/index", map[string]any{"enable": true}},
		{http.MethodGet, "/api/v1/tables/" + tid + "/fields/" + fid + "/impact", nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/fields/reorder", map[string]any{"field_ids": []string{fid}}},
		{http.MethodPost, "/api/v1/tables/" + tid + "/fields/preview-formula", map[string]any{"expression": "1+1"}},
		{http.MethodPost, "/api/v1/tables/" + tid + "/views", map[string]any{"name": "V", "kind": "grid"}},
		{http.MethodPatch, "/api/v1/tables/" + tid + "/views/" + vid, map[string]any{"name": "V"}},
		{http.MethodDelete, "/api/v1/tables/" + tid + "/views/" + vid, nil},
		{http.MethodGet, "/api/v1/tables/" + tid + "/records", nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/records", map[string]any{"data": map[string]any{}}},
		{http.MethodPost, "/api/v1/tables/" + tid + "/records/query", map[string]any{}},
		{http.MethodGet, "/api/v1/tables/" + tid + "/records/" + rid, nil},
		{http.MethodPatch, "/api/v1/tables/" + tid + "/records/" + rid, map[string]any{"data": map[string]any{}}},
		{http.MethodDelete, "/api/v1/tables/" + tid + "/records/" + rid, nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/records/" + rid + "/duplicate", nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/records/bulk", map[string]any{"action": "delete", "record_ids": []string{rid}}},
		{http.MethodGet, "/api/v1/tables/" + tid + "/link-candidates", nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/batches/propose", map[string]any{"rows": []any{}}},
		{http.MethodDelete, "/api/v1/tables/" + tid + "/batches/" + bid, nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/batches/commit", map[string]any{"rows": []any{}}},
		{http.MethodPost, "/api/v1/tables/" + tid + "/batches/" + bid + "/undo", nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/import/csv", map[string]any{"csv": "a\n1\n"}},
		{http.MethodGet, "/api/v1/tables/" + tid + "/aggregate", nil},
		{http.MethodPost, "/api/v1/tables/" + tid + "/aggregate", map[string]any{}},
		{http.MethodPost, "/api/v1/tables/" + tid + "/ai-extract", map[string]any{"raw_text": "hi"}},
	}
	for _, tc := range unavailable {
		resp, _ := tk.AuthRequest(t, tk.Owner, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Errorf("%s %s with nil Tables expected 503, got %d", tc.method, tc.path, resp.StatusCode)
		}
	}

	// Raw streaming routes with nil Tables -> 503
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/tables/" + tid + "/export/csv"},
		{http.MethodGet, "/api/v1/tables/" + tid + "/export.xlsx"},
		{http.MethodPost, "/api/v1/tables/" + tid + "/import/preview"},
		{http.MethodPost, "/api/v1/tables/" + tid + "/import/commit"},
	} {
		resp, _ := doRawRequest(t, tk, tk.Owner, tc.method, tc.path, "application/json", []byte(`{}`))
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Errorf("raw %s %s with nil Tables expected 503, got %d", tc.method, tc.path, resp.StatusCode)
		}
	}
}

type apiStubChunkIndex struct {
	contracts.ChunkIndexStore
	hits []contracts.ChunkSearchHit
}

func (s *apiStubChunkIndex) Search(_ context.Context, _ contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	return s.hits, nil
}

func TestTablesHTTP_AIExtractWithKBVFSAndSearch(t *testing.T) {
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := coretables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  tk.DataDir,
		Pool:     tk.Pool,
		EventBus: tk.EventBus,
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}

	sp := tk.CreateSpace(t, "kbspace", "KB Space")
	sf, err := vfsSvc.WriteFile(ctx, sp.Slug, "quotes/q1.md", []byte("| title | amount |\n|---|---|\n| VFS Deal | $777 |\n"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("VFS WriteFile: %v", err)
	}

	chunkIdx := &apiStubChunkIndex{
		hits: []contracts.ChunkSearchHit{
			{
				ID:          uuid.NewString(),
				SpaceID:     sp.ID,
				SourceURI:   "fdb://" + sp.Slug + "/vfs/file/" + sf.ID,
				HeadingPath: "Quotes",
				Content:     "Title: KB Search Deal\nAmount: $555",
				AnchorMeta:  map[string]any{"file_id": sf.ID, "rel_path": "quotes/q1.md", "page": 2.0, "bbox": []any{1.0, 2.0, 3.0, 4.0}},
				Score:       0.95,
			},
			{
				ID:        uuid.NewString(),
				SpaceID:   sp.ID,
				SourceURI: "fdb://" + sp.Slug + "/vfs/file/fallback",
				Content:   "Title: Extra Deal\nAmount: $111",
				Score:     0.8,
			},
		},
	}

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = coretables.NewStore(tk.Pool)
	h.KBVFS = apibridge.NewKBVFS(vfsSvc)
	h.KBSearch = apibridge.NewKBSearch(kb.NewSearchServiceWithIndex(tk.Pool, chunkIdx))

	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/kbspace/tables", map[string]any{
		"name": "KB Deals",
		"fields": []map[string]any{
			{"field_key": "title", "name": "Title", "type": "text"},
			{"field_key": "amount", "name": "Amount", "type": "currency"},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create table expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var tws coretables.TableWithSchema
	_ = json.Unmarshal(raw, &tws)

	// Exercise both ReadSpaceFile (valid + missing) and SearchKB closures in ai.go.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/ai-extract", map[string]any{
		"space_slug": sp.Slug,
		"file_paths": []string{"quotes/q1.md", "quotes/missing.md"},
		"query":      "Deal",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "VFS Deal") {
		t.Fatalf("ai-extract with KBVFS+KBSearch failed: %d %s", resp.StatusCode, raw)
	}
}

func TestTablesHTTP_ListTablesSpaceACL_Pagination_AndStructuredRawErrors(t *testing.T) {
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := coretables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = coretables.NewStore(tk.Pool)

	spA := tk.CreateSpace(t, "acl-space-a", "ACL Space A")
	spB := tk.CreateSpace(t, "acl-space-b", "ACL Space B")

	alice := tk.CreateUser(t, "aclalice", "aclalice@test.local", "AlicePass!2026", "member")
	outsider := tk.CreateUser(t, "acloutsider", "acloutsider@test.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, spA.Slug, alice.User.ID, "read")
	// Alice intentionally has NO access to spB; outsider has NO access to spA or spB.

	createTbl := func(spaceSlug, slug, name string) coretables.TableWithSchema {
		t.Helper()
		resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+spaceSlug+"/tables", map[string]any{
			"slug":   slug,
			"name":   name,
			"fields": []map[string]any{{"field_key": "title", "name": "Title", "type": "text"}},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create table %s/%s failed: %d %s", spaceSlug, slug, resp.StatusCode, raw)
		}
		var out coretables.TableWithSchema
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("decode created table: %v", err)
		}
		return out
	}

	tblA1 := createTbl(spA.Slug, "a-one", "Space A Table 1")
	tblA2 := createTbl(spA.Slug, "a-two", "Space A Table 2")
	tblB1 := createTbl(spB.Slug, "b-secret", "Space B Secret Table")

	// 1. GET /api/v1/tables (without ?space=) as Alice MUST include Space A tables and MUST NOT leak Space B.
	resp, raw := tk.AuthRequest(t, alice, http.MethodGet, "/api/v1/tables", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("alice list tables expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var aliceList struct {
		Items []coretables.Table `json:"items"`
	}
	if err := json.Unmarshal(raw, &aliceList); err != nil {
		t.Fatalf("decode alice list: %v", err)
	}
	seenIDs := make(map[string]bool, len(aliceList.Items))
	for _, item := range aliceList.Items {
		seenIDs[item.ID] = true
		if item.SpaceID == spB.ID {
			t.Fatalf("ACL BYPASS: alice saw table %q from unauthorized space B (%s)", item.Slug, spB.ID)
		}
	}
	if !seenIDs[tblA1.Table.ID] || !seenIDs[tblA2.Table.ID] {
		t.Fatalf("expected alice to see both Space A tables, got %+v", aliceList.Items)
	}
	if seenIDs[tblB1.Table.ID] {
		t.Fatalf("ACL BYPASS: alice saw Space B table %s", tblB1.Table.ID)
	}

	// 2. GET /api/v1/tables as outsider MUST NOT leak either Space A or Space B tables.
	resp, raw = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/tables", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("outsider list tables expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var outsiderList struct {
		Items []coretables.Table `json:"items"`
	}
	if err := json.Unmarshal(raw, &outsiderList); err != nil {
		t.Fatalf("decode outsider list: %v", err)
	}
	for _, item := range outsiderList.Items {
		if item.SpaceID == spA.ID || item.SpaceID == spB.ID {
			t.Fatalf("ACL BYPASS: outsider saw unauthorized table %q in space %s", item.Slug, item.SpaceID)
		}
	}

	// 3. GET /api/v1/tables as Owner sees tables across all org spaces + supports limit/offset pagination.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/tables?limit=1&offset=1", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner paginated list expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var ownerPage struct {
		Items []coretables.Table `json:"items"`
	}
	if err := json.Unmarshal(raw, &ownerPage); err != nil {
		t.Fatalf("decode owner page: %v", err)
	}
	if len(ownerPage.Items) != 1 || ownerPage.Items[0].ID != tblA2.Table.ID {
		t.Fatalf("expected pagination limit=1&offset=1 to return [%s], got %+v", tblA2.Table.ID, ownerPage.Items)
	}

	// 4. Raw streaming import endpoints must return structured JSON errors (not plain-text http.Error).
	rawResp, rawBody := doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+tblA1.Table.ID+"/import/preview", "application/json", []byte(`{bad json`))
	if rawResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("import preview bad json expected 400, got %d: %s", rawResp.StatusCode, rawBody)
	}
	if ct := rawResp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("import preview bad json expected application/json Content-Type, got %q (body=%s)", ct, rawBody)
	}
	var errPayload map[string]any
	if err := json.Unmarshal(rawBody, &errPayload); err != nil || errPayload["error"] == "" || errPayload["detail"] == "" || errPayload["code"] != "INVALID_INPUT" || errPayload["status"] != float64(http.StatusBadRequest) {
		t.Fatalf("expected structured JSON error with code=INVALID_INPUT, got %s (err=%v)", rawBody, err)
	}

	rawResp, rawBody = doRawRequest(t, tk, tk.Owner, http.MethodPost, "/api/v1/tables/"+tblA1.Table.ID+"/import/commit", "application/json", []byte(`{bad json`))
	if rawResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("import commit bad json expected 400, got %d: %s", rawResp.StatusCode, rawBody)
	}
	if ct := rawResp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("import commit bad json expected application/json Content-Type, got %q (body=%s)", ct, rawBody)
	}
	errPayload = map[string]any{}
	if err := json.Unmarshal(rawBody, &errPayload); err != nil || errPayload["error"] == "" || errPayload["detail"] == "" || errPayload["code"] != "INVALID_INPUT" || errPayload["status"] != float64(http.StatusBadRequest) {
		t.Fatalf("expected structured JSON error with code=INVALID_INPUT on commit, got %s (err=%v)", rawBody, err)
	}
}
