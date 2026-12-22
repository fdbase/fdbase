package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnvAndFlagPrecedenceURLAndToken(t *testing.T) {
	var seenAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/extensions":
			_, _ = w.Write([]byte(`{"items":[{"slug":"mod-workflows","version":"1.0.0","tier":"in_process","slots":["operator"],"health":{"healthy":true,"state":"ready"}}]}`))
		case "/api/v1/approvals":
			_, _ = w.Write([]byte(`{"items":[{"id":"apv_1","status":"pending"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	// 1. FDBASE_URL and FDBASE_TOKEN env vars
	var out, errBuf bytes.Buffer
	env := cliEnv{
		getenv: mapEnv(map[string]string{
			"FDBASE_URL":   srv.URL,
			"FDBASE_TOKEN": "tok_from_fdbase_token",
		}),
		stdout:     &out,
		stderr:     &errBuf,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	}
	if code := run(context.Background(), []string{"ext", "list", "--json"}, env); code != ExitOK {
		t.Fatalf("ext list with FDBASE_URL/FDBASE_TOKEN failed: code=%d stderr=%s", code, errBuf.String())
	}
	if seenAuth != "Bearer tok_from_fdbase_token" {
		t.Fatalf("expected Bearer tok_from_fdbase_token, got %q", seenAuth)
	}

	// 2. Global --url and --token override env vars
	out.Reset()
	errBuf.Reset()
	envBad := cliEnv{
		getenv: mapEnv(map[string]string{
			"FDBASE_URL":   "http://127.0.0.1:1",
			"FDBASE_TOKEN": "tok_old",
		}),
		stdout:     &out,
		stderr:     &errBuf,
		httpClient: srv.Client(),
		tmpDir:     t.TempDir(),
	}
	if code := run(context.Background(), []string{"--url", srv.URL, "--token", "tok_global_flag", "ext", "list"}, envBad); code != ExitOK {
		t.Fatalf("global --url/--token override failed: code=%d stderr=%s", code, errBuf.String())
	}
	if seenAuth != "Bearer tok_global_flag" {
		t.Fatalf("expected Bearer tok_global_flag, got %q", seenAuth)
	}

	// 3. Subcommand --url and --token override env vars
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"ext", "list", "--url", srv.URL, "--token", "tok_sub_flag"}, envBad); code != ExitOK {
		t.Fatalf("subcommand --url/--token override failed: code=%d stderr=%s", code, errBuf.String())
	}
	if seenAuth != "Bearer tok_sub_flag" {
		t.Fatalf("expected Bearer tok_sub_flag, got %q", seenAuth)
	}

	// 4. `approval` alias for `approve`
	out.Reset()
	errBuf.Reset()
	if code := run(context.Background(), []string{"approval", "list"}, env); code != ExitOK {
		t.Fatalf("approval list alias failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "apv_1") {
		t.Fatalf("expected apv_1 in approval list output, got: %s", out.String())
	}
}

func TestAllM8CommandsMockHTTP(t *testing.T) {
	var lastReqBody []byte
	var lastQuery string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastQuery = r.URL.RawQuery
		if r.Body != nil {
			lastReqBody, _ = io.ReadAll(r.Body)
		} else {
			lastReqBody = nil
		}
		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/extensions":
			_, _ = w.Write([]byte(`{"items":[
				{"slug":"mod-workflows","version":"1.0.0","tier":"in_process","slots":["operator"],"health":{"healthy":true,"state":"ready","message":"ok"}},
				{"slug":"mod-projects","version":"1.0.0","tier":"in_process","slots":["source"],"health":{"healthy":true,"state":"ready"}},
				{"slug":"mod-agent-rooms","version":"1.0.0","tier":"in_process","slots":["channel"],"health":{"healthy":true,"state":"ready"}},
				{"slug":"mod-git-kb","version":"1.0.0","tier":"in_process","slots":["source"],"health":{"healthy":true,"state":"ready"}},
				{"slug":"mod-meetings","version":"1.0.0","tier":"in_process","slots":["source","operator"],"health":{"healthy":true,"state":"ready"}},
				{"slug":"mod-collab","version":"1.0.0","tier":"in_process","slots":["ui"],"health":{"healthy":true,"state":"ready"}},
				{"slug":"mod-cloud-assets","version":"1.0.0","tier":"in_process","slots":["storage"],"health":{"healthy":true,"state":"ready"}},
				{"slug":"mod-dev-studio","version":"1.0.0","tier":"in_process","slots":["app","tool"],"health":{"healthy":true,"state":"ready"}}
			]}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/system/cluster":
			_, _ = w.Write([]byte(`{"ha_enabled":true,"node_id":"node-alpha","channel":"fdbase_ha_ctrl","bus_connected":true,"peer_url":"http://10.0.0.1:8080","nodes":[
				{"node_id":"node-alpha","peer_url":"http://10.0.0.1:8080","status":"online","self":true,"last_seen":"2026-12-16T21:00:00Z"},
				{"node_id":"node-beta","peer_url":"http://10.0.0.2:8080","status":"online","self":false,"last_seen":"2026-12-16T21:00:01Z"}
			]}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/workflows":
			_, _ = w.Write([]byte(`{"items":[{"id":"wf_1","name":"Daily Quote Digest","trigger_type":"schedule","enabled":true,"version":3}]}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workflows/wf_1/trigger":
			_, _ = w.Write([]byte(`{"id":"run_77","workflow_id":"wf_1","status":"succeeded","nodes":[{"id":"n1"}]}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/projects":
			_, _ = w.Write([]byte(`{"items":[{"id":"prj_1","slug":"q4-launch","name":"Q4 Launch","status":"active","visibility":"space","memory_version":4}]}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj_1/context/pack":
			_, _ = w.Write([]byte(`{"manifest":{"project_id":"prj_1","pack_hash":"sha256_deadbeef123456","memory_version":4,"budget_tokens":4096,"used_tokens":1280,"l1_tokens":220},"l1_invariants":["never leak PII"],"sections":[{"key":"brief","title":"Project Brief","tokens":320,"allocated_tokens":600,"items":[{"id":"i1"}]}],"total_tokens":1280}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/eng/git/repositories":
			_, _ = w.Write([]byte(`{"items":[{"id":"repo_1","slug":"fdbase","provider":"github","status":"ready","last_synced_commit":"abcdef1234567890","remote_url":"https://github.com/realchendahuang/fdbase.git"}]}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/git/repositories/repo_1/sync":
			_, _ = w.Write([]byte(`{"id":"gsync_1","repo_id":"repo_1","status":"succeeded","ref":"main","after_sha":"1234567890abcdef","files_indexed":42,"chunks_written":190}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/meetings":
			_, _ = w.Write([]byte(`{"items":[{"id":"mtg_1","title":"Weekly Forecast","source":"desktop_dual","consent_mode":"explicit","duration_sec":1800,"created_at":"2026-12-16T10:00:00Z"}]}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/backlinks":
			_, _ = w.Write([]byte(`{"uri":"fdb://sales/vfs/file/1","target_uri":"fdb://sales/vfs/file/1","inbound":[{"id":"bl_1","from_uri":"fdb://sales/table/t1/row/r1","to_uri":"fdb://sales/vfs/file/1","relation":"cites","weight":1.0}],"outbound":[],"nodes":[],"edges":[]}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/sales/comments":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"cmt_9","target_uri":"fdb://sales/vfs/file/1","author_id":"usr_alice","body":"Looks good","created_at":"2026-12-16T12:00:00Z"}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/asset-stores":
			_, _ = w.Write([]byte(`{"items":[{"id":"st_1","slug":"synology-nas","provider":"s3","role":"mirror","sync_mode":"delta","status":"ready","root_ref":"s3://sales-bucket/root"}]}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/spaces/sales/asset-conflicts":
			_, _ = w.Write([]byte(`{"items":[{"id":"cf_1","store_slug":"synology-nas","rel_path":"quotes/q4.xlsx","sync_state":"conflict","conflict_copy_path":"quotes/q4 (conflict).xlsx","size_bytes":20480}]}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/apps":
			_, _ = w.Write([]byte(`{"items":[{"id":"app_1","slug":"quote-portal","name":"Quote Portal","kind":"l2_microapp","active_release_version":"v1.0.0","enabled":true}]}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/apps/app_1/publish":
			_, _ = w.Write([]byte(`{"id":"app_1","slug":"quote-portal","kind":"l2_microapp","active_release_version":"v2.0.0","previous_version":"v1.0.0","enabled":true}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/apps/app_1/rollback":
			_, _ = w.Write([]byte(`{"id":"app_1","slug":"quote-portal","kind":"l2_microapp","active_release_version":"v1.0.0","previous_version":"v2.0.0","enabled":true}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/erp-connectors/erp_1/query":
			_, _ = w.Write([]byte(`{"connector_id":"erp_1","columns":["id","customer","amount"],"rows":[{"id":101,"customer":"Acme","amount":4500}],"row_count":1,"row_limit":100,"referenced_tables":["orders"],"executed_sql":"SELECT id, customer, amount FROM orders","duration_ms":14}`))

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/compute-nodes":
			_, _ = w.Write([]byte(`{"items":[{"id":"nd_1","slug":"gpu-worker-01","name":"GPU Worker 01","kind":"gpu","runtime_driver":"docker","max_slots":8,"active_slots":2,"status":"online","endpoint_url":"http://10.0.1.9:9000"}]}`))

		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"route not mocked: ` + r.Method + " " + r.URL.Path + `"}`))
		}
	}))
	defer srv.Close()

	runCLI := func(args ...string) (int, string, string) {
		var out, errBuf bytes.Buffer
		env := cliEnv{
			getenv: mapEnv(map[string]string{
				"FDBASE_URL":   srv.URL,
				"FDBASE_TOKEN": "fdb_m8_tok",
			}),
			stdout:     &out,
			stderr:     &errBuf,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
		code := run(context.Background(), args, env)
		return code, out.String(), errBuf.String()
	}

	// 1. ext list (default json + explicit --json + --table)
	code, out, errOut := runCLI("ext", "list")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, `"mod-workflows"`) || !strings.Contains(out, `"mod-dev-studio"`) {
		t.Fatalf("ext list default json failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("ext", "list", "--table")
	if code != ExitOK || !strings.Contains(out, "mod-workflows") || !strings.Contains(out, "mod-dev-studio") || !strings.Contains(out, "SLUG") {
		t.Fatalf("ext list --table failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, _ = runCLI("ext", "list", "--json")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, `"mod-cloud-assets"`) {
		t.Fatalf("ext list --json failed: code=%d out=%s", code, out)
	}

	// 2. cluster status (default json + --table + --json)
	code, out, errOut = runCLI("cluster", "status")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, `"ha_enabled": true`) {
		t.Fatalf("cluster status default json failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("cluster", "status", "--table")
	if code != ExitOK || !strings.Contains(out, "node-alpha") || !strings.Contains(out, "node-beta") || !strings.Contains(out, "PEER_NODE_ID") {
		t.Fatalf("cluster status --table failed: code=%d out=%s err=%s", code, out, errOut)
	}

	// 3. workflow list + trigger
	code, out, errOut = runCLI("workflow", "list", "--space", "sales", "--table")
	if code != ExitOK || !strings.Contains(out, "Daily Quote Digest") || !strings.Contains(out, "TRIGGER") {
		t.Fatalf("workflow list --table failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("workflow", "list", "--space", "sales")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, `"wf_1"`) {
		t.Fatalf("workflow list default json failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("workflow", "trigger", "wf_1", "--input", `{"order_id":"ord_9"}`, "--json")
	if code != ExitOK || !strings.Contains(out, "run_77") {
		t.Fatalf("workflow trigger failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(string(lastReqBody), `"trigger_event"`) || !strings.Contains(string(lastReqBody), `"ord_9"`) {
		t.Fatalf("expected trigger_event payload, got: %s", string(lastReqBody))
	}

	// 4. project list + context
	code, out, errOut = runCLI("project", "list", "--space", "sales", "--table")
	if code != ExitOK || !strings.Contains(out, "q4-launch") {
		t.Fatalf("project list failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("project", "context", "prj_1", "--query", "pricing", "--budget", "4096", "--format", "table")
	if code != ExitOK || !strings.Contains(out, "sha256_deadbeef") || !strings.Contains(out, "Project Brief") {
		t.Fatalf("project context failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(string(lastReqBody), `"budget_tokens":4096`) {
		t.Fatalf("expected budget_tokens in context pack payload, got: %s", string(lastReqBody))
	}

	// 5. git list + sync
	code, out, errOut = runCLI("git", "list", "--space", "eng", "--table")
	if code != ExitOK || !strings.Contains(out, "fdbase") {
		t.Fatalf("git list failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("git", "sync", "repo_1", "--ref", "main", "--force-full", "--table")
	if code != ExitOK || !strings.Contains(out, "gsync_1") || !strings.Contains(out, "190") {
		t.Fatalf("git sync failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(string(lastReqBody), `"force_full":true`) || !strings.Contains(string(lastReqBody), `"ref":"main"`) {
		t.Fatalf("unexpected git sync request body: %s", string(lastReqBody))
	}

	// 6. meeting list
	code, out, errOut = runCLI("meeting", "list", "--space", "sales", "--limit", "20", "--table")
	if code != ExitOK || !strings.Contains(out, "Weekly Forecast") {
		t.Fatalf("meeting list failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(lastQuery, "limit=20") {
		t.Fatalf("expected limit=20 query param, got %q", lastQuery)
	}

	// 7. collab backlinks + comment
	code, out, errOut = runCLI("collab", "backlinks", "--space", "sales", "--uri", "fdb://sales/vfs/file/1", "--table")
	if code != ExitOK || !strings.Contains(out, "inbound") || !strings.Contains(out, "bl_1") {
		t.Fatalf("collab backlinks failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(lastQuery, "uri=") {
		t.Fatalf("expected uri query param, got %q", lastQuery)
	}
	code, out, errOut = runCLI("collab", "comment", "--space", "sales", "--uri", "fdb://sales/vfs/file/1", "--body", "Looks good", "--mentions", "alice,bob", "--table")
	if code != ExitOK || !strings.Contains(out, "cmt_9") || !strings.Contains(out, "Looks good") {
		t.Fatalf("collab comment failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(string(lastReqBody), `"target_uri":"fdb://sales/vfs/file/1"`) || !strings.Contains(string(lastReqBody), `"alice"`) {
		t.Fatalf("unexpected collab comment body: %s", string(lastReqBody))
	}

	// 8. cloud stores + conflicts
	code, out, errOut = runCLI("cloud", "stores", "--space", "sales", "--table")
	if code != ExitOK || !strings.Contains(out, "synology-nas") {
		t.Fatalf("cloud stores failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("cloud", "conflicts", "--space", "sales", "--table")
	if code != ExitOK || !strings.Contains(out, "quotes/q4.xlsx") || !strings.Contains(out, "20.0KiB") {
		t.Fatalf("cloud conflicts failed: code=%d out=%s err=%s", code, out, errOut)
	}

	// 9. app list + publish + rollback
	code, out, errOut = runCLI("app", "list", "--space", "sales")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, "quote-portal") {
		t.Fatalf("app list default json failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("app", "list", "--space", "sales", "--table")
	if code != ExitOK || !strings.Contains(out, "quote-portal") || !strings.Contains(out, "VERSION") {
		t.Fatalf("app list --table failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("app", "publish", "app_1", "--version", "v2.0.0", "--payload", `{"entry":"index.html"}`, "--table")
	if code != ExitOK || !strings.Contains(out, "v2.0.0") || !strings.Contains(out, "v1.0.0") {
		t.Fatalf("app publish failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(string(lastReqBody), `"artifact_payload":{"entry":"index.html"}`) {
		t.Fatalf("unexpected app publish body: %s", string(lastReqBody))
	}
	code, out, errOut = runCLI("app", "rollback", "app_1", "--version", "v1.0.0", "--table")
	if code != ExitOK || !strings.Contains(out, "v1.0.0") {
		t.Fatalf("app rollback failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(string(lastReqBody), `"target_version":"v1.0.0"`) {
		t.Fatalf("unexpected app rollback body: %s", string(lastReqBody))
	}
	code, _, errOut = runCLI("app", "rollback", "app_1", "--json")
	if code != ExitOK || string(lastReqBody) != "{}" {
		t.Fatalf("app rollback without --version failed: code=%d body=%s err=%s", code, string(lastReqBody), errOut)
	}

	// 10. erp query (table + json)
	code, out, errOut = runCLI("erp", "query", "erp_1", "--sql", "SELECT id, customer, amount FROM orders", "--table")
	if code != ExitOK || !strings.Contains(out, "Acme") || !strings.Contains(out, "4500") || !strings.Contains(out, "(1 rows, 14ms)") {
		t.Fatalf("erp query --table failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, _ = runCLI("erp", "query", "erp_1", "--sql", "SELECT id FROM orders")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, `"connector_id": "erp_1"`) {
		t.Fatalf("erp query default json failed: code=%d out=%s", code, out)
	}

	// 12. node list (default json + --table)
	code, out, errOut = runCLI("node", "list")
	if code != ExitOK || !json.Valid([]byte(out)) || !strings.Contains(out, `"runtime_driver": "docker"`) {
		t.Fatalf("node list default json failed: code=%d out=%s err=%s", code, out, errOut)
	}
	code, out, errOut = runCLI("node", "list", "--table")
	if code != ExitOK || !strings.Contains(out, "gpu-worker-01") || !strings.Contains(out, "2/8") {
		t.Fatalf("node list --table failed: code=%d out=%s err=%s", code, out, errOut)
	}
}

func TestERPQueryAndErrorExitCodes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/erp-connectors/erp_bad_sql/query":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"only read-only SELECT queries are permitted"}`))
		case "/api/v1/erp-connectors/erp_denied/query":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"table salaries is not in allowed_tables whitelist"}`))
		case "/api/v1/erp-connectors/erp_missing/query":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"connector not found"}`))
		case "/api/v1/workflows/wf_hitl/trigger":
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"approval_id":"apv_wf_99","status":"waiting_approval"}`))
		case "/api/v1/system/cluster":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"authentication required"}`))
		case "/api/v1/apps/app_conflict/publish":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"release version already exists"}`))
		case "/api/v1/compute-nodes":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"internal failure"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	runCLI := func(args ...string) (int, string, string) {
		var out, errBuf bytes.Buffer
		env := cliEnv{
			getenv:     mapEnv(map[string]string{"FDBASE_URL": srv.URL}),
			stdout:     &out,
			stderr:     &errBuf,
			httpClient: srv.Client(),
			tmpDir:     t.TempDir(),
		}
		return run(context.Background(), args, env), out.String(), errBuf.String()
	}

	cases := []struct {
		name string
		args []string
		want int
	}{
		{"erp 400 unsafe SQL", []string{"erp", "query", "erp_bad_sql", "--sql", "DROP TABLE orders"}, ExitBadArgs},
		{"erp 403 table forbidden", []string{"erp", "query", "erp_denied", "--sql", "SELECT * FROM salaries"}, ExitForbidden},
		{"erp 404 connector not found", []string{"erp", "query", "erp_missing", "--sql", "SELECT 1"}, ExitNotFound},
		{"workflow 202 HITL pending", []string{"workflow", "trigger", "wf_hitl"}, ExitApprovalPending},
		{"cluster 401 unauthorized", []string{"cluster", "status"}, ExitForbidden},
		{"app publish 409 conflict", []string{"app", "publish", "app_conflict", "--version", "v1"}, ExitConflict},
		{"node list 500 server error", []string{"node", "list"}, ExitServerError},
		{"missing --sql", []string{"erp", "query", "erp_1"}, ExitBadArgs},
		{"invalid --input JSON", []string{"workflow", "trigger", "wf_1", "--input", "{bad"}, ExitBadArgs},
		{"invalid --payload JSON", []string{"app", "publish", "app_1", "--version", "v1", "--payload", "not-json"}, ExitBadArgs},
		{"invalid --format", []string{"ext", "list", "--format", "xml"}, ExitBadArgs},
		{"missing --space on cloud stores", []string{"cloud", "stores"}, ExitBadArgs},
		{"missing --body on collab comment", []string{"collab", "comment", "--space", "sales", "--uri", "fdb://sales/vfs/file/1"}, ExitBadArgs},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, errOut := runCLI(tc.args...)
			if code != tc.want {
				t.Fatalf("expected exit %d, got %d (stdout=%s stderr=%s)", tc.want, code, out, errOut)
			}
		})
	}
}

func makeSampleSQPKGZip(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("sqpkg.json")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte(`{"schemaVersion":"1.0","slug":"trade-kit","name":"Trade Kit","version":"1.0.0"}`))
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestSQPKGExportAndImport(t *testing.T) {
	sampleZip := makeSampleSQPKGZip(t)
	expectedSum := sha256.Sum256(sampleZip)
	expectedHex := hex.EncodeToString(expectedSum[:])

	var uploadedBytes []byte
	var uploadedFilename string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/sales/sqpkg/export":
			w.Header().Set("Content-Type", "application/zip")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(sampleZip)

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/missing/sqpkg/export":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"space not found"}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/sales/sqpkg/import":
			if err := r.ParseMultipartForm(10 << 20); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"bad multipart"}`))
				return
			}
			f, hdr, err := r.FormFile("file")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"missing file field"}`))
				return
			}
			defer f.Close()
			uploadedFilename = hdr.Filename
			uploadedBytes, _ = io.ReadAll(f)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"imported":true,"safe":true,"package_name":"Trade Kit","slug":"trade-kit","version":"1.0.0","files_checked":1,"tables_imported":2,"skills_imported":1,"apps_imported":1}`))

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/spaces/unsafe/sqpkg/import":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"unsafe sqpkg: binary executable blocked"}`))

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	tmp := t.TempDir()
	outZip := filepath.Join(tmp, "nested", "sales.sqpkg.zip")

	runCLI := func(args ...string) (int, string, string) {
		var out, errBuf bytes.Buffer
		env := cliEnv{
			getenv:     mapEnv(map[string]string{"FDBASE_URL": srv.URL, "FDBASE_TOKEN": "tok"}),
			stdout:     &out,
			stderr:     &errBuf,
			httpClient: srv.Client(),
			tmpDir:     tmp,
		}
		return run(context.Background(), args, env), out.String(), errBuf.String()
	}

	// 1. Export ZIP (--json)
	code, out, errOut := runCLI("sqpkg", "export", "--space", "sales", "--out", outZip, "--json")
	if code != ExitOK {
		t.Fatalf("sqpkg export failed: code=%d out=%s err=%s", code, out, errOut)
	}
	var exportMeta struct {
		Exported   bool   `json:"exported"`
		Space      string `json:"space"`
		OutputPath string `json:"output_path"`
		Bytes      int    `json:"bytes"`
		SHA256     string `json:"sha256"`
	}
	if err := json.Unmarshal([]byte(out), &exportMeta); err != nil {
		t.Fatalf("invalid export JSON: %v raw=%s", err, out)
	}
	if !exportMeta.Exported || exportMeta.Bytes != len(sampleZip) || exportMeta.SHA256 != expectedHex {
		t.Fatalf("unexpected export metadata: %+v", exportMeta)
	}
	gotDisk, err := os.ReadFile(outZip)
	if err != nil || !bytes.Equal(gotDisk, sampleZip) {
		t.Fatalf("exported zip file mismatch: err=%v len=%d want=%d", err, len(gotDisk), len(sampleZip))
	}

	// 2. Export error (404 -> exit 4) must NOT create file
	badOut := filepath.Join(tmp, "should-not-exist.sqpkg.zip")
	code, _, _ = runCLI("sqpkg", "export", "--space", "missing", "--out", badOut)
	if code != ExitNotFound {
		t.Fatalf("expected ExitNotFound (4), got %d", code)
	}
	if _, statErr := os.Stat(badOut); !os.IsNotExist(statErr) {
		t.Fatalf("expected output file not to exist after failed export")
	}

	// 3. Import ZIP (default json + --table mode)
	code, out, errOut = runCLI("sqpkg", "import", "--space", "sales", "--file", outZip)
	if code != ExitOK {
		t.Fatalf("sqpkg import failed: code=%d out=%s err=%s", code, out, errOut)
	}
	if !json.Valid([]byte(out)) || !strings.Contains(out, `"imported": true`) {
		t.Fatalf("expected valid JSON output from sqpkg import, got: %s", out)
	}
	if uploadedFilename != "sales.sqpkg.zip" || !bytes.Equal(uploadedBytes, sampleZip) {
		t.Fatalf("uploaded multipart mismatch: filename=%q len=%d want=%d", uploadedFilename, len(uploadedBytes), len(sampleZip))
	}
	code, out, errOut = runCLI("sqpkg", "import", "--space", "sales", "--file", outZip, "--table")
	if code != ExitOK || !strings.Contains(out, "Trade Kit") || !strings.Contains(out, "PACKAGE") {
		t.Fatalf("expected table output with Trade Kit, got code=%d out=%s err=%s", code, out, errOut)
	}

	// 4. Import blocked by security audit (400 -> ExitBadArgs)
	code, out, _ = runCLI("sqpkg", "import", "--space", "unsafe", "--file", outZip)
	if code != ExitBadArgs || !strings.Contains(out, "binary executable blocked") {
		t.Fatalf("expected ExitBadArgs (2) on unsafe sqpkg, got code=%d out=%s", code, out)
	}

	// 5. Missing local file -> ExitBadArgs
	code, _, _ = runCLI("sqpkg", "import", "--space", "sales", "--file", filepath.Join(tmp, "nope.sqpkg.zip"))
	if code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for missing local file, got %d", code)
	}
}

