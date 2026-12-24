//go:build e2e

package e2e_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

type layer3DaemonHarness struct {
	baseURL     string
	tempDSN     string
	ownerCookie *http.Cookie
	ownerPAT    string
	httpClient  *http.Client
	proc        *exec.Cmd
	stdout      *lockedBuffer
	stderr      *lockedBuffer
	stopped     bool
}

func (h *layer3DaemonHarness) doCookieJSON(
	t *testing.T,
	ctx context.Context,
	method, path string,
	body any,
) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal cookie request %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, h.baseURL+path, reader)
	if err != nil {
		t.Fatalf("new cookie request %s %s: %v", method, path, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Origin", h.baseURL)
	if h.ownerCookie != nil {
		req.AddCookie(h.ownerCookie)
	}
	resp, err := h.httpClient.Do(req)
	if err != nil {
		t.Fatalf("cookie %s %s failed: %v", method, path, err)
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read cookie response %s %s: %v", method, path, err)
	}
	return resp.StatusCode, rawResp
}

func (h *layer3DaemonHarness) uploadChunkedFile(
	t *testing.T,
	ctx context.Context,
	spaceSlug, relPath, mimeType string,
	payload []byte,
) (int, []byte) {
	t.Helper()
	status, initRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
		h.baseURL+"/api/v1/spaces/"+spaceSlug+"/uploads/init", h.ownerPAT,
		map[string]any{
			"path":       relPath,
			"size_bytes": len(payload),
			"mime_type":  mimeType,
		},
	)
	if status != http.StatusCreated {
		t.Fatalf("uploads/init %s expected 201, got %d: %s", relPath, status, string(initRaw))
	}
	var initOut struct {
		UploadID string `json:"upload_id"`
	}
	if err := json.Unmarshal(initRaw, &initOut); err != nil || initOut.UploadID == "" {
		t.Fatalf("decode uploads/init %s: %v (%s)", relPath, err, string(initRaw))
	}

	partReq, err := http.NewRequestWithContext(ctx, http.MethodPut,
		h.baseURL+"/api/v1/spaces/"+spaceSlug+"/uploads/"+initOut.UploadID+"/parts/1",
		bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("new upload part req %s: %v", relPath, err)
	}
	partReq.Header.Set("Authorization", "Bearer "+h.ownerPAT)
	partResp, err := h.httpClient.Do(partReq)
	if err != nil {
		t.Fatalf("PUT upload part %s: %v", relPath, err)
	}
	partBody, _ := io.ReadAll(partResp.Body)
	_ = partResp.Body.Close()
	if partResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT upload part %s expected 200, got %d: %s", relPath, partResp.StatusCode, string(partBody))
	}

	return doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
		h.baseURL+"/api/v1/spaces/"+spaceSlug+"/uploads/"+initOut.UploadID+"/complete",
		h.ownerPAT, nil)
}

func (h *layer3DaemonHarness) shutdownAndAssertClean(t *testing.T) {
	t.Helper()
	if h.stopped || h.proc == nil || h.proc.Process == nil {
		return
	}
	h.stopped = true
	if err := h.proc.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("send SIGTERM to fdbased: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- h.proc.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("fdbased did not exit cleanly on SIGTERM: %v\nSTDOUT:\n%s\nSTDERR:\n%s",
				err, h.stdout.String(), h.stderr.String())
		}
	case <-time.After(10 * time.Second):
		_ = h.proc.Process.Kill()
		<-done
		t.Fatalf("fdbased timed out shutting down on SIGTERM\nSTDOUT:\n%s\nSTDERR:\n%s",
			h.stdout.String(), h.stderr.String())
	}
}

