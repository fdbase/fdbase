package gitkb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coregitkb "github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func runAPIGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + t.TempDir(),
		"LC_ALL=C",
		"GIT_AUTHOR_NAME=API Tester",
		"GIT_AUTHOR_EMAIL=api@fdbase.local",
		"GIT_COMMITTER_NAME=API Tester",
		"GIT_COMMITTER_EMAIL=api@fdbase.local",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func seedAPIGitRepo(t *testing.T) (repoDir, commitSHA string) {
	t.Helper()
	repoDir = filepath.Join(t.TempDir(), "api-sample-repo")
	if err := os.MkdirAll(filepath.Join(repoDir, "pkg"), 0o755); err != nil {
		t.Fatalf("mkdir repoDir: %v", err)
	}
	runAPIGit(t, repoDir, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# Sample Repo\n\nAPI test fixture.\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "pkg", "calc.go"), []byte("package pkg\n\nfunc Add(a, b int) int { return a + b }\n"), 0o644); err != nil {
		t.Fatalf("write pkg/calc.go: %v", err)
	}
	runAPIGit(t, repoDir, "add", ".")
	runAPIGit(t, repoDir, "commit", "-m", "initial api test commit")
	commitSHA = runAPIGit(t, repoDir, "rev-parse", "HEAD")
	return repoDir, commitSHA
}

func TestErrorMapperAndRouteHelpers(t *testing.T) {
	// Verify every sentinel error mapped in init() via httpx.MapErrStatus.
	errCases := []struct {
		name       string
		err        error
		wantStatus int
	}{
		{"invalid webhook signature", fmt.Errorf("wrap: %w", coregitkb.ErrInvalidWebhookSignature), http.StatusUnauthorized},
		{"ssrf blocked", fmt.Errorf("wrap: %w", coregitkb.ErrSSRFBlocked), http.StatusForbidden},
		{"not found", fmt.Errorf("wrap: %w", coregitkb.ErrNotFound), http.StatusNotFound},
		{"conflict", fmt.Errorf("wrap: %w", coregitkb.ErrConflict), http.StatusConflict},
		{"quota exceeded", fmt.Errorf("wrap: %w", coregitkb.ErrQuotaExceeded), http.StatusInsufficientStorage},
		{"invalid input", fmt.Errorf("wrap: %w", coregitkb.ErrInvalidInput), http.StatusBadRequest},
		{"commit unreachable", fmt.Errorf("wrap: %w", coregitkb.ErrCommitUnreachable), http.StatusBadRequest},
		{"database required", fmt.Errorf("wrap: %w", coregitkb.ErrDatabaseRequired), http.StatusServiceUnavailable},
		{"vault required", fmt.Errorf("wrap: %w", coregitkb.ErrVaultRequired), http.StatusServiceUnavailable},
		{"unknown error", errors.New("unmapped internal failure"), http.StatusInternalServerError},
	}
	for _, tc := range errCases {
		t.Run(tc.name, func(t *testing.T) {
			if got := httpx.MapErrStatus(tc.err); got != tc.wantStatus {
				t.Fatalf("MapErrStatus(%v) = %d, want %d", tc.err, got, tc.wantStatus)
			}
		})
	}

	// normalizeGitProvider
	providerCases := map[string]string{
		"github":    coregitkb.ProviderGitHub,
		" GitLab ":  coregitkb.ProviderGitLab,
		"GITEE":     coregitkb.ProviderGitee,
		"generic":   coregitkb.ProviderGeneric,
		"custom":    coregitkb.ProviderGeneric,
		"":          coregitkb.ProviderGeneric,
		"bitbucket": "bitbucket",
	}
	for raw, want := range providerCases {
		if got := normalizeGitProvider(raw); got != want {
			t.Errorf("normalizeGitProvider(%q) = %q, want %q", raw, got, want)
		}
	}

	// parseGitPathFilters
	if got := parseGitPathFilters(nil); got != nil {
		t.Fatalf("parseGitPathFilters(nil) = %+v, want nil", got)
	}
	if got := parseGitPathFilters(json.RawMessage(`null`)); got != nil {
		t.Fatalf("parseGitPathFilters(null) = %+v, want nil", got)
	}
	if got := parseGitPathFilters(json.RawMessage(`[]`)); got != nil {
		t.Fatalf("parseGitPathFilters([]) = %+v, want nil", got)
	}
	if got := parseGitPathFilters(json.RawMessage(`["pkg/**","docs/**"]`)); got == nil || len(got.Include) != 2 || got.Include[0] != "pkg/**" {
		t.Fatalf("parseGitPathFilters(array) = %+v", got)
	}
	if got := parseGitPathFilters(json.RawMessage(`{"include":["src/**"],"exclude":["**/*.test.ts"]}`)); got == nil || len(got.Include) != 1 || len(got.Exclude) != 1 {
		t.Fatalf("parseGitPathFilters(object) = %+v", got)
	}
	if got := parseGitPathFilters(json.RawMessage(`{invalid`)); got != nil {
		t.Fatalf("parseGitPathFilters(invalid) = %+v, want nil", got)
	}

	// toGitRepositoryView: nil TrackedRefs normalized to [], non-empty sets DefaultRef
	now := time.Now().UTC()
	vEmpty := toGitRepositoryView(coregitkb.Repository{ID: "r1", TrackedRefs: nil, StorageBytes: 123, LastSyncedCommit: "abc", CreatedAt: now, UpdatedAt: now})
	if vEmpty.TrackedRefs == nil || len(vEmpty.TrackedRefs) != 0 || vEmpty.DefaultRef != "" || vEmpty.RepoBytes != 123 || vEmpty.LastCommitSHA != "abc" {
		t.Fatalf("unexpected toGitRepositoryView(nil refs): %+v", vEmpty)
	}
	vPop := toGitRepositoryView(coregitkb.Repository{ID: "r2", TrackedRefs: []string{"main", "dev"}})
	if vPop.DefaultRef != "main" || len(vPop.TrackedRefs) != 2 {
		t.Fatalf("unexpected toGitRepositoryView(populated): %+v", vPop)
	}
}

