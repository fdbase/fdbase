package kb

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestDifyExternalRetrieval_ErrorCodesAndMetadataFilterUnit(t *testing.T) {
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("test", "1.0.0"))
	h := &Handler{
		Auth: &auth.Service{},
	}
	h.registerExternalDifyRoutes(api)

	// 1. Missing Authorization header -> 403 error_code=1001.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/kb/external/dify/retrieval", strings.NewReader(`{"knowledge_id":"ops","query":"policy"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for missing auth header, got %d body=%s", rec.Code, rec.Body.String())
	}
	var errResp struct {
		ErrorCode int    `json:"error_code"`
		ErrorMsg  string `json:"error_msg"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil || errResp.ErrorCode != DifyErrInvalidAuthHeader {
		t.Fatalf("expected Dify error_code=1001, got err=%v body=%s", err, rec.Body.String())
	}

	// 2. Malformed Authorization header (Basic instead of Bearer) -> 403 error_code=1001.
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/kb/external/dify/retrieval", strings.NewReader(`{"knowledge_id":"ops","query":"policy"}`))
	req2.Header.Set("Content-Type", "application/json")
	req2.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
	rec2 := httptest.NewRecorder()
	r.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusForbidden || !strings.Contains(rec2.Body.String(), `"error_code":1001`) {
		t.Fatalf("expected 403 error_code=1001 for Basic auth header, got %d body=%s", rec2.Code, rec2.Body.String())
	}

	// 3. Metadata condition evaluation (AND / OR / operators).
	meta := map[string]any{
		"source_kind": "file",
		"rel_path":    "policies/refund.md",
		"priority":    "3",
	}
	andCond := &DifyMetadataCondition{
		LogicalOperator: "and",
		Conditions: []DifyMetadataConditionItem{
			{Name: []string{"source_kind"}, ComparisonOperator: "is", Value: "file"},
			{Name: []string{"rel_path"}, ComparisonOperator: "contains", Value: "refund"},
			{Name: []string{"priority"}, ComparisonOperator: ">=", Value: 2},
		},
	}
	if !matchDifyMetadataCondition(meta, andCond) {
		t.Fatal("expected AND metadata condition to match")
	}
	andFail := &DifyMetadataCondition{
		LogicalOperator: "and",
		Conditions: []DifyMetadataConditionItem{
			{Name: []string{"source_kind"}, ComparisonOperator: "is", Value: "file"},
			{Name: []string{"rel_path"}, ComparisonOperator: "contains", Value: "payroll"},
		},
	}
	if matchDifyMetadataCondition(meta, andFail) {
		t.Fatal("expected AND metadata condition to fail")
	}
}

func TestDifyExternalRetrieval_PG17_PATAuthSpaceACLAndSlugUUIDLookup(t *testing.T) {
	ctx := context.Background()

	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	if err := modkb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("modkb.Migrate: %v", err)
	}

	vfs, err := modkb.NewVFSService(modkb.VFSConfig{
		DataDir:       tk.DataDir,
		Pool:          tk.Pool,
		EventBus:      tk.EventBus,
		BlobStore:     tk.BlobStore,
		PartSizeBytes: 64 * 1024,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	searchSvc := modkb.NewSearchService(tk.Pool)

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.KBVFS = vfs
	h.KBSearch = searchSvc

	space := tk.CreateSpace(t, "dify-ext-kb", "Dify External KB")
	reader := tk.CreateUser(t, "dify_reader", "dify_reader@test.local", "StrongPass!1234", auth.RoleMember)
	outsider := tk.CreateUser(t, "dify_outsider", "dify_outsider@test.local", "StrongPass!1234", auth.RoleMember)
	tk.GrantSpaceAccess(t, space.Slug, reader.User.ID, auth.PermRead)

	// Upload a markdown file into the space via VFS so native search returns it cleanly.
	content := []byte("Refund policy for enterprise customers")
	sess, err := vfs.InitUpload(ctx, space.Slug, "policies/refund-handbook.md", int64(len(content)), "text/markdown")
	if err != nil {
		t.Fatalf("vfs.InitUpload: %v", err)
	}
	if _, err := vfs.UploadPart(ctx, sess.UploadID, 0, bytes.NewReader(content)); err != nil {
		t.Fatalf("vfs.UploadPart: %v", err)
	}
	if _, err := vfs.CompleteUpload(ctx, sess.UploadID, reader.User.ID); err != nil {
		t.Fatalf("vfs.CompleteUpload: %v", err)
	}

	// Mint least-privilege kb:read PATs, a non-KB scoped PAT (tables:read), and an outsider kb:read PAT.
	readerPAT, err := tk.Auth.CreateAPIToken(ctx, reader.User, "dify-reader-pat", []string{"kb:read"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken reader: %v", err)
	}
	tablesOnlyPAT, err := tk.Auth.CreateAPIToken(ctx, reader.User, "dify-tables-only-pat", []string{"tables:read"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken tablesOnly: %v", err)
	}
	outsiderPAT, err := tk.Auth.CreateAPIToken(ctx, outsider.User, "dify-outsider-pat", []string{"kb:read"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken outsider: %v", err)
	}

	doDifyReqRaw := func(authHeader string, cookie *http.Cookie, payload map[string]any) (*http.Response, []byte) {
		raw, _ := json.Marshal(payload)
		req, err := http.NewRequest(http.MethodPost, tk.Server.URL+"/api/v1/kb/external/dify/retrieval", bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("http Do: %v", err)
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		return resp, buf.Bytes()
	}

	doDifyReq := func(bearer string, payload map[string]any) (*http.Response, []byte) {
		hdr := ""
		if bearer != "" {
			hdr = "Bearer " + bearer
		}
		return doDifyReqRaw(hdr, nil, payload)
	}

	// 0. Production apiAuthGate parity: missing/malformed Authorization -> 403 error_code=1001 (even with valid session cookie);
	//    invalid PAT or wrong-scope PAT (tables:read) -> 403 error_code=1002.
	resp, body := doDifyReqRaw("", reader.Cookie, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), `"error_code":1001`) {
		t.Fatalf("SECURITY: missing Authorization (with cookie) must return 403 error_code=1001, got %d %s", resp.StatusCode, body)
	}
	resp, body = doDifyReqRaw("Basic dXNlcjpwYXNz", nil, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), `"error_code":1001`) {
		t.Fatalf("malformed Authorization must return 403 error_code=1001, got %d %s", resp.StatusCode, body)
	}
	resp, body = doDifyReq("fdb_invalid_token_value", map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), `"error_code":1002`) {
		t.Fatalf("invalid Bearer PAT must return 403 error_code=1002, got %d %s", resp.StatusCode, body)
	}
	resp, body = doDifyReq(tablesOnlyPAT.RawToken, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), `"error_code":1002`) || strings.Contains(string(body), "refund-handbook") {
		t.Fatalf("SECURITY: tables:read-only PAT must return 403 error_code=1002 with zero leak, got %d %s", resp.StatusCode, body)
	}

	// 1. Least-privilege kb:read reader PAT with space slug succeeds and returns matching record.
	resp, body = doDifyReq(readerPAT.RawToken, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
		"retrieval_setting": map[string]any{
			"top_k": 5,
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader kb:read slug retrieval failed: %d %s", resp.StatusCode, body)
	}
	var out struct {
		Records []DifyExternalRetrievalRecord `json:"records"`
	}
	if err := json.Unmarshal(body, &out); err != nil || len(out.Records) == 0 {
		t.Fatalf("expected >=1 retrieval record by slug, err=%v body=%s", err, body)
	}
	if out.Records[0].Metadata["space_slug"] != space.Slug {
		t.Fatalf("expected space_slug metadata %q, got %+v", space.Slug, out.Records[0].Metadata)
	}

	// 2. Reader kb:read PAT with space UUID also succeeds.
	resp, body = doDifyReq(readerPAT.RawToken, map[string]any{
		"knowledge_id": space.ID,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "refund-handbook.md") {
		t.Fatalf("reader UUID retrieval failed: %d %s", resp.StatusCode, body)
	}

	// 3. Outsider PAT MUST be blocked with 403 error_code=1002 and zero records leaked (DECISIONS #20).
	resp, body = doDifyReq(outsiderPAT.RawToken, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), `"error_code":1002`) || strings.Contains(string(body), "refund-handbook") {
		t.Fatalf("SECURITY: outsider retrieval must return 403 error_code=1002 with zero leak, got %d %s", resp.StatusCode, body)
	}

	// 4. Non-existent knowledge_id returns 404 error_code=2001.
	resp, body = doDifyReq(readerPAT.RawToken, map[string]any{
		"knowledge_id": "nonexistent-space-slug",
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusNotFound || !strings.Contains(string(body), `"error_code":2001`) {
		t.Fatalf("expected 404 error_code=2001 for missing knowledge_id, got %d %s", resp.StatusCode, body)
	}

	// 5. High score_threshold filters out lower-scored hits cleanly.
	resp, body = doDifyReq(readerPAT.RawToken, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
		"retrieval_setting": map[string]any{
			"top_k":           5,
			"score_threshold": 0.9999,
		},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"records":[]`) {
		t.Fatalf("expected empty records above 0.9999 threshold, got %d %s", resp.StatusCode, body)
	}

	// 6. Account flagged must_change_password=true is rejected with 403 error_code=1002.
	if _, err := tk.Pool.Exec(ctx, `UPDATE users SET must_change_password = true WHERE id = $1`, reader.User.ID); err != nil {
		t.Fatalf("set must_change_password: %v", err)
	}
	tk.Auth.InvalidateUser(reader.User.ID)
	resp, body = doDifyReq(readerPAT.RawToken, map[string]any{
		"knowledge_id": space.Slug,
		"query":        "refund",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), `"error_code":1002`) {
		t.Fatalf("SECURITY: must_change_password user must return 403 error_code=1002, got %d %s", resp.StatusCode, body)
	}
}