func bootLayer3Daemon(
	t *testing.T,
	ctx context.Context,
	fdbasedBin, profile, patchYAML string,
) *layer3DaemonHarness {
	t.Helper()
	tempDSN := createIsolatedPG17DB(t, "fdbase_l3e2e")
	port := reserveFreeTCPPort(t)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	dataDir := t.TempDir()
	webDistDir := t.TempDir()

	stubHTML := `<!doctype html><html><head><!--FDBASE_BRAND--><title>FDBase L3 E2E</title></head><body><div id="root"></div></body></html>`
	if err := os.WriteFile(filepath.Join(webDistDir, "index.html"), []byte(stubHTML), 0o644); err != nil {
		t.Fatalf("write stub index.html: %v", err)
	}

	env := append(os.Environ(),
		fmt.Sprintf("FDBASE_PORT=%d", port),
		fmt.Sprintf("PORT=%d", port),
		"FDBASE_PROFILE="+profile,
		"FDBASE_DATABASE_URL="+tempDSN,
		"FDBASE_DATABASE_DIRECT_URL="+tempDSN,
		"DATABASE_URL="+tempDSN,
		"FDBASE_DATA_DIR="+dataDir,
		"FDBASE_WEB_DIST_DIR="+webDistDir,
		"FDBASE_PUBLIC_URL="+baseURL,
		"FDBASE_OFFLINE_MODE=true",
		"FDBASE_UPDATE_CHECK_ENABLED=false",
	)
	if strings.TrimSpace(patchYAML) != "" {
		patchPath := filepath.Join(t.TempDir(), "fdbase.patch.yaml")
		if err := os.WriteFile(patchPath, []byte(patchYAML), 0o600); err != nil {
			t.Fatalf("write patch yaml: %v", err)
		}
		env = append(env, "FDBASE_PATCH_FILE="+patchPath)
	}

	stdoutBuf := &lockedBuffer{}
	stderrBuf := &lockedBuffer{}
	proc := exec.CommandContext(ctx, fdbasedBin)
	proc.Env = env
	proc.Stdout = stdoutBuf
	proc.Stderr = stderrBuf

	if err := proc.Start(); err != nil {
		t.Fatalf("start compiled fdbased (%s): %v", profile, err)
	}

	h := &layer3DaemonHarness{
		baseURL:    baseURL,
		tempDSN:    tempDSN,
		httpClient: &http.Client{Timeout: 15 * time.Second},
		proc:       proc,
		stdout:     stdoutBuf,
		stderr:     stderrBuf,
	}
	t.Cleanup(func() {
		if !h.stopped {
			h.stopped = true
			stopProcessCleanly(h.proc)
		}
	})

	ready := false
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		resp, reqErr := h.httpClient.Get(baseURL + "/api/v1/readyz")
		if reqErr == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("compiled fdbased (%s) did not become ready.\nSTDOUT:\n%s\nSTDERR:\n%s",
			profile, stdoutBuf.String(), stderrBuf.String())
	}

	// Bootstrap owner account over real HTTP.
	bootBody := `{"org_name":"L3 Seal E2E Org","mode":"enterprise","base_currency":"USD","default_locale":"en","default_timezone":"UTC","username":"l3owner","email":"l3owner@test.local","display_name":"L3 Owner","password":"L3SealE2EPass#2026!"}`
	bootReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	if err != nil {
		t.Fatalf("new bootstrap req: %v", err)
	}
	bootReq.Header.Set("Content-Type", "application/json")
	bootReq.Header.Set("Origin", baseURL)
	bootResp, err := h.httpClient.Do(bootReq)
	if err != nil {
		t.Fatalf("POST /api/v1/setup/bootstrap: %v", err)
	}
	bootRaw, _ := io.ReadAll(bootResp.Body)
	bootCookies := bootResp.Cookies()
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusOK && bootResp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap status=%d body=%s", bootResp.StatusCode, string(bootRaw))
	}
	for _, c := range bootCookies {
		if c.Name == "fdbase_session" {
			h.ownerCookie = c
			break
		}
	}
	if h.ownerCookie == nil {
		t.Fatalf("bootstrap did not set fdbase_session cookie")
	}

	// Mint full-scope owner PAT for Bearer API calls.
	tokStatus, tokRaw := h.doCookieJSON(t, ctx, http.MethodPost, "/api/v1/auth/tokens", map[string]any{
		"name":            "l3-e2e-owner-pat",
		"scopes":          []string{"*"},
		"expires_in_days": 1,
	})
	if tokStatus != http.StatusOK && tokStatus != http.StatusCreated {
		t.Fatalf("mint owner PAT status=%d body=%s", tokStatus, string(tokRaw))
	}
	var tokOut struct {
		RawToken string `json:"raw_token"`
	}
	if err := json.Unmarshal(tokRaw, &tokOut); err != nil || tokOut.RawToken == "" {
		t.Fatalf("decode owner PAT: %v (%s)", err, string(tokRaw))
	}
	h.ownerPAT = tokOut.RawToken

	return h
}