func TestGitKBHTTPHandlers_WhenModuleUnavailable(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.GitKB = nil // simulate disabled mod-git-kb

	sp := tk.CreateSpace(t, "unavail-space", "Unavailable Space")
	fakeID := uuid.NewString()

	// List endpoints return 200 with empty items array when h.GitKB == nil.
	for _, path := range []string{
		"/api/v1/spaces/" + sp.Slug + "/git/repositories",
		"/api/v1/git/repositories/" + fakeID + "/issues",
		"/api/v1/git/repositories/" + fakeID + "/sync-runs",
		"/api/v1/git-repos/" + fakeID + "/sync-runs",
	} {
		resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, path, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s (nil GitKB) status=%d want 200 body=%s", path, resp.StatusCode, raw)
		}
		var out struct {
			Items []any `json:"items"`
		}
		if err := json.Unmarshal(raw, &out); err != nil || out.Items == nil || len(out.Items) != 0 {
			t.Fatalf("GET %s (nil GitKB) expected empty items array, got %s (err=%v)", path, raw, err)
		}
	}

	// Mutating and blob/tree endpoints return 503 SERVICE_UNAVAILABLE when h.GitKB == nil.
	unavailCases := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/spaces/" + sp.Slug + "/git/repositories", map[string]any{"name": "R", "remote_url": "https://github.com/a/b.git"}},
		{http.MethodPost, "/api/v1/git/repositories/" + fakeID + "/sync", map[string]any{}},
		{http.MethodDelete, "/api/v1/git/repositories/" + fakeID, nil},
		{http.MethodGet, "/api/v1/git/repositories/" + fakeID + "/blob?path=README.md", nil},
		{http.MethodGet, "/api/v1/git-repos/" + fakeID + "/blob?path=README.md", nil},
		{http.MethodGet, "/api/v1/git/repositories/" + fakeID + "/tree", nil},
	}
	for _, tc := range unavailCases {
		resp, raw := tk.AuthRequest(t, tk.Owner, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s %s (nil GitKB) status=%d want 503 body=%s", tc.method, tc.path, resp.StatusCode, raw)
		}
	}
}