func TestSpill12KBOnNewCommands(t *testing.T) {
	// Generate a large /api/v1/compute-nodes payload exceeding 12 KiB in both JSON and table modes.
	var items []map[string]any
	for i := 0; i < 160; i++ {
		items = append(items, map[string]any{
			"id":             "node_" + strings.Repeat("x", 16),
			"slug":           "worker-pool-node-" + strings.Repeat("a", 24),
			"kind":           "gpu",
			"runtime_driver": "docker",
			"max_slots":      16,
			"active_slots":   4,
			"status":         "online",
			"endpoint_url":   "https://compute-worker.internal.example.com:9443/v1/dispatch",
		})
	}
	rawPayload, _ := json.Marshal(map[string]any{"items": items})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(rawPayload)
	}))
	defer srv.Close()

	for _, args := range [][]string{
		{"node", "list", "--json"},
		{"node", "list", "--table"},
	} {
		tmp := t.TempDir()
		var out, errBuf bytes.Buffer
		env := cliEnv{
			getenv:     mapEnv(map[string]string{"FDBASE_URL": srv.URL}),
			stdout:     &out,
			stderr:     &errBuf,
			httpClient: srv.Client(),
			tmpDir:     tmp,
		}
		if code := run(context.Background(), args, env); code != ExitOK {
			t.Fatalf("args %v failed: code=%d stderr=%s", args, code, errBuf.String())
		}
		var envOut spillEnvelope
		if err := json.Unmarshal(out.Bytes(), &envOut); err != nil {
			t.Fatalf("args %v expected spill envelope JSON, got err=%v raw=%s", args, err, out.String())
		}
		if !envOut.Truncated || envOut.Bytes <= MaxInlineStdoutBytes {
			t.Fatalf("args %v unexpected spill envelope: %+v", args, envOut)
		}
		spilled, err := os.ReadFile(envOut.OutputPath)
		if err != nil || len(spilled) != envOut.Bytes {
			t.Fatalf("args %v failed reading spilled output: err=%v len=%d want=%d", args, err, len(spilled), envOut.Bytes)
		}
	}
}