// TestLayer3_Bricks_RealBinary_E2E builds the unmodified static `fdbased` binary ONCE
// (`CGO_ENABLED=0`) and verifies Layer 3 multi-brick toggling and full-stack lifecycle
// over real loopback HTTP against isolated temporary PostgreSQL 17 databases.
func TestLayer3_Bricks_RealBinary_E2E(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()

	repoRoot := resolveRepoRoot(t)
	serverDir := filepath.Join(repoRoot, "server")
	binDir := t.TempDir()
	fdbasedBin := filepath.Join(binDir, "fdbased")
	buildGoBinary(t, ctx, serverDir, "./cmd/fdbased", fdbasedBin, true)

	t.Run("Toggle_ExtRefineryDisabled_VFSHealthy", func(t *testing.T) {
		h := bootLayer3Daemon(t, ctx, fdbasedBin, "enterprise", "disable:\n  - ext-refinery\n")

		// Verify owner login works cleanly over real HTTP.
		loginStatus, loginRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/auth/login", "",
			map[string]any{"username": "l3owner", "password": "L3SealE2EPass#2026!"},
		)
		if loginStatus != http.StatusOK || !strings.Contains(string(loginRaw), `"l3owner"`) {
			t.Fatalf("POST /api/v1/auth/login expected 200, got %d: %s", loginStatus, string(loginRaw))
		}

		// Create Space.
		spaceSlug := "l3-toggle-vfs"
		status, raw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces", h.ownerPAT,
			map[string]any{"slug": spaceSlug, "name": "L3 Toggle VFS Space", "kind": "department"},
		)
		if status != http.StatusCreated {
			t.Fatalf("POST /api/v1/spaces expected 201, got %d: %s", status, string(raw))
		}

		// Verify /api/v1/extensions/ui-manifest has ZERO refinery slots (refinery-*) and refinery capability disabled.
		status, uiRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/extensions/ui-manifest", h.ownerPAT, nil)
		if status != http.StatusOK {
			t.Fatalf("GET /api/v1/extensions/ui-manifest expected 200, got %d: %s", status, string(uiRaw))
		}
		var uiManifest struct {
			Capabilities map[string]bool `json:"capabilities"`
			Slots        []struct {
				ID        string `json:"id"`
				Extension string `json:"extension"`
			} `json:"slots"`
		}
		if err := json.Unmarshal(uiRaw, &uiManifest); err != nil {
			t.Fatalf("decode ui-manifest: %v (%s)", err, string(uiRaw))
		}
		if uiManifest.Capabilities["refinery"] || uiManifest.Capabilities["ext-refinery"] {
			t.Fatalf("expected refinery capabilities false when ext-refinery disabled, got %+v", uiManifest.Capabilities)
		}
		hasVFSSlot := false
		for _, sl := range uiManifest.Slots {
			if sl.Extension == "ext-refinery" || strings.HasPrefix(sl.ID, "refinery-") {
				t.Fatalf("expected zero refinery slots in ui-manifest, found %+v", sl)
			}
			if sl.ID == "vfs-spaces-nav" {
				hasVFSSlot = true
			}
		}
		if !hasVFSSlot {
			t.Fatalf("expected vfs-spaces-nav slot present when ext-vfs enabled, got %+v", uiManifest.Slots)
		}

		// Verify refinery endpoints return HTTP 404 when ext-refinery is disabled.
		for _, ep := range []string{
			"/api/v1/spaces/" + spaceSlug + "/refinery/status",
			"/api/v1/spaces/" + spaceSlug + "/files/refined?path=" + url.QueryEscape("docs/guide.md"),
		} {
			st, body := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+ep, h.ownerPAT, nil)
			if st != http.StatusNotFound {
				t.Fatalf("GET %s expected 404 when ext-refinery disabled, got %d: %s", ep, st, string(body))
			}
		}

		// Verify ext-vfs full CRUD succeeds 100%: folder -> upload Markdown -> list tree -> read -> rename/move -> delete.
		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/folders", h.ownerPAT,
			map[string]any{"path": "docs"},
		)
		if status != http.StatusCreated {
			t.Fatalf("create folder docs expected 201, got %d: %s", status, string(raw))
		}

		mdContent := "# VFS Standalone Guide\n\nVerified without ext-refinery active.\n"
		status, raw = h.uploadChunkedFile(t, ctx, spaceSlug, "docs/guide.md", "text/markdown", []byte(mdContent))
		if status != http.StatusOK {
			t.Fatalf("upload docs/guide.md expected 200, got %d: %s", status, string(raw))
		}
		if strings.Contains(string(raw), `"refinery_warning"`) {
			t.Fatalf("upload without ext-refinery must not emit refinery_warning: %s", string(raw))
		}

		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/tree?path=docs", h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(raw), `"guide.md"`) {
			t.Fatalf("GET tree docs expected 200 with guide.md, got %d: %s", status, string(raw))
		}

		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/file?path="+url.QueryEscape("docs/guide.md"), h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(raw), "Verified without ext-refinery active.") {
			t.Fatalf("GET file docs/guide.md expected 200 with content, got %d: %s", status, string(raw))
		}

		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/entries/move", h.ownerPAT,
			map[string]any{"from_path": "docs/guide.md", "to_path": "docs/guide-renamed.md"},
		)
		if status != http.StatusOK {
			t.Fatalf("POST entries/move expected 200, got %d: %s", status, string(raw))
		}

		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/file?path="+url.QueryEscape("docs/guide-renamed.md"), h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(raw), "VFS Standalone Guide") {
			t.Fatalf("GET renamed file expected 200, got %d: %s", status, string(raw))
		}

		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodDelete,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/file?path="+url.QueryEscape("docs/guide-renamed.md"), h.ownerPAT, nil)
		if status != http.StatusOK {
			t.Fatalf("DELETE renamed file expected 200, got %d: %s", status, string(raw))
		}

		status, _ = doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/file?path="+url.QueryEscape("docs/guide-renamed.md"), h.ownerPAT, nil)
		if status != http.StatusNotFound {
			t.Fatalf("GET deleted file expected 404, got %d", status)
		}

		hz, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/healthz", "", nil)
		rz, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/readyz", "", nil)
		if hz != http.StatusOK || rz != http.StatusOK {
			t.Fatalf("expected 200 healthz/readyz, got healthz=%d readyz=%d", hz, rz)
		}
		h.shutdownAndAssertClean(t)
	})

	t.Run("Enterprise_MultiBrick_FullStackLifecycle", func(t *testing.T) {
		h := bootLayer3Daemon(t, ctx, fdbasedBin, "enterprise", "")

		// Create primary workspace space + local_only isolation space.
		spaceSlug := "l3-enterprise"
		status, raw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces", h.ownerPAT,
			map[string]any{"slug": spaceSlug, "name": "L3 Enterprise Space", "kind": "department"},
		)
		if status != http.StatusCreated {
			t.Fatalf("create enterprise space expected 201, got %d: %s", status, string(raw))
		}
		localSlug := "l3-local-only"
		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces", h.ownerPAT,
			map[string]any{"slug": localSlug, "name": "L3 Local Only Space", "kind": "department", "model_policy": "local_only"},
		)
		if status != http.StatusCreated {
			t.Fatalf("create local_only space expected 201, got %d: %s", status, string(raw))
		}

		// 1. VFS + Refinery: upload Markdown + CSV files, verify /refinery/status and /files/refined return 200 with parsed content.
		mdContent := "# Q4 Pricing Specification\n\nTarget gross margin for Acme Widget is 32% with standard FOB terms.\n"
		status, raw = doAuthedJSON(t, ctx, h.httpClient, http.MethodPut,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/file", h.ownerPAT,
			map[string]any{"path": "docs/pricing-spec.md", "content": mdContent},
		)
		if status != http.StatusOK {
			t.Fatalf("PUT markdown file expected 200, got %d: %s", status, string(raw))
		}

		csvContent := "sku,qty,unit_price\nWDG-100,12,45.50\nWDG-200,5,120.00\n"
		status, raw = h.uploadChunkedFile(t, ctx, spaceSlug, "data/quotes.csv", "text/csv", []byte(csvContent))
		if status != http.StatusOK {
			t.Fatalf("upload CSV file expected 200, got %d: %s", status, string(raw))
		}

		status, refStatusRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/refinery/status", h.ownerPAT, nil)
		if status != http.StatusOK {
			t.Fatalf("GET /refinery/status expected 200, got %d: %s", status, string(refStatusRaw))
		}

		status, refMDRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/files/refined?path="+url.QueryEscape("docs/pricing-spec.md")+"&format=markdown",
			h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(refMDRaw), "Acme Widget") {
			t.Fatalf("GET /files/refined markdown expected 200 with parsed content, got %d: %s", status, string(refMDRaw))
		}

		status, refCSVRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/files/refined?path="+url.QueryEscape("data/quotes.csv")+"&format=markdown",
			h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(refCSVRaw), "WDG-100") {
			t.Fatalf("GET /files/refined csv expected 200 with parsed content, got %d: %s", status, string(refCSVRaw))
		}

		// 2. Tables + Formula: create table with text/number + formula fields, insert, update, query & assert computed values.
		status, tblRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/tables", h.ownerPAT,
			map[string]any{
				"slug": "quotes-ledger",
				"name": "Quotes Ledger",
				"fields": []map[string]any{
					{"field_key": "sku", "name": "SKU", "type": "text"},
					{"field_key": "qty", "name": "Quantity", "type": "number"},
					{"field_key": "unit_price", "name": "Unit Price", "type": "number"},
					{"field_key": "total", "name": "Total", "type": "formula", "options": map[string]any{"expression": "qty * unit_price"}},
				},
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("create table expected 201, got %d: %s", status, string(tblRaw))
		}
		var tblOut struct {
			Table struct {
				ID string `json:"id"`
			} `json:"table"`
		}
		if err := json.Unmarshal(tblRaw, &tblOut); err != nil || tblOut.Table.ID == "" {
			t.Fatalf("decode created table: %v (%s)", err, string(tblRaw))
		}
		tableID := tblOut.Table.ID

		status, rec1Raw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/tables/"+tableID+"/records", h.ownerPAT,
			map[string]any{"data": map[string]any{"sku": "WDG-100", "qty": 10, "unit_price": 25}},
		)
		if status != http.StatusCreated {
			t.Fatalf("insert record 1 expected 201, got %d: %s", status, string(rec1Raw))
		}
		var rec1 struct {
			ID          string         `json:"id"`
			DataVersion int            `json:"data_version"`
			Computed    map[string]any `json:"computed"`
		}
		if err := json.Unmarshal(rec1Raw, &rec1); err != nil || rec1.ID == "" {
			t.Fatalf("decode record 1: %v (%s)", err, string(rec1Raw))
		}
		if got, ok := rec1.Computed["total"].(float64); !ok || got != 250 {
			t.Fatalf("expected initial computed total=250, got %v (%s)", rec1.Computed["total"], string(rec1Raw))
		}

		// Update record 1 qty 10 -> 14 and assert formula recalculates to 350.
		status, updRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPatch,
			h.baseURL+"/api/v1/tables/"+tableID+"/records/"+rec1.ID, h.ownerPAT,
			map[string]any{
				"data":                  map[string]any{"qty": 14},
				"expected_data_version": rec1.DataVersion,
			},
		)
		if status != http.StatusOK {
			t.Fatalf("update record 1 expected 200, got %d: %s", status, string(updRaw))
		}

		status, qRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/tables/"+tableID+"/records/query", h.ownerPAT,
			map[string]any{"limit": 10},
		)
		if status != http.StatusOK {
			t.Fatalf("query records expected 200, got %d: %s", status, string(qRaw))
		}
		var queryOut struct {
			Items []struct {
				ID       string         `json:"id"`
				Computed map[string]any `json:"computed"`
			} `json:"items"`
		}
		if err := json.Unmarshal(qRaw, &queryOut); err != nil || len(queryOut.Items) != 1 {
			t.Fatalf("decode query records: %v (%s)", err, string(qRaw))
		}
		if got, ok := queryOut.Items[0].Computed["total"].(float64); !ok || got != 350 {
			t.Fatalf("expected recomputed formula total=350 after update, got %v (%s)", queryOut.Items[0].Computed["total"], string(qRaw))
		}

		// 3. Meetings (Zero Cross-Brick FK): ingest meeting with synthetic audio_file_id (no FK to space_files) and verify canonical fdb:// URIs.
		syntheticAudioID := "11111111-2222-4333-8444-555555555555"
		status, mtgRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/meetings", h.ownerPAT,
			map[string]any{
				"title":          "Q4 Pricing Alignment Sync",
				"audio_file_id":  syntheticAudioID,
				"transcript_raw": "[00:00:08] Alice: We agreed to lock Acme Widget unit price at 25 USD.\n[00:00:32] Bob: Action: @Alice will publish the Q4 pricing memo.",
				"format":         "text",
				"consent_ack":    true,
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("create meeting expected 201, got %d: %s", status, string(mtgRaw))
		}
		var mtg struct {
			ID           string `json:"id"`
			AudioFileID  string `json:"audio_file_id"`
			AudioFileURI string `json:"audio_file_uri"`
			SourceURI    string `json:"source_uri"`
		}
		if err := json.Unmarshal(mtgRaw, &mtg); err != nil || mtg.ID == "" {
			t.Fatalf("decode meeting: %v (%s)", err, string(mtgRaw))
		}
		wantAudioURI := "fdb://files/" + syntheticAudioID
		wantMeetingURI := "fdb://" + spaceSlug + "/ext:meetings/meeting/" + mtg.ID
		if mtg.AudioFileURI != wantAudioURI || mtg.SourceURI != wantMeetingURI {
			t.Fatalf("meeting canonical URI mismatch: got audio=%q source=%q, want audio=%q source=%q",
				mtg.AudioFileURI, mtg.SourceURI, wantAudioURI, wantMeetingURI)
		}

		status, getMtgRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/meetings/"+mtg.ID, h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(getMtgRaw), wantAudioURI) || !strings.Contains(string(getMtgRaw), wantMeetingURI) {
			t.Fatalf("GET meeting did not persist canonical URIs: status=%d body=%s", status, string(getMtgRaw))
		}

		// 4. Projects Context Pack (Zero Cross-Brick SQL): create project, link VFS file & meeting, approve memory, assemble Context Pack via SPI bridges.
		status, projRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/projects", h.ownerPAT,
			map[string]any{
				"slug":       "q4-pricing-launch",
				"name":       "Q4 Pricing Launch",
				"brief_md":   "Coordinate Q4 Acme Widget pricing rollout and FOB margin floor.",
				"visibility": "space",
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("create project expected 201, got %d: %s", status, string(projRaw))
		}
		var proj struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(projRaw, &proj); err != nil || proj.ID == "" {
			t.Fatalf("decode project: %v (%s)", err, string(projRaw))
		}

		vfsFileURI := "fdb://" + spaceSlug + "/vfs/file/docs/pricing-spec.md"
		for _, targetURI := range []string{vfsFileURI, wantMeetingURI} {
			st, lRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
				h.baseURL+"/api/v1/projects/"+proj.ID+"/links", h.ownerPAT,
				map[string]any{
					"target_uri": targetURI,
					"relation":   "source",
					"pinned":     true,
					"weight":     1.5,
				},
			)
			if st != http.StatusCreated {
				t.Fatalf("link %s to project expected 201, got %d: %s", targetURI, st, string(lRaw))
			}
		}

		status, memRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/projects/"+proj.ID+"/memories", h.ownerPAT,
			map[string]any{
				"kind":       "decision",
				"title":      "Lock Acme Widget Floor Margin",
				"content_md": "All Q4 quotes must maintain at least 30% gross margin.",
				"authority":  "human",
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("propose memory expected 201, got %d: %s", status, string(memRaw))
		}
		var mem struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(memRaw, &mem); err != nil || mem.ID == "" {
			t.Fatalf("decode memory: %v (%s)", err, string(memRaw))
		}
		// Human reviewer cookie gate: Bearer token must be rejected 403; session cookie approves 200.
		bearerApvStatus, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/projects/"+proj.ID+"/memories/"+mem.ID+"/approve", h.ownerPAT, nil)
		if bearerApvStatus != http.StatusForbidden {
			t.Fatalf("approve memory with Bearer PAT expected 403, got %d", bearerApvStatus)
		}
		cookieApvStatus, cookieApvRaw := h.doCookieJSON(t, ctx, http.MethodPost,
			"/api/v1/projects/"+proj.ID+"/memories/"+mem.ID+"/approve", nil)
		if cookieApvStatus != http.StatusOK || !strings.Contains(string(cookieApvRaw), `"active"`) {
			t.Fatalf("approve memory via human cookie expected 200 active, got %d: %s", cookieApvStatus, string(cookieApvRaw))
		}

		status, packRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/projects/"+proj.ID+"/context/pack", h.ownerPAT,
			map[string]any{
				"query":         "Acme Widget pricing margin",
				"budget_tokens": 4000,
				"l1_invariants": []string{"Enforce Space ACL on all context slices."},
			},
		)
		if status != http.StatusOK {
			t.Fatalf("POST context/pack expected 200, got %d: %s", status, string(packRaw))
		}
		var packOut struct {
			Manifest struct {
				PackHash string `json:"pack_hash"`
			} `json:"manifest"`
			Sections []struct {
				Name  string `json:"name"`
				Items []any  `json:"items"`
			} `json:"sections"`
		}
		if err := json.Unmarshal(packRaw, &packOut); err != nil || packOut.Manifest.PackHash == "" || len(packOut.Sections) != 7 {
			t.Fatalf("expected 7-section Context Pack with pack_hash, err=%v raw=%s", err, string(packRaw))
		}
		secItems := make(map[string]int, len(packOut.Sections))
		for _, s := range packOut.Sections {
			secItems[s.Name] = len(s.Items)
		}
		if secItems["brief"] == 0 || secItems["decisions"] == 0 || secItems["sources"] == 0 {
			t.Fatalf("expected brief, decisions, and sources sections populated via L2 SPI bridges, got counts=%+v raw=%s", secItems, string(packRaw))
		}

		// 5. Workflows: create workflow DAG, list, and inspect via dry-run.
		status, wfRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/workflows", h.ownerPAT,
			map[string]any{
				"name":         "Quote Approval DAG",
				"description":  "Multi-step E2E DAG",
				"trigger_type": "manual",
				"steps": []map[string]any{
					{"id": "step_notify_1", "type": "notify", "config": map[string]any{"title": "Received {{trigger.sku}}"}},
					{"id": "step_cond_2", "type": "condition", "config": map[string]any{"field": "trigger.qty", "operator": "gt", "value": "5"}},
				},
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("create workflow expected 201, got %d: %s", status, string(wfRaw))
		}
		var wf struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(wfRaw, &wf); err != nil || wf.ID == "" {
			t.Fatalf("decode workflow: %v (%s)", err, string(wfRaw))
		}

		status, wfListRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/spaces/"+spaceSlug+"/workflows", h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(wfListRaw), wf.ID) {
			t.Fatalf("list workflows expected 200 containing %s, got %d: %s", wf.ID, status, string(wfListRaw))
		}

		status, dryRunRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/workflows/"+wf.ID+"/dry-run", h.ownerPAT,
			map[string]any{"trigger_event": map[string]any{"sku": "WDG-100", "qty": 14}},
		)
		if status != http.StatusOK || !strings.Contains(string(dryRunRaw), `"is_dry_run":true`) {
			t.Fatalf("workflow dry-run expected 200 is_dry_run=true, got %d: %s", status, string(dryRunRaw))
		}

		// 6. Conversations + AgentRooms: create profile, enforce local_only isolation, create conversation, post message, verify persistence & promote-kb.
		status, profRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/agent-profiles", h.ownerPAT,
			map[string]any{
				"space_slug": spaceSlug,
				"slug":       "pricing-analyst",
				"name":       "Pricing Analyst",
				"kind":       "internal",
				"persona_md": "Analyze Q4 widget pricing quotes.",
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("create agent profile expected 201, got %d: %s", status, string(profRaw))
		}

		// Local-only space isolation: external_acp profile MUST be rejected with 403.
		isoStatus, isoRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/agent-profiles", h.ownerPAT,
			map[string]any{
				"space_slug": localSlug,
				"slug":       "blocked-cloud-agent",
				"name":       "Blocked Cloud Agent",
				"kind":       "external_acp",
			},
		)
		if isoStatus != http.StatusForbidden {
			t.Fatalf("local_only space external_acp profile expected 403 isolation, got %d: %s", isoStatus, string(isoRaw))
		}

		status, convRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/conversations", h.ownerPAT,
			map[string]any{
				"space_slug": spaceSlug,
				"project_id": proj.ID,
				"title":      "Q4 Pricing Room",
				"kind":       "group",
				"mode":       "direct",
			},
		)
		if status != http.StatusCreated {
			t.Fatalf("create conversation expected 201, got %d: %s", status, string(convRaw))
		}
		var conv struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(convRaw, &conv); err != nil || conv.ID == "" {
			t.Fatalf("decode conversation: %v (%s)", err, string(convRaw))
		}

		msgText := "Summarize Q4 Acme Widget pricing decision for board review."
		status, sendRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/conversations/"+conv.ID+"/messages", h.ownerPAT,
			map[string]any{"content": msgText, "mode": "execute"},
		)
		if status != http.StatusAccepted && status != http.StatusOK && status != http.StatusCreated {
			t.Fatalf("POST conversation message expected 202/200/201, got %d: %s", status, string(sendRaw))
		}

		status, msgsRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/conversations/"+conv.ID+"/messages", h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(msgsRaw), msgText) {
			t.Fatalf("GET conversation messages expected persisted user message, got %d: %s", status, string(msgsRaw))
		}

		status, promoRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/conversations/"+conv.ID+"/promote-kb", h.ownerPAT,
			map[string]any{"seq": 1},
		)
		if status != http.StatusOK || !strings.Contains(string(promoRaw), `"count":1`) {
			t.Fatalf("POST promote-kb expected 200 count=1, got %d: %s", status, string(promoRaw))
		}

		status, stopRoomRaw := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/conversations/"+conv.ID+"/room-stop", h.ownerPAT, nil)
		if status != http.StatusOK || !strings.Contains(string(stopRoomRaw), `"all_stopped":true`) {
			t.Fatalf("POST room-stop expected 200 all_stopped=true, got %d: %s", status, string(stopRoomRaw))
		}

		// 7. Health & Conformance: /healthz & /readyz remain 200 OK after all multi-brick operations, and clean shutdown exits 0.
		hz, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/healthz", "", nil)
		rz, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/readyz", "", nil)
		if hz != http.StatusOK || rz != http.StatusOK {
			t.Fatalf("host unhealthy after full-stack L3 lifecycle: healthz=%d readyz=%d", hz, rz)
		}
		h.shutdownAndAssertClean(t)
	})
}