func TestGitKBHTTPHandlers_EndToEndCRUDACLAndAliases_PG17(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := coregitkb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("coregitkb.Migrate: %v", err)
	}
	svc, err := coregitkb.NewService(coregitkb.ServiceConfig{
		Pool:              tk.Pool,
		Vault:             tk.Vault,
		DataDir:           tk.DataDir,
		EventBus:          tk.EventBus,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("coregitkb.NewService: %v", err)
	}
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.GitKB = svc

	// Seed space + 3 actors: noAccess, reader (PermRead), writer (PermWrite)
	sp := tk.CreateSpace(t, "api-git-space", "API Git Space")
	noAccess := tk.CreateUser(t, "gitnoaccess", "noaccess@test.local", "MemberPass!2026", "member")
	reader := tk.CreateUser(t, "gitreader", "reader@test.local", "MemberPass!2026", "member")
	writer := tk.CreateUser(t, "gitwriter", "writer@test.local", "MemberPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, reader.User.ID, "read")
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, "write")

	repoDir, headSHA := seedAPIGitRepo(t)

	// --- 1. Auth / ACL boundary checks on space repo endpoints ---
	// Unauthenticated -> 401
	resp, raw := tk.DoRequest(t, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/git/repositories", nil, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET repos status=%d want 401 body=%s", resp.StatusCode, raw)
	}
	// Member without space grant -> 403 on GET & POST
	resp, raw = tk.AuthRequest(t, noAccess, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/git/repositories", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("noAccess GET repos status=%d want 403 body=%s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, noAccess, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/git/repositories", map[string]any{
		"name": "Denied", "remote_url": repoDir,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("noAccess POST repos status=%d want 403 body=%s", resp.StatusCode, raw)
	}
	// Read-only member -> 200 on GET (empty list), 403 on POST
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/git/repositories", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("reader GET repos status=%d body=%s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/git/repositories", map[string]any{
		"name": "ReadOnlyDenied", "remote_url": repoDir,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST repos status=%d want 403 body=%s", resp.StatusCode, raw)
	}
	// Missing space slug -> 404 on GET & POST
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/no-such-space/git/repositories", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing space GET repos status=%d want 404", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/no-such-space/git/repositories", map[string]any{
		"name": "MissingSpace", "remote_url": repoDir,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing space POST repos status=%d want 404", resp.StatusCode)
	}

	// --- 2. Bind repository error paths (SSRF -> 403) & happy path (201) ---
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/git/repositories", map[string]any{
		"name":       "Evil Metadata",
		"provider":   "custom",
		"remote_url": "http://169.254.169.254/latest/meta-data",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SSRF bind status=%d want 403 body=%s", resp.StatusCode, raw)
	}

	// Bind as writer using auth_token alias, default_ref alias, array path_filters shorthand, provider="custom"
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/git/repositories", map[string]any{
		"slug":           "sample-api-repo",
		"name":           "Sample API Repo",
		"provider":       "custom",
		"remote_url":     repoDir,
		"auth_token":     "pat_api_secret_value",
		"webhook_secret": "whsec_api_secret_value",
		"default_ref":    "main",
		"path_filters":   []string{"pkg/**", "README.md"},
		"sync_mode":      coregitkb.SyncModeManual,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST bind repo status=%d want 201 body=%s", resp.StatusCode, raw)
	}
	var bound GitRepositoryView
	if err := json.Unmarshal(raw, &bound); err != nil {
		t.Fatalf("decode bound repo: %v", err)
	}
	if bound.ID == "" || bound.Slug != "sample-api-repo" || bound.Provider != coregitkb.ProviderGeneric ||
		bound.AuthMode != coregitkb.AuthModePAT || !bound.HasAuth || !bound.HasWebhookSecret ||
		bound.DefaultRef != "main" || len(bound.TrackedRefs) != 1 || bound.SpaceSlug != sp.Slug {
		t.Fatalf("unexpected bound GitRepositoryView: %+v", bound)
	}
	// Ensure raw JSON NEVER leaks secret plaintext
	if strings.Contains(string(raw), "pat_api_secret") || strings.Contains(string(raw), "whsec_api_secret") {
		t.Fatalf("secret plaintext leaked in bind response: %s", raw)
	}

	// Duplicate slug -> 409 Conflict
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/git/repositories", map[string]any{
		"slug":       "sample-api-repo",
		"name":       "Dup Repo",
		"remote_url": repoDir,
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate bind status=%d want 409 body=%s", resp.StatusCode, raw)
	}

	// List repositories now returns the 1 bound repo
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/git/repositories", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET repos after bind status=%d body=%s", resp.StatusCode, raw)
	}
	var listOut struct {
		Items []GitRepositoryView `json:"items"`
	}
	if err := json.Unmarshal(raw, &listOut); err != nil || len(listOut.Items) != 1 || listOut.Items[0].ID != bound.ID {
		t.Fatalf("unexpected list repos output: %s (err=%v)", raw, err)
	}

	// --- 3. Sync repository (ACL + invalid ID + happy path) ---
	resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/git/repositories/"+bound.ID+"/sync", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST sync status=%d want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/git/repositories/"+uuid.NewString()+"/sync", map[string]any{})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing repo POST sync status=%d want 404", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/git/repositories/"+bound.ID+"/sync", map[string]any{
		"trigger": "bogus_trigger",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid trigger POST sync status=%d want 400", resp.StatusCode)
	}

	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/git/repositories/"+bound.ID+"/sync", map[string]any{
		"ref": "main",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer POST sync status=%d want 200 body=%s", resp.StatusCode, raw)
	}
	var syncView GitSyncRunView
	if err := json.Unmarshal(raw, &syncView); err != nil {
		t.Fatalf("decode syncView: %v", err)
	}
	if syncView.Status != coregitkb.SyncStatusSucceeded || syncView.AfterSHA != headSHA ||
		syncView.CommitSHA != headSHA || syncView.RepositoryID != bound.ID ||
		syncView.Trigger != coregitkb.TriggerManual || syncView.FilesIndexed != 2 {
		t.Fatalf("unexpected GitSyncRunView: %+v", syncView)
	}

	// --- 4. Sync runs listing (both canonical & legacy alias + ACL + 404) ---
	for _, path := range []string{
		"/api/v1/git/repositories/" + bound.ID + "/sync-runs?limit=10",
		"/api/v1/git-repos/" + bound.ID + "/sync-runs?limit=10",
	} {
		resp, _ = tk.AuthRequest(t, noAccess, http.MethodGet, path, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("noAccess GET %s status=%d want 403", path, resp.StatusCode)
		}
		resp, raw = tk.AuthRequest(t, reader, http.MethodGet, path, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reader GET %s status=%d body=%s", path, resp.StatusCode, raw)
		}
		var runsOut struct {
			Items []GitRepoSyncRunItem `json:"items"`
		}
		if err := json.Unmarshal(raw, &runsOut); err != nil || len(runsOut.Items) != 1 || runsOut.Items[0].AfterSHA != headSHA {
			t.Fatalf("GET %s unexpected runs: %s (err=%v)", path, raw, err)
		}
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+uuid.NewString()+"/sync-runs", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing repo sync-runs status=%d want 404", resp.StatusCode)
	}

	// --- 5. Issues listing (seed via service, test ACL, filters, assignees/labels/source_uri mapping) ---
	if _, err := svc.UpsertIssues(ctx, bound.ID, []coregitkb.IssueInput{
		{
			Number:           7,
			ExternalID:       "ext-7",
			Title:            "Support code viewer tree",
			BodyMD:           "Add non-recursive tree endpoint.",
			State:            coregitkb.IssueStateOpen,
			Labels:           []string{"feature"},
			AssigneeExternal: "alice",
			AuthorExternal:   "bob",
			URL:              "https://example.com/issues/7",
		},
		{
			Number: 8,
			Title:  "Closed cleanup issue",
			BodyMD: "Completed.",
			State:  coregitkb.IssueStateClosed,
		},
	}); err != nil {
		t.Fatalf("seed UpsertIssues: %v", err)
	}

	resp, _ = tk.AuthRequest(t, noAccess, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/issues", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("noAccess GET issues status=%d want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+uuid.NewString()+"/issues", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing repo GET issues status=%d want 404", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/issues?state=invalid", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid state GET issues status=%d want 400", resp.StatusCode)
	}

	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/issues?state=open&q=tree", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET issues status=%d body=%s", resp.StatusCode, raw)
	}
	var issOut struct {
		Items []GitIssueView `json:"items"`
	}
	if err := json.Unmarshal(raw, &issOut); err != nil || len(issOut.Items) != 1 {
		t.Fatalf("unexpected GET issues response: %s (err=%v)", raw, err)
	}
	gotIss := issOut.Items[0]
	wantURI := fmt.Sprintf("fdb://%s/ext:git-kb/issue/%s#7", sp.Slug, bound.ID)
	if gotIss.Number != 7 || gotIss.RepositoryID != bound.ID || gotIss.Body != gotIss.BodyMD ||
		gotIss.Author != "bob" || gotIss.HTMLURL != "https://example.com/issues/7" ||
		len(gotIss.Assignees) != 1 || gotIss.Assignees[0] != "alice" ||
		len(gotIss.Labels) != 1 || gotIss.Labels[0] != "feature" || gotIss.SourceURI != wantURI {
		t.Fatalf("unexpected GitIssueView mapping: %+v", gotIss)
	}

	// --- 6. Blob viewer (canonical & legacy alias + ACL + 400 traversal + 404 missing) ---
	for _, base := range []string{
		"/api/v1/git/repositories/" + bound.ID + "/blob",
		"/api/v1/git-repos/" + bound.ID + "/blob",
	} {
		q := "?ref=main&path=" + url.QueryEscape("pkg/calc.go")
		resp, _ = tk.AuthRequest(t, noAccess, http.MethodGet, base+q, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("noAccess GET %s status=%d want 403", base, resp.StatusCode)
		}
		resp, raw = tk.AuthRequest(t, reader, http.MethodGet, base+q, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reader GET %s status=%d body=%s", base, resp.StatusCode, raw)
		}
		var blob coregitkb.FileBlob
		if err := json.Unmarshal(raw, &blob); err != nil || blob.Language != "go" || !strings.Contains(blob.Content, "func Add") {
			t.Fatalf("unexpected blob response from %s: %s (err=%v)", base, raw, err)
		}
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/blob?path="+url.QueryEscape("../etc/passwd"), nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("traversal blob status=%d want 400", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/blob?path=does-not-exist.go", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing file blob status=%d want 404", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+uuid.NewString()+"/blob?path=README.md", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing repo blob status=%d want 404", resp.StatusCode)
	}

	// --- 7. Tree browser (canonical route + subdir + ACL + 400 traversal + 404; retired /git-repos/{id}/tree alias returns 404) ---
	base := "/api/v1/git/repositories/" + bound.ID + "/tree"
	resp, _ = tk.AuthRequest(t, noAccess, http.MethodGet, base, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("noAccess GET %s status=%d want 403", base, resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, base+"?ref=main", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET %s status=%d body=%s", base, resp.StatusCode, raw)
	}
	var tree coregitkb.RepoTreeResult
	if err := json.Unmarshal(raw, &tree); err != nil || len(tree.Entries) != 2 || tree.Entries[0].Kind != "tree" || tree.Entries[0].Name != "pkg" {
		t.Fatalf("unexpected root tree from %s: %s (err=%v)", base, raw, err)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git-repos/"+bound.ID+"/tree?ref=main", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("retired legacy alias GET /api/v1/git-repos/{id}/tree status=%d want 404", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/tree?ref=main&path=pkg", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("subdir tree status=%d body=%s", resp.StatusCode, raw)
	}
	var subTree coregitkb.RepoTreeResult
	if err := json.Unmarshal(raw, &subTree); err != nil || subTree.Path != "pkg" || len(subTree.Entries) != 1 || subTree.Entries[0].Path != "pkg/calc.go" {
		t.Fatalf("unexpected subdir tree: %s (err=%v)", raw, err)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+bound.ID+"/tree?path="+url.QueryEscape("../etc"), nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("traversal tree status=%d want 400", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/git/repositories/"+uuid.NewString()+"/tree", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing repo tree status=%d want 404", resp.StatusCode)
	}

	// --- 8. Delete / Unbind repository (ACL + 404 + happy path + verify DB deleted) ---
	resp, _ = tk.AuthRequest(t, reader, http.MethodDelete, "/api/v1/git/repositories/"+bound.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader DELETE repo status=%d want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/git/repositories/"+uuid.NewString(), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing repo DELETE status=%d want 404", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/git/repositories/"+bound.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer DELETE repo status=%d want 200 body=%s", resp.StatusCode, raw)
	}
	var delOut struct {
		Deleted string `json:"deleted"`
	}
	if err := json.Unmarshal(raw, &delOut); err != nil || delOut.Deleted != bound.ID {
		t.Fatalf("unexpected DELETE output: %s (err=%v)", raw, err)
	}
	// Confirm repository is actually gone from DB and GET list returns empty
	if _, err := svc.GetRepository(ctx, bound.ID); !errors.Is(err, coregitkb.ErrNotFound) {
		t.Fatalf("expected ErrNotFound after DELETE, got %v", err)
	}
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/git/repositories", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("expected empty list after DELETE, got %d %s", resp.StatusCode, raw)
	}
}
