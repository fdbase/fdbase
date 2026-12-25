//go:build e2e

package e2e_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

type layer4DaemonHarness struct {
	baseURL     string
	tempDSN     string
	ownerPAT    string
	ownerCookie *http.Cookie
	httpClient  *http.Client
	proc        *exec.Cmd
	stdout      *lockedBuffer
	stderr      *lockedBuffer
	stopped     bool
}

func (h *layer4DaemonHarness) shutdownAndAssertClean(t *testing.T) {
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

func bootLayer4DaemonWithTrustRoot(
	t *testing.T,
	ctx context.Context,
	fdbasedBin string,
	trustedPubKeyB64 string,
) *layer4DaemonHarness {
	t.Helper()
	tempDSN := createIsolatedPG17DB(t, "fdbase_l4e2e")
	port := reserveFreeTCPPort(t)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	dataDir := t.TempDir()
	webDistDir := t.TempDir()

	stubHTML := `<!doctype html><html><head><!--FDBASE_BRAND--><title>FDBase L4 E2E</title></head><body><div id="root"></div></body></html>`
	if err := os.WriteFile(filepath.Join(webDistDir, "index.html"), []byte(stubHTML), 0o644); err != nil {
		t.Fatalf("write stub index.html: %v", err)
	}

	env := append(os.Environ(),
		fmt.Sprintf("FDBASE_PORT=%d", port),
		fmt.Sprintf("PORT=%d", port),
		"FDBASE_PROFILE=enterprise",
		"FDBASE_DATABASE_URL="+tempDSN,
		"FDBASE_DATABASE_DIRECT_URL="+tempDSN,
		"DATABASE_URL="+tempDSN,
		"FDBASE_DATA_DIR="+dataDir,
		"FDBASE_WEB_DIST_DIR="+webDistDir,
		"FDBASE_PUBLIC_URL="+baseURL,
		"FDBASE_OFFLINE_MODE=true",
		"FDBASE_UPDATE_CHECK_ENABLED=false",
		"FDBASE_FITOUT_TRUSTED_PUBKEYS="+trustedPubKeyB64,
	)

	stdoutBuf := &lockedBuffer{}
	stderrBuf := &lockedBuffer{}
	proc := exec.CommandContext(ctx, fdbasedBin)
	proc.Env = env
	proc.Stdout = stdoutBuf
	proc.Stderr = stderrBuf

	if err := proc.Start(); err != nil {
		t.Fatalf("start compiled fdbased: %v", err)
	}

	h := &layer4DaemonHarness{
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
		hzResp, hzErr := h.httpClient.Get(baseURL + "/api/v1/healthz")
		hzOK := false
		if hzErr == nil {
			_, _ = io.Copy(io.Discard, hzResp.Body)
			_ = hzResp.Body.Close()
			hzOK = hzResp.StatusCode == http.StatusOK
		}
		rzResp, rzErr := h.httpClient.Get(baseURL + "/api/v1/readyz")
		rzOK := false
		if rzErr == nil {
			_, _ = io.Copy(io.Discard, rzResp.Body)
			_ = rzResp.Body.Close()
			rzOK = rzResp.StatusCode == http.StatusOK
		}
		if hzOK && rzOK {
			ready = true
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("compiled fdbased did not become healthy/ready.\nSTDOUT:\n%s\nSTDERR:\n%s",
			stdoutBuf.String(), stderrBuf.String())
	}

	// Bootstrap owner account over real HTTP.
	bootBody := `{"org_name":"L4 Fitout E2E Org","mode":"enterprise","base_currency":"USD","default_locale":"en","default_timezone":"UTC","username":"l4owner","email":"l4owner@test.local","display_name":"L4 Owner","password":"L4FitoutE2EPass#2026!"}`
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

	var ownerCookie *http.Cookie
	for _, c := range bootCookies {
		if c.Name == "fdbase_session" {
			ownerCookie = c
			break
		}
	}
	if ownerCookie == nil {
		t.Fatalf("bootstrap did not set fdbase_session cookie")
	}

	// Mint full-scope owner PAT for CLI and Bearer API calls.
	tokReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/auth/tokens",
		strings.NewReader(`{"name":"l4-e2e-owner-pat","scopes":["*"],"expires_in_days":1}`))
	if err != nil {
		t.Fatalf("new token req: %v", err)
	}
	tokReq.Header.Set("Content-Type", "application/json")
	tokReq.Header.Set("Origin", baseURL)
	tokReq.AddCookie(ownerCookie)
	tokResp, err := h.httpClient.Do(tokReq)
	if err != nil {
		t.Fatalf("mint owner PAT: %v", err)
	}
	tokRaw, _ := io.ReadAll(tokResp.Body)
	_ = tokResp.Body.Close()
	if tokResp.StatusCode != http.StatusOK && tokResp.StatusCode != http.StatusCreated {
		t.Fatalf("mint owner PAT status=%d body=%s", tokResp.StatusCode, string(tokRaw))
	}
	var tokOut struct {
		RawToken string `json:"raw_token"`
	}
	if err := json.Unmarshal(tokRaw, &tokOut); err != nil || tokOut.RawToken == "" {
		t.Fatalf("decode owner PAT: %v (%s)", err, string(tokRaw))
	}
	h.ownerPAT = tokOut.RawToken
	h.ownerCookie = ownerCookie

	return h
}

func updateJSONFileVersion(t *testing.T, path, newVersion string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	doc["version"] = newVersion
	updated, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatalf("marshal %s: %v", path, err)
	}
	updated = append(updated, '\n')
	if err := os.WriteFile(path, updated, 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func decodeJSONOrFatal(t *testing.T, label string, raw string, dst any) {
	t.Helper()
	if err := json.Unmarshal([]byte(raw), dst); err != nil {
		t.Fatalf("decode %s JSON: %v\nRAW:\n%s", label, err, raw)
	}
}

// TestLayer4_FitoutLifecycle_RealBinary_E2E exercises the full Layer 4 Turnkey Fit-Out
// authoring, Ed25519 signing, Gold conformance, dry-run planning, installation, Layer 5
// Tenant Overlay preservation across upgrade & 1-click rollback, and safe uninstall
// using real compiled binaries (`fdbased`, `fdbase`, `fdbase-conformance`) against PG17.
func TestLayer4_FitoutLifecycle_RealBinary_E2E(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()

	// 1. Build all three real binaries into an isolated temporary directory.
	repoRoot := resolveRepoRoot(t)
	serverDir := filepath.Join(repoRoot, "server")
	binDir := t.TempDir()

	fdbasedBin := filepath.Join(binDir, "fdbased")
	fdbaseBin := filepath.Join(binDir, "fdbase")
	conformanceBin := filepath.Join(binDir, "fdbase-conformance")

	buildGoBinary(t, ctx, serverDir, "./cmd/fdbased", fdbasedBin, true)
	buildGoBinary(t, ctx, serverDir, "./cmd/fdbase", fdbaseBin, true)
	buildGoBinary(t, ctx, serverDir, "./cmd/fdbase-conformance", conformanceBin, true)

	// Shared types for JSON assertions.
	type conformanceReport struct {
		Passed        bool   `json:"passed"`
		Certification string `json:"certification"`
	}
	type planPayload struct {
		Slug                       string   `json:"slug"`
		Action                     string   `json:"action"`
		FromVersion                string   `json:"from_version"`
		ToVersion                  string   `json:"to_version"`
		AddedKeys                  []string `json:"added_keys"`
		UpdatedKeys                []string `json:"updated_keys"`
		RemovedKeys                []string `json:"removed_keys"`
		PreservedTenantOverrides   []string `json:"preserved_tenant_overrides"`
		ConflictingTenantOverrides []string `json:"conflicting_tenant_overrides"`
	}
	type bundlePayload struct {
		Slug        string `json:"slug"`
		Version     string `json:"version"`
		DisplayName string `json:"display_name"`
		SchemaName  string `json:"schema_name"`
	}
	type releasePayload struct {
		Revision          int    `json:"revision"`
		Version           string `json:"version"`
		Action            string `json:"action"`
		SignatureVerified bool   `json:"signature_verified"`
		SignatureKeyID    string `json:"signature_key_id"`
		SchemaName        string `json:"schema_name"`
	}
	type materializedSummary struct {
		Created int      `json:"created"`
		Updated int      `json:"updated"`
		Reused  int      `json:"reused"`
		IDs     []string `json:"ids"`
	}
	type materializeReport struct {
		Spaces     materializedSummary `json:"spaces"`
		Tables     materializedSummary `json:"tables"`
		Workflows  materializedSummary `json:"workflows"`
		Skills     materializedSummary `json:"skills"`
		ToneBlocks materializedSummary `json:"tone_blocks"`
	}
	type importResponse struct {
		DryRun            bool               `json:"dry_run"`
		SHA256            string             `json:"sha256"`
		SignatureVerified bool               `json:"signature_verified"`
		SignatureKeyID    string             `json:"signature_key_id"`
		Plan              planPayload        `json:"plan"`
		Bundle            *bundlePayload     `json:"bundle"`
		Release           *releasePayload    `json:"release"`
		Materialized      *materializeReport `json:"materialized"`
	}
	type effectiveResponse struct {
		Version       string         `json:"version"`
		SchemaName    string         `json:"schema_name"`
		OverlayActive bool           `json:"overlay_active"`
		Effective     map[string]any `json:"effective"`
	}

	// 2. Offline Authoring, Signing & Gold Conformance.
	workDir := t.TempDir()
	keysDir := filepath.Join(workDir, "keys")
	distDir := filepath.Join(workDir, "dist")
	slug := "turnkey-demo"
	snakeSlug := strings.ReplaceAll(slug, "-", "_")
	expectedSchema := "app_" + snakeSlug
	bundleDir := filepath.Join(workDir, "bundles", slug)

	privKeyPath := filepath.Join(keysDir, "fitout.key")
	pubKeyPath := filepath.Join(keysDir, "fitout.pub")
	v1PkgPath := filepath.Join(distDir, slug+"-0.1.0.fdbpkg")
	unsignedPkgPath := filepath.Join(distDir, slug+"-0.1.0-unsigned.fdbpkg")
	v2PkgPath := filepath.Join(distDir, slug+"-0.2.0.fdbpkg")

	offlineEnv := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + t.TempDir(),
		"TMPDIR=" + t.TempDir(),
		"FDBASE_DISABLE_KEYCHAIN=1",
	}

	// 2a. Generate Ed25519 key pair outside bundle directory.
	code, stdout, stderr, err := runBinary(ctx, fdbaseBin, []string{
		"fitout", "keygen",
		"--out-priv", privKeyPath,
		"--out-pub", pubKeyPath,
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout keygen failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var keygenOut struct {
		KeyID          string `json:"key_id"`
		PublicKeyB64   string `json:"public_key_b64"`
		PrivateKeyPath string `json:"private_key_path"`
		PublicKeyPath  string `json:"public_key_path"`
	}
	decodeJSONOrFatal(t, "keygen", stdout, &keygenOut)
	if keygenOut.KeyID == "" || keygenOut.PublicKeyB64 == "" {
		t.Fatalf("keygen must return non-empty key_id and public_key_b64, got %+v", keygenOut)
	}
	if runtime.GOOS != "windows" {
		info, sErr := os.Stat(privKeyPath)
		if sErr != nil {
			t.Fatalf("stat private key %s: %v", privKeyPath, sErr)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected private key mode 0600, got %04o", info.Mode().Perm())
		}
	}

	// 2b. Scaffold Gold-ready Fit-Out bundle.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "init", slug,
		"--dir", bundleDir,
		"--display-name", "Turnkey Demo",
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout init failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var initOut struct {
		Slug        string `json:"slug"`
		DisplayName string `json:"display_name"`
		SchemaName  string `json:"schema_name"`
	}
	decodeJSONOrFatal(t, "init", stdout, &initOut)
	if initOut.Slug != slug || initOut.DisplayName != "Turnkey Demo" || initOut.SchemaName != expectedSchema {
		t.Fatalf("unexpected init output: %+v", initOut)
	}

	// Enrich scaffolded bundle with real declarative assets/tables/*.json (with formula field),
	// assets/workflows/*.json (with HITL approval_gate), root SKILL.md, and tone-blocks.json,
	// targeting >=0.3.0 core with real capabilities.
	for _, relDir := range []string{"assets/tables", "assets/workflows"} {
		if err := os.MkdirAll(filepath.Join(bundleDir, filepath.FromSlash(relDir)), 0o750); err != nil {
			t.Fatalf("mkdir %s: %v", relDir, err)
		}
	}
	e2eTableJSON := `{
  "slug": "turnkey_orders",
  "name": "Turnkey Demo Orders",
  "description": "Real materialized PG17 orders table with immutable fld_* keys and formula net margin.",
  "fields": [
    { "field_key": "fld_order_code", "name": "Order Code", "type": "text" },
    { "field_key": "fld_customer_name", "name": "Customer Name", "type": "text" },
    { "field_key": "fld_cost_usd", "name": "Cost (USD)", "type": "currency", "sensitive": true },
    { "field_key": "fld_total_usd", "name": "Total (USD)", "type": "currency" },
    { "field_key": "fld_margin_pct", "name": "Margin (%)", "type": "formula", "options": { "expression": "IF(fld_total_usd > 0, ROUND((fld_total_usd - fld_cost_usd) / fld_total_usd * 100, 2), 0)", "format": "percent" } }
  ]
}
`
	e2eWorkflowJSON := `{
  "slug": "order-discount-approval",
  "name": "Turnkey Order Discount HITL Approval",
  "description": "Routes low-margin orders to a manager HITL approval gate.",
  "trigger_type": "event",
  "trigger_config": { "event_type": "base.record.upserted", "match": { "table_slug": "turnkey_orders" } },
  "enabled": true,
  "steps": [
    { "id": "step_check", "name": "Verify Order Code", "type": "condition", "config": { "field": "{{trigger.fields.fld_order_code}}", "operator": "not_empty", "on_false": "stop" } },
    { "id": "step_hitl", "name": "Manager Discount Gate", "type": "approval_gate", "config": { "approval_kind": "turnkey-demo.order.approve", "risk_level": "L2", "title": "Approve Turnkey Order Discount" } }
  ]
}
`
	e2eSkillMD := `---
name: turnkey-demo-assistant
version: 0.1.0
description: Safe assistant skill materialized by turnkey-demo Fit-Out.
scopes:
  - space:read
  - table:read
---

# Turnkey Demo Assistant

## Purpose
Assist workspace members with order inspection and margin compliance checks.

## Operating Rules
1. Always route low-margin orders through human approval (` + "`turnkey-demo.order.approve`" + `).
2. Operate only on authorized space tables via declared tools.
`
	e2eToneIRJSON := `{
  "schema_version": "tone.blocks/v1",
  "id": "turnkey-orders-board",
  "title": "Turnkey Orders Board",
  "root": {
    "id": "td-page",
    "type": "AppPage",
    "children": [
      {
        "id": "td-grid",
        "type": "DataGridBlock",
        "binding": {
          "table_id": "tbl_turnkey_orders",
          "columns": [
            { "field_key": "fld_order_code" },
            { "field_key": "fld_customer_name" },
            { "field_key": "fld_total_usd" },
            { "field_key": "fld_margin_pct" }
          ]
        }
      },
      {
        "id": "td-hitl",
        "type": "ApprovalActionCard",
        "action": {
          "approval_kind": "turnkey-demo.order.approve",
          "context_fields": ["fld_order_code", "fld_total_usd", "fld_margin_pct"]
        }
      }
    ]
  }
}
`
	if err := os.WriteFile(filepath.Join(bundleDir, "assets", "tables", "orders.json"), []byte(e2eTableJSON), 0o644); err != nil {
		t.Fatalf("write orders.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "assets", "workflows", "approval.json"), []byte(e2eWorkflowJSON), 0o644); err != nil {
		t.Fatalf("write approval.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "SKILL.md"), []byte(e2eSkillMD), 0o644); err != nil {
		t.Fatalf("write SKILL.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "tone-blocks.json"), []byte(e2eToneIRJSON), 0o644); err != nil {
		t.Fatalf("write tone-blocks.json: %v", err)
	}

	// Update fitout.json to reference real assets and core >=0.3.0 capabilities.
	fitoutSpecRaw, err := os.ReadFile(filepath.Join(bundleDir, "fitout.json"))
	if err != nil {
		t.Fatalf("read fitout.json: %v", err)
	}
	var fitoutSpecDoc map[string]any
	decodeJSONOrFatal(t, "fitout.json", string(fitoutSpecRaw), &fitoutSpecDoc)
	fitoutSpecDoc["requires_core_version"] = ">=0.3.0"
	fitoutSpecDoc["required_capabilities"] = []string{"ext-tables", "ext-workflows", "ext-devstudio"}
	fitoutSpecDoc["assets"] = map[string]any{
		"tables":      []string{"assets/tables/orders.json"},
		"workflows":   []string{"assets/workflows/approval.json"},
		"skills":      []string{"SKILL.md"},
		"tone_blocks": []string{"tone-blocks.json"},
	}
	updatedSpecRaw, _ := json.MarshalIndent(fitoutSpecDoc, "", "  ")
	if err := os.WriteFile(filepath.Join(bundleDir, "fitout.json"), append(updatedSpecRaw, '\n'), 0o644); err != nil {
		t.Fatalf("update fitout.json: %v", err)
	}

	// 2c. Certify scaffolded directory as Gold.
	code, stdout, stderr, err = runBinary(ctx, conformanceBin, []string{
		"fitout", bundleDir, "--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase-conformance fitout dir failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var dirRep conformanceReport
	decodeJSONOrFatal(t, "conformance dir", stdout, &dirRep)
	if !dirRep.Passed || dirRep.Certification != "Gold" {
		t.Fatalf("expected Gold conformance for scaffolded dir, got %+v", dirRep)
	}

	// 2d. Pack signed v0.1.0 .fdbpkg AND unsigned .fdbpkg.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "pack", bundleDir,
		"--out", v1PkgPath,
		"--sign-key", privKeyPath,
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout pack signed v1 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var packV1Out struct {
		Slug    string `json:"slug"`
		Version string `json:"version"`
		Signed  bool   `json:"signed"`
		KeyID   string `json:"key_id"`
	}
	decodeJSONOrFatal(t, "pack v1", stdout, &packV1Out)
	if packV1Out.Slug != slug || packV1Out.Version != "0.1.0" || !packV1Out.Signed || packV1Out.KeyID != keygenOut.KeyID {
		t.Fatalf("unexpected signed pack v1 output: %+v", packV1Out)
	}

	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "pack", bundleDir,
		"--out", unsignedPkgPath,
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout pack unsigned failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var packUnsignedOut struct {
		Signed bool `json:"signed"`
	}
	decodeJSONOrFatal(t, "pack unsigned", stdout, &packUnsignedOut)
	if packUnsignedOut.Signed {
		t.Fatalf("expected unsigned archive to have signed=false")
	}

	// 2e. Offline verify signed v0.1.0 .fdbpkg.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "verify", v1PkgPath,
		"--pubkey", pubKeyPath,
		"--require-signature",
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout verify v1 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var verifyOut struct {
		Valid             bool   `json:"valid"`
		SignatureVerified bool   `json:"signature_verified"`
		SignatureKeyID    string `json:"signature_key_id"`
	}
	decodeJSONOrFatal(t, "verify v1", stdout, &verifyOut)
	if !verifyOut.Valid || !verifyOut.SignatureVerified || verifyOut.SignatureKeyID != keygenOut.KeyID {
		t.Fatalf("unexpected verify v1 output: %+v", verifyOut)
	}

	// 2f. Certify signed v0.1.0 .fdbpkg as Gold.
	code, stdout, stderr, err = runBinary(ctx, conformanceBin, []string{
		"fitout", v1PkgPath,
		"--pubkey", pubKeyPath,
		"--require-signature",
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase-conformance fitout signed v1 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var v1Rep conformanceReport
	decodeJSONOrFatal(t, "conformance signed v1", stdout, &v1Rep)
	if !v1Rep.Passed || v1Rep.Certification != "Gold" {
		t.Fatalf("expected Gold conformance for signed v1 archive, got %+v", v1Rep)
	}

	// 2g. Negative conformance check: unsigned archive with --pubkey MUST fail closed.
	code, stdout, stderr, err = runBinary(ctx, conformanceBin, []string{
		"fitout", unsignedPkgPath,
		"--pubkey", pubKeyPath,
		"--json",
	}, offlineEnv, nil)
	if err != nil || code == 0 {
		t.Fatalf("expected unsigned archive conformance with --pubkey to fail closed, got code=%d err=%v stdout=%s stderr=%s",
			code, err, stdout, stderr)
	}
	var unsignedRep conformanceReport
	decodeJSONOrFatal(t, "conformance unsigned", stdout, &unsignedRep)
	if unsignedRep.Passed {
		t.Fatalf("expected passed=false for unsigned archive with --pubkey, got %+v", unsignedRep)
	}

	// 3. Boot Real Compiled fdbased Server with Trust Root.
	h := bootLayer4DaemonWithTrustRoot(t, ctx, fdbasedBin, keygenOut.PublicKeyB64)

	cliEnv := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + t.TempDir(),
		"TMPDIR=" + t.TempDir(),
		"FDBASE_DISABLE_KEYCHAIN=1",
		"FDBASE_GATEWAY_URL=" + h.baseURL,
		"FDBASE_URL=" + h.baseURL,
		"FDBASE_API_TOKEN=" + h.ownerPAT,
		"FDBASE_SESSION_COOKIE=" + h.ownerCookie.Value,
	}

	getEffective := func(t *testing.T) effectiveResponse {
		t.Helper()
		status, body := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/extensions/fitouts/"+slug+"/effective", h.ownerPAT, nil)
		if status != http.StatusOK {
			t.Fatalf("GET /effective expected 200, got %d: %s", status, string(body))
		}
		var eff effectiveResponse
		decodeJSONOrFatal(t, "GET /effective", string(body), &eff)
		return eff
	}

	// 4a-live. Verify fdbase-conformance --live-verify for BOTH host and fitout against running fdbased!
	code, stdout, stderr, err = runBinary(ctx, conformanceBin, []string{
		"host", "--url", h.baseURL, "--token", h.ownerPAT, "--live-verify", "--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase-conformance host --live-verify failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	code, stdout, stderr, err = runBinary(ctx, conformanceBin, []string{
		"fitout", v1PkgPath, "--pubkey", pubKeyPath, "--require-signature",
		"--live-verify", "--url", h.baseURL, "--token", h.ownerPAT, "--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase-conformance fitout --live-verify failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}

	// 4a. Fail-closed signature check on server install.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "install", unsignedPkgPath,
		"--require-signature",
		"--json",
	}, cliEnv, nil)
	if err != nil || code == 0 {
		t.Fatalf("expected unsigned install with --require-signature to fail closed, got code=%d err=%v stdout=%s stderr=%s",
			code, err, stdout, stderr)
	}

	// 4b. Dry-run Plan + Install v0.1.0 + List.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "plan", v1PkgPath,
		"--require-signature",
		"--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout plan v1 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var planV1 importResponse
	decodeJSONOrFatal(t, "plan v1", stdout, &planV1)
	if !planV1.DryRun || !planV1.SignatureVerified || planV1.Plan.Action != "install" {
		t.Fatalf("unexpected plan v1 response: %+v", planV1)
	}

	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "install", v1PkgPath,
		"--require-signature",
		"--provision-schema",
		"--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout install v1 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var installV1 importResponse
	decodeJSONOrFatal(t, "install v1", stdout, &installV1)
	if installV1.DryRun || !installV1.SignatureVerified ||
		installV1.Release == nil || installV1.Release.Revision != 1 ||
		installV1.Bundle == nil || installV1.Bundle.Version != "0.1.0" ||
		installV1.Bundle.SchemaName != expectedSchema ||
		installV1.Materialized == nil ||
		installV1.Materialized.Tables.Created != 1 ||
		installV1.Materialized.Workflows.Created != 1 ||
		installV1.Materialized.Skills.Created != 1 ||
		installV1.Materialized.ToneBlocks.Created != 1 {
		t.Fatalf("unexpected install v1 response: %+v (bundle=%+v release=%+v mat=%+v)",
			installV1, installV1.Bundle, installV1.Release, installV1.Materialized)
	}

	// 4b-materialize. Verify via real HTTP APIs that Table (with exact fld_* keys), Workflow,
	// Skill, and Tone IR UI Manifest slot were ACTUALLY materialized in PG17 / runtime!
	status, tablesBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/tables", h.ownerPAT, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /api/v1/tables expected 200, got %d: %s", status, string(tablesBody))
	}
	var tablesList struct {
		Items []struct {
			ID   string `json:"id"`
			Slug string `json:"slug"`
			Name string `json:"name"`
		} `json:"items"`
	}
	decodeJSONOrFatal(t, "GET /api/v1/tables", string(tablesBody), &tablesList)
	var materializedTableID string
	for _, tbl := range tablesList.Items {
		if tbl.Slug == "turnkey_orders" {
			materializedTableID = tbl.ID
			break
		}
	}
	if materializedTableID == "" {
		t.Fatalf("expected materialized table turnkey_orders in GET /api/v1/tables, got %+v", tablesList.Items)
	}
	status, tableSchemaBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/tables/"+materializedTableID, h.ownerPAT, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /api/v1/tables/%s expected 200, got %d: %s", materializedTableID, status, string(tableSchemaBody))
	}
	var tableSchemaResp struct {
		Fields []struct {
			FieldKey string `json:"field_key"`
			Type     string `json:"type"`
		} `json:"fields"`
	}
	decodeJSONOrFatal(t, "GET /api/v1/tables/{id}", string(tableSchemaBody), &tableSchemaResp)
	foundFields := map[string]string{}
	for _, f := range tableSchemaResp.Fields {
		foundFields[f.FieldKey] = f.Type
	}
	if foundFields["fld_order_code"] != "text" || foundFields["fld_margin_pct"] != "formula" {
		t.Fatalf("expected exact fld_* keys with formula fld_margin_pct on materialized table, got %+v", foundFields)
	}

	// Verify materialized workflow via GET /api/v1/spaces/org-all/workflows.
	status, wfBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/spaces/org-all/workflows", h.ownerPAT, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /api/v1/spaces/org-all/workflows expected 200, got %d: %s", status, string(wfBody))
	}
	var wfList struct {
		Items []struct {
			ID    string `json:"id"`
			Name  string `json:"name"`
			Steps []struct {
				Type string `json:"type"`
			} `json:"steps"`
		} `json:"items"`
	}
	decodeJSONOrFatal(t, "GET /api/v1/spaces/org-all/workflows", string(wfBody), &wfList)
	foundMaterializedWF := false
	for _, wf := range wfList.Items {
		if wf.Name == "Turnkey Order Discount HITL Approval" {
			for _, st := range wf.Steps {
				if st.Type == "approval_gate" {
					foundMaterializedWF = true
				}
			}
		}
	}
	if !foundMaterializedWF {
		t.Fatalf("expected materialized HITL workflow in GET /api/v1/spaces/org-all/workflows, got %+v", wfList.Items)
	}

	// Verify materialized skill via GET /api/v1/skills.
	status, skillsBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/skills", h.ownerPAT, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /api/v1/skills expected 200, got %d: %s", status, string(skillsBody))
	}
	var skillsList struct {
		Items []struct {
			Slug    string `json:"slug"`
			Version string `json:"version"`
		} `json:"items"`
	}
	decodeJSONOrFatal(t, "GET /api/v1/skills", string(skillsBody), &skillsList)
	foundMaterializedSkill := false
	for _, sk := range skillsList.Items {
		if sk.Slug == "turnkey-demo-assistant" {
			foundMaterializedSkill = true
			break
		}
	}
	if !foundMaterializedSkill {
		t.Fatalf("expected materialized skill turnkey-demo-assistant in GET /api/v1/skills, got %+v", skillsList.Items)
	}

	// Verify Fit-Out Tone IR view is immediately served on GET /api/v1/extensions/ui-manifest.
	status, uiBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/extensions/ui-manifest", h.ownerPAT, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/ui-manifest expected 200, got %d: %s", status, string(uiBody))
	}
	var uiMan struct {
		Slots []struct {
			ID        string         `json:"id"`
			Slot      string         `json:"slot"`
			Extension string         `json:"extension"`
			Meta      map[string]any `json:"meta"`
		} `json:"slots"`
	}
	decodeJSONOrFatal(t, "GET /api/v1/extensions/ui-manifest", string(uiBody), &uiMan)
	foundToneSlot := false
	for _, sl := range uiMan.Slots {
		if sl.Extension == slug && sl.Slot == "view.route" && sl.Meta["tone_ir"] != nil {
			foundToneSlot = true
			break
		}
	}
	if !foundToneSlot {
		t.Fatalf("expected materialized Tone IR view slot on /api/v1/extensions/ui-manifest, got %+v", uiMan.Slots)
	}

	// Write a REAL business record into the materialized PG17 table (must survive upgrade & rollback with zero DROP TABLE!).
	status, recBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
		h.baseURL+"/api/v1/tables/"+materializedTableID+"/records", h.ownerPAT,
		map[string]any{
			"data": map[string]any{
				"fld_order_code":    "ORD-E2E-2026-001",
				"fld_customer_name": "Acme Export GmbH",
				"fld_cost_usd":      750.0,
				"fld_total_usd":     1000.0,
			},
		},
	)
	if status != http.StatusCreated && status != http.StatusOK {
		t.Fatalf("POST /api/v1/tables/%s/records expected 201, got %d: %s", materializedTableID, status, string(recBody))
	}
	var createdRec struct {
		ID       string         `json:"id"`
		Computed map[string]any `json:"computed"`
	}
	decodeJSONOrFatal(t, "POST record", string(recBody), &createdRec)
	if margin, ok := createdRec.Computed["fld_margin_pct"].(float64); !ok || margin != 25.0 {
		t.Fatalf("expected live formula fld_margin_pct=25.0 on materialized table record, got %+v", createdRec.Computed)
	}

	assertBusinessRecordIntact := func(t *testing.T, phase string) {
		t.Helper()
		st, body := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/tables/"+materializedTableID+"/records", h.ownerPAT, nil)
		if st != http.StatusOK {
			t.Fatalf("%s: GET records expected 200, got %d: %s", phase, st, string(body))
		}
		var recsOut struct {
			Total int64 `json:"total"`
			Items []struct {
				ID       string         `json:"id"`
				Data     map[string]any `json:"data"`
				Computed map[string]any `json:"computed"`
			} `json:"items"`
		}
		decodeJSONOrFatal(t, phase+" GET records", string(body), &recsOut)
		if recsOut.Total != 1 || len(recsOut.Items) != 1 ||
			recsOut.Items[0].ID != createdRec.ID ||
			recsOut.Items[0].Data["fld_order_code"] != "ORD-E2E-2026-001" {
			t.Fatalf("%s: business record was lost or corrupted: %+v", phase, recsOut)
		}
	}

	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "list", "--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout list failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var listOut struct {
		Items []bundlePayload `json:"items"`
	}
	decodeJSONOrFatal(t, "fitout list", stdout, &listOut)
	foundV1 := false
	for _, b := range listOut.Items {
		if b.Slug == slug && b.Version == "0.1.0" && b.SchemaName == expectedSchema {
			foundV1 = true
			break
		}
	}
	if !foundV1 {
		t.Fatalf("expected %s@0.1.0 in fitout list, got %+v", slug, listOut.Items)
	}

	// 4c. Layer 5 Tenant Overlay Patch.
	status, patchBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodPatch,
		h.baseURL+"/api/v1/extensions/fitouts/"+slug+"/overlay", h.ownerPAT,
		map[string]any{
			"patch": map[string]any{
				"currency":      "EUR",
				"brand_tagline": "Tenant Custom",
			},
		},
	)
	if status != http.StatusOK {
		t.Fatalf("PATCH /overlay expected 200, got %d: %s", status, string(patchBody))
	}

	effV1 := getEffective(t)
	if !effV1.OverlayActive || effV1.Effective["currency"] != "EUR" ||
		effV1.Effective["brand_tagline"] != "Tenant Custom" || effV1.Effective["locale"] != "en" {
		t.Fatalf("unexpected effective config after tenant overlay patch: %+v", effV1)
	}

	// 4d. Upgrade to v0.2.0 with Dry-Run Conflict Detection.
	updateJSONFileVersion(t, filepath.Join(bundleDir, "fitout.json"), "0.2.0")
	updateJSONFileVersion(t, filepath.Join(bundleDir, "fdbase-extension.json"), "0.2.0")
	v2Defaults := map[string]any{
		"locale":   "zh-CN",
		"currency": "GBP",
		"new_flag": true,
		"features": map[string]any{
			"approval_gate": true,
		},
	}
	v2DefaultsRaw, err := json.MarshalIndent(v2Defaults, "", "  ")
	if err != nil {
		t.Fatalf("marshal v2 defaults: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "defaults.json"), append(v2DefaultsRaw, '\n'), 0o644); err != nil {
		t.Fatalf("write v2 defaults.json: %v", err)
	}

	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "pack", bundleDir,
		"--out", v2PkgPath,
		"--sign-key", privKeyPath,
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout pack v2 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}

	code, stdout, stderr, err = runBinary(ctx, conformanceBin, []string{
		"fitout", v2PkgPath,
		"--pubkey", pubKeyPath,
		"--require-signature",
		"--json",
	}, offlineEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase-conformance fitout signed v2 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var v2Rep conformanceReport
	decodeJSONOrFatal(t, "conformance signed v2", stdout, &v2Rep)
	if !v2Rep.Passed || v2Rep.Certification != "Gold" {
		t.Fatalf("expected Gold conformance for signed v2 archive, got %+v", v2Rep)
	}

	// Dry-run plan v0.2.0 and assert conflict detection.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "plan", v2PkgPath,
		"--require-signature",
		"--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout plan v2 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var planV2 importResponse
	decodeJSONOrFatal(t, "plan v2", stdout, &planV2)
	if !planV2.DryRun || !planV2.SignatureVerified || planV2.Plan.Action != "upgrade" {
		t.Fatalf("unexpected plan v2 header: %+v", planV2)
	}
	if !containsStr(planV2.Plan.AddedKeys, "new_flag") {
		t.Fatalf("expected added_keys to contain new_flag, got %v", planV2.Plan.AddedKeys)
	}
	if !containsStr(planV2.Plan.UpdatedKeys, "currency") || !containsStr(planV2.Plan.UpdatedKeys, "locale") {
		t.Fatalf("expected updated_keys to contain currency and locale, got %v", planV2.Plan.UpdatedKeys)
	}
	if !containsStr(planV2.Plan.PreservedTenantOverrides, "currency") || !containsStr(planV2.Plan.PreservedTenantOverrides, "brand_tagline") {
		t.Fatalf("expected preserved_tenant_overrides to contain currency and brand_tagline, got %v", planV2.Plan.PreservedTenantOverrides)
	}
	if !containsStr(planV2.Plan.ConflictingTenantOverrides, "currency") {
		t.Fatalf("expected conflicting_tenant_overrides to contain currency, got %v", planV2.Plan.ConflictingTenantOverrides)
	}

	// Install v0.2.0.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "install", v2PkgPath,
		"--require-signature",
		"--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout install v2 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var installV2 importResponse
	decodeJSONOrFatal(t, "install v2", stdout, &installV2)
	if installV2.DryRun || !installV2.SignatureVerified ||
		installV2.Release == nil || installV2.Release.Revision != 2 ||
		installV2.Bundle == nil || installV2.Bundle.Version != "0.2.0" {
		t.Fatalf("unexpected install v2 response: %+v (bundle=%+v release=%+v)", installV2, installV2.Bundle, installV2.Release)
	}

	effV2 := getEffective(t)
	if !effV2.OverlayActive || effV2.Version != "0.2.0" ||
		effV2.Effective["currency"] != "EUR" ||
		effV2.Effective["brand_tagline"] != "Tenant Custom" ||
		effV2.Effective["locale"] != "zh-CN" ||
		effV2.Effective["new_flag"] != true {
		t.Fatalf("unexpected effective config after v0.2.0 upgrade: %+v", effV2)
	}
	assertBusinessRecordIntact(t, "after v0.2.0 upgrade")

	// 4e. Immutable Release History & 1-Click Rollback.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "releases", slug, "--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout releases failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var releasesOut struct {
		Items []releasePayload `json:"items"`
	}
	decodeJSONOrFatal(t, "releases", stdout, &releasesOut)
	if len(releasesOut.Items) != 2 ||
		releasesOut.Items[0].Revision != 2 || releasesOut.Items[0].Version != "0.2.0" ||
		releasesOut.Items[1].Revision != 1 || releasesOut.Items[1].Version != "0.1.0" {
		t.Fatalf("unexpected release history: %+v", releasesOut.Items)
	}

	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "rollback", slug, "--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout rollback failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var rollbackOut struct {
		TargetRevision int            `json:"target_revision"`
		Bundle         bundlePayload  `json:"bundle"`
		Release        releasePayload `json:"release"`
	}
	decodeJSONOrFatal(t, "rollback", stdout, &rollbackOut)
	if rollbackOut.Release.Revision != 3 || rollbackOut.Bundle.Version != "0.1.0" {
		t.Fatalf("unexpected rollback response: %+v", rollbackOut)
	}

	effRolledBack := getEffective(t)
	if !effRolledBack.OverlayActive || effRolledBack.Version != "0.1.0" ||
		effRolledBack.Effective["currency"] != "EUR" ||
		effRolledBack.Effective["brand_tagline"] != "Tenant Custom" ||
		effRolledBack.Effective["locale"] != "en" {
		t.Fatalf("unexpected effective config after rollback: %+v", effRolledBack)
	}
	if _, stillHasNewFlag := effRolledBack.Effective["new_flag"]; stillHasNewFlag {
		t.Fatalf("expected v0.2.0 key new_flag removed after rollback to v0.1.0, got %+v", effRolledBack.Effective)
	}
	assertBusinessRecordIntact(t, "after 1-click rollback to v0.1.0")

	// 4f. Safe Uninstall (purge_overlays=false vs purge_overlays=true).
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "uninstall", slug, "--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout uninstall (preserve overlays) failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var uninstallKeep struct {
		Slug           string `json:"slug"`
		Removed        bool   `json:"removed"`
		OverlaysPurged int64  `json:"overlays_purged"`
	}
	decodeJSONOrFatal(t, "uninstall keep overlays", stdout, &uninstallKeep)
	if !uninstallKeep.Removed || uninstallKeep.OverlaysPurged != 0 {
		t.Fatalf("unexpected uninstall (keep overlays) response: %+v", uninstallKeep)
	}

	// Reinstall v0.1.0 and verify Layer 5 Tenant Overlay survived uninstall + reinstall.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "install", v1PkgPath,
		"--require-signature",
		"--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout reinstall v1 failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	effReinstalled := getEffective(t)
	if !effReinstalled.OverlayActive || effReinstalled.Effective["currency"] != "EUR" ||
		effReinstalled.Effective["brand_tagline"] != "Tenant Custom" {
		t.Fatalf("expected Layer 5 Tenant Overlay to survive uninstall + reinstall, got %+v", effReinstalled)
	}

	// Uninstall with --purge-overlays.
	code, stdout, stderr, err = runBinary(ctx, fdbaseBin, []string{
		"fitout", "uninstall", slug, "--purge-overlays", "--json",
	}, cliEnv, nil)
	if err != nil || code != 0 {
		t.Fatalf("fdbase fitout uninstall --purge-overlays failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
	}
	var uninstallPurge struct {
		Slug           string `json:"slug"`
		Removed        bool   `json:"removed"`
		OverlaysPurged int64  `json:"overlays_purged"`
	}
	decodeJSONOrFatal(t, "uninstall purge overlays", stdout, &uninstallPurge)
	if !uninstallPurge.Removed || uninstallPurge.OverlaysPurged != 1 {
		t.Fatalf("unexpected uninstall (--purge-overlays) response: %+v", uninstallPurge)
	}

	// Verify server remains healthy and shuts down cleanly on SIGTERM.
	hz, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/healthz", "", nil)
	rz, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/readyz", "", nil)
	if hz != http.StatusOK || rz != http.StatusOK {
		t.Fatalf("host unhealthy after L4 lifecycle E2E: healthz=%d readyz=%d", hz, rz)
	}
	h.shutdownAndAssertClean(t)
}
