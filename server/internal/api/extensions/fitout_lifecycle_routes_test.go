package extensions_test

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func packSignedArchiveB64(t *testing.T, kp *fitout.KeyPair, spec fitout.Spec) string {
	t.Helper()
	dir := t.TempDir()
	rawSpec, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		t.Fatalf("marshal spec: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, fitout.SpecFileName), rawSpec, 0o644); err != nil {
		t.Fatalf("write fitout.json: %v", err)
	}
	var buf bytes.Buffer
	opts := fitout.PackOptions{}
	if kp != nil {
		opts.PrivateKey = kp.PrivateKey
	}
	if _, err := fitout.PackDir(dir, &buf, opts); err != nil {
		t.Fatalf("PackDir: %v", err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestFitoutLifecycleHTTPAPI_FullLifecycleAndRBAC(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	member := tk.CreateUser(t, "l4member", "l4member@testkernel.local", "MemberPass!2026", "member")

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	untrustedKP, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair untrusted: %v", err)
	}

	const slug = "acme-http-fitout"
	v1ArchiveB64 := packSignedArchiveB64(t, kp, fitout.Spec{
		SchemaVersion:    fitout.SpecSchemaVersion,
		Slug:             slug,
		Version:          "1.0.0",
		Name:             fitout.LocalizedText{EN: "Acme HTTP Fit-Out"},
		StorageIsolation: fitout.StorageIsolationAppSchema,
		Defaults: map[string]any{
			"prompt": "v1.0.0 prompt",
			"theme":  map[string]any{"accent": "#003399"},
		},
		Assets: fitout.FitoutAssets{Spaces: []string{"ops-hq"}, Workflows: []string{"intake"}},
	})
	v11ArchiveB64 := packSignedArchiveB64(t, kp, fitout.Spec{
		SchemaVersion:    fitout.SpecSchemaVersion,
		Slug:             slug,
		Version:          "1.1.0",
		Name:             fitout.LocalizedText{EN: "Acme HTTP Fit-Out v1.1"},
		StorageIsolation: fitout.StorageIsolationAppSchema,
		Defaults: map[string]any{
			"prompt":  "v1.0.0 prompt",
			"theme":   map[string]any{"accent": "#0077cc"},
			"new_v11": true,
		},
		Assets: fitout.FitoutAssets{Spaces: []string{"ops-hq"}, Workflows: []string{"intake", "escalate"}},
	})

	// 1. Non-admin member gets 403 on list, import, plan, releases, rollback, delete.
	resp, _ := tk.AuthRequest(t, member, http.MethodGet, "/api/v1/extensions/fitouts", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member list fitouts expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/extensions/fitouts/"+slug+"/releases", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member list releases expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64": v1ArchiveB64,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member import expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/plan", map[string]any{
		"version": "1.0.0",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member plan expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/rollback", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member rollback expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, member, http.MethodDelete, "/api/v1/extensions/fitouts/"+slug, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member delete expected 403, got %d", resp.StatusCode)
	}

	// 2. Fail-closed when require_signature=true and server trust root is unconfigured!
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       v1ArchiveB64,
		"pubkey_b64":        kp.PublicKeyB64,
		"require_signature": true,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("require_signature=true without server trust root expected 403, got %d", resp.StatusCode)
	}

	// Configure server-side trusted Fit-Out public key (strict trust root).
	tk.ExtHandler.FitoutTrustedPublicKeys = []ed25519.PublicKey{kp.PublicKey}

	// Invalid .fdbpkg archive -> 400; attacker self-signed archive (even passing attacker pubkey_b64) -> 400; rollback on missing release -> 404.
	untrustedArchiveB64 := packSignedArchiveB64(t, untrustedKP, fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Attacker Self-Signed"},
	})
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64": base64.StdEncoding.EncodeToString([]byte("not-a-gzip-archive")),
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid archive expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       untrustedArchiveB64,
		"pubkey_b64":        untrustedKP.PublicKeyB64,
		"require_signature": true,
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("attacker self-signed archive with server trust root expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/missing-slug/rollback", map[string]any{})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("rollback missing release expected 404, got %d", resp.StatusCode)
	}

	// Space ACL enforcement: non-existent / cross-org space_id -> 403 on import, plan, rollback.
	const badSpaceID = "00000000-0000-0000-0000-000000000099"
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64": v1ArchiveB64,
		"dry_run":     true,
		"space_id":    badSpaceID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("import with unauthorized space_id expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/plan?space_id="+badSpaceID, map[string]any{
		"version": "1.0.0",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("plan with unauthorized space_id expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/rollback?space_id="+badSpaceID, map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("rollback with unauthorized space_id expected 403, got %d", resp.StatusCode)
	}

	// 3. Dry-Run import v1.0.0 with signature verification (zero DB mutation).
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       v1ArchiveB64,
		"pubkey_b64":        kp.PublicKeyB64,
		"require_signature": true,
		"dry_run":           true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("dry-run import expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var dryOut struct {
		DryRun            bool                  `json:"dry_run"`
		SignatureVerified bool                  `json:"signature_verified"`
		Plan              fitout.TransitionPlan `json:"plan"`
		Release           *fitout.Release       `json:"release"`
	}
	if err := json.Unmarshal(raw, &dryOut); err != nil {
		t.Fatalf("decode dry-run output: %v", err)
	}
	if !dryOut.DryRun || !dryOut.SignatureVerified || dryOut.Plan.Action != fitout.ActionInstall || dryOut.Release != nil {
		t.Fatalf("unexpected dry-run output: %+v", dryOut)
	}

	// 4. Real signed import v1.0.0.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       v1ArchiveB64,
		"pubkey_b64":        kp.PublicKeyB64,
		"require_signature": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("import v1.0.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Apply Layer 5 Tenant Overlay.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/extensions/fitouts/"+slug+"/overlay", map[string]any{
		"patch": map[string]any{
			"prompt": "Org Custom Prompt",
			"theme":  map[string]any{"accent": "#ff4400"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH overlay expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 6. Plan v1.1.0 via POST /{slug}/plan -> detects preserved & conflicting tenant override!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/plan", map[string]any{
		"version": "1.1.0",
		"defaults": map[string]any{
			"prompt":  "v1.0.0 prompt",
			"theme":   map[string]any{"accent": "#0077cc"},
			"new_v11": true,
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST plan expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var planOut fitout.TransitionPlan
	if err := json.Unmarshal(raw, &planOut); err != nil {
		t.Fatalf("decode plan output: %v", err)
	}
	if planOut.Action != fitout.ActionUpgrade || len(planOut.ConflictingTenantOverrides) != 1 || planOut.ConflictingTenantOverrides[0] != "theme.accent" {
		t.Fatalf("unexpected plan output: %+v", planOut)
	}

	// 7. Upgrade to v1.1.0 via signed import.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       v11ArchiveB64,
		"pubkey_b64":        kp.PublicKeyB64,
		"require_signature": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("import v1.1.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 8. Non-admin member blocked (403) from reading release history; owner reads rev 2, rev 1.
	resp, _ = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/extensions/fitouts/"+slug+"/releases", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member GET releases expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/fitouts/"+slug+"/releases", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner GET releases expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var relsOut struct {
		Items []fitout.Release `json:"items"`
	}
	if err := json.Unmarshal(raw, &relsOut); err != nil {
		t.Fatalf("decode releases: %v", err)
	}
	if len(relsOut.Items) != 2 || relsOut.Items[0].Revision != 2 || !relsOut.Items[0].SignatureVerified {
		t.Fatalf("unexpected releases list: %+v", relsOut.Items)
	}

	// 9. 1-click auto-rollback -> restores v1.0.0 AND keeps Layer 5 Tenant Overlay intact!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/rollback", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST rollback expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var rbOut fitout.RollbackResult
	if err := json.Unmarshal(raw, &rbOut); err != nil {
		t.Fatalf("decode rollback: %v", err)
	}
	if rbOut.TargetRevision != 1 || rbOut.Bundle.Version != "1.0.0" || rbOut.Release.Revision != 3 {
		t.Fatalf("unexpected rollback output: %+v", rbOut)
	}

	resp, raw = tk.AuthRequest(t, member, http.MethodGet, "/api/v1/extensions/fitouts/"+slug+"/effective", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET effective after rollback expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var eff overlay.EffectiveConfig
	if err := json.Unmarshal(raw, &eff); err != nil {
		t.Fatalf("decode effective: %v", err)
	}
	if eff.Version != "1.0.0" || !eff.OverlayActive || eff.Effective["prompt"] != "Org Custom Prompt" {
		t.Fatalf("tenant overlay not preserved after HTTP rollback: %+v", eff)
	}

	// 10. Clean uninstall with ?purge_overlays=true.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/extensions/fitouts/"+slug+"?purge_overlays=true", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE fitout expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var uninstOut fitout.UninstallResult
	if err := json.Unmarshal(raw, &uninstOut); err != nil {
		t.Fatalf("decode uninstall: %v", err)
	}
	if !uninstOut.Removed || uninstOut.OverlaysPurged != 1 {
		t.Fatalf("unexpected uninstall output: %+v", uninstOut)
	}

	// 11. Compatibility pre-check fail-closed (422 FITOUT_INCOMPATIBLE) on both /plan and /import.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/plan", map[string]any{
		"version":               "1.0.0",
		"requires_core_version": ">=99.0.0",
	})
	if resp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "FITOUT_INCOMPATIBLE") {
		t.Fatalf("incompatible plan expected 422 FITOUT_INCOMPATIBLE, got %d: %s", resp.StatusCode, raw)
	}
	incompatArchiveB64 := packSignedArchiveB64(t, kp, fitout.Spec{
		SchemaVersion:        fitout.SpecSchemaVersion,
		Slug:                 "incompat-fitout",
		Version:              "1.0.0",
		Name:                 fitout.LocalizedText{EN: "Incompatible Fit-Out"},
		RequiresCoreVersion:  ">=99.0.0",
		RequiredCapabilities: []string{"ext-missing-cap"},
	})
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       incompatArchiveB64,
		"require_signature": true,
		"dry_run":           true,
	})
	if resp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "FITOUT_INCOMPATIBLE") {
		t.Fatalf("incompatible dry-run import expected 422 FITOUT_INCOMPATIBLE, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       incompatArchiveB64,
		"require_signature": true,
	})
	if resp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "FITOUT_INCOMPATIBLE") {
		t.Fatalf("incompatible install expected 422 FITOUT_INCOMPATIBLE, got %d: %s", resp.StatusCode, raw)
	}
}

func TestRotateFitoutSchemaCredentialsHTTPAPI(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	member := tk.CreateUser(t, "credmember", "credmember@testkernel.local", "MemberPass!2026", "member")

	const isolatedSlug = "acme-cred-fitout"
	const plainSlug = "acme-plain-fitout"

	// Install one bundle with provision_schema=true and one without.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/extensions/fitouts/"+isolatedSlug, map[string]any{
		"version":          "1.0.0",
		"display_name":     "Acme Isolated Fit-Out",
		"provision_schema": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("install isolated bundle expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/extensions/fitouts/"+plainSlug, map[string]any{
		"version":          "1.0.0",
		"display_name":     "Acme Plain Fit-Out",
		"provision_schema": false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("install plain bundle expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 1. Non-admin member rejected (403).
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/extensions/fitouts/"+isolatedSlug+"/schema-credentials/rotate", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member rotate expected 403, got %d", resp.StatusCode)
	}

	// 2. Missing bundle rejected (404).
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/missing-fitout/schema-credentials/rotate", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing bundle rotate expected 404, got %d", resp.StatusCode)
	}

	// 3. Bundle without schema_name rejected (400).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+plainSlug+"/schema-credentials/rotate", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bundle without schema_name rotate expected 400, got %d: %s", resp.StatusCode, raw)
	}

	// 4. Empty DatabaseURL rejected (503 DATABASE_URL_UNAVAILABLE).
	origDSN := tk.ExtHandler.DatabaseURL
	tk.ExtHandler.DatabaseURL = ""
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+isolatedSlug+"/schema-credentials/rotate", nil)
	tk.ExtHandler.DatabaseURL = origDSN
	if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(raw), "DATABASE_URL_UNAVAILABLE") {
		t.Fatalf("empty DatabaseURL expected 503 DATABASE_URL_UNAVAILABLE, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Admin on bundle with provision_schema=true succeeds (200) and returns least-privilege scoped DSN.
	type rotateResp struct {
		Slug              string    `json:"slug"`
		SchemaName        string    `json:"schema_name"`
		RoleName          string    `json:"role_name"`
		SearchPath        string    `json:"search_path"`
		ScopedDatabaseURL string    `json:"scoped_database_url"`
		ConnectionLimit   int       `json:"connection_limit"`
		RotatedAt         time.Time `json:"rotated_at"`
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+isolatedSlug+"/schema-credentials/rotate", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin rotate expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var first rotateResp
	if err := json.Unmarshal(raw, &first); err != nil {
		t.Fatalf("decode rotate response: %v", err)
	}
	if first.Slug != isolatedSlug || first.SchemaName != "app_acme_cred_fitout" || first.RoleName != "role_app_acme_cred_fitout" || first.SearchPath != "app_acme_cred_fitout" {
		t.Fatalf("unexpected rotate metadata: %+v", first)
	}
	if first.ConnectionLimit != overlay.DefaultAppSchemaConnectionLimit || first.RotatedAt.IsZero() {
		t.Fatalf("unexpected connection_limit or rotated_at: %+v", first)
	}
	if first.ScopedDatabaseURL == "" || first.ScopedDatabaseURL == tk.DSN {
		t.Fatalf("expected distinct non-empty scoped_database_url")
	}

	parsedBase, err := url.Parse(tk.DSN)
	if err != nil {
		t.Fatalf("parse tk.DSN: %v", err)
	}
	parsedScoped, err := url.Parse(first.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("parse scoped_database_url: %v", err)
	}
	if parsedScoped.User == nil || parsedScoped.User.Username() != "role_app_acme_cred_fitout" {
		t.Fatalf("expected scoped DSN user role_app_acme_cred_fitout, got %v", parsedScoped.User)
	}
	pass, hasPass := parsedScoped.User.Password()
	if !hasPass || len(pass) != 64 {
		t.Fatalf("expected 64-char hex password in scoped_database_url, got len=%d", len(pass))
	}
	if parsedBase.User != nil {
		if ownerPass, ok := parsedBase.User.Password(); ok && ownerPass != "" {
			if strings.Contains(first.ScopedDatabaseURL, ownerPass) {
				t.Fatalf("SECURITY VIOLATION: scoped_database_url leaked owner password")
			}
		}
	}

	// 6. Second rotation issues a fresh credential.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+isolatedSlug+"/schema-credentials/rotate", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("second admin rotate expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var second rotateResp
	if err := json.Unmarshal(raw, &second); err != nil {
		t.Fatalf("decode second rotate response: %v", err)
	}
	if second.ScopedDatabaseURL == first.ScopedDatabaseURL {
		t.Fatalf("expected second rotation to issue a new password")
	}
}

func TestFitoutLifecycleHTTPAPI_StreamingMultipartUploadAndBlobStoreRollback(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	tk.ExtHandler.BlobDataDir = filepath.Join(t.TempDir(), "fitout-cas")

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	tk.ExtHandler.FitoutTrustedPublicKeys = []ed25519.PublicKey{kp.PublicKey}

	const slug = "multipart-day2-fitout"
	packRaw := func(ver, prompt string) []byte {
		b64 := packSignedArchiveB64(t, kp, fitout.Spec{
			SchemaVersion: fitout.SpecSchemaVersion,
			Slug:          slug,
			Version:       ver,
			Name:          fitout.LocalizedText{EN: "Multipart Fit-Out " + ver},
			Defaults:      map[string]any{"prompt": prompt},
		})
		raw, decErr := base64.StdEncoding.DecodeString(b64)
		if decErr != nil {
			t.Fatalf("decode b64: %v", decErr)
		}
		return raw
	}

	sendMultipart := func(user testkernel.TestActor, archive []byte, fields map[string]string) (*http.Response, []byte) {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		fw, cErr := mw.CreateFormFile("archive", slug+".fdbpkg")
		if cErr != nil {
			t.Fatalf("CreateFormFile: %v", cErr)
		}
		if _, wErr := fw.Write(archive); wErr != nil {
			t.Fatalf("write archive part: %v", wErr)
		}
		for k, v := range fields {
			if fErr := mw.WriteField(k, v); fErr != nil {
				t.Fatalf("WriteField %s: %v", k, fErr)
			}
		}
		if err := mw.Close(); err != nil {
			t.Fatalf("close multipart: %v", err)
		}

		req, err := http.NewRequest(http.MethodPost, tk.Server.URL+"/api/v1/extensions/fitouts/upload", &body)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.Header.Set("Origin", tk.Server.URL)
		if user.Cookie != nil {
			req.AddCookie(user.Cookie)
		}
		resp, err := tk.Server.Client().Do(req)
		if err != nil {
			t.Fatalf("Do multipart upload: %v", err)
		}
		defer resp.Body.Close()
		respBytes, _ := io.ReadAll(resp.Body)
		return resp, respBytes
	}

	v1Raw := packRaw("1.0.0", "Prompt v1")
	v11Raw := packRaw("1.1.0", "Prompt v1.1")

	// 1. Non-admin member rejected (403) on multipart upload.
	member := tk.CreateUser(t, "mp_member", "mpmember@testkernel.local", "MemberPass!2026", "member")
	resp, _ := sendMultipart(member, v1Raw, map[string]string{"require_signature": "true"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member multipart upload expected 403, got %d", resp.StatusCode)
	}

	// 2. Dry-run multipart upload succeeds with zero DB mutation.
	resp, raw := sendMultipart(tk.Owner, v1Raw, map[string]string{
		"require_signature": "true",
		"dry_run":           "true",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("dry-run multipart upload expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Real install v1.0.0 via streaming multipart upload -> persists BlobKey in fitout_releases!
	resp, raw = sendMultipart(tk.Owner, v1Raw, map[string]string{
		"require_signature": "true",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("install v1.0.0 multipart upload expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var instOut struct {
		SignatureVerified bool            `json:"signature_verified"`
		Release           *fitout.Release `json:"release"`
	}
	if err := json.Unmarshal(raw, &instOut); err != nil {
		t.Fatalf("decode install output: %v", err)
	}
	if !instOut.SignatureVerified || instOut.Release == nil || instOut.Release.BlobKey == "" {
		t.Fatalf("expected verified install with non-empty BlobKey, got %+v", instOut)
	}

	// 4. Upgrade v1.1.0 with force_overwrite_drift=true via streaming multipart upload, then 1-click rollback!
	resp, raw = sendMultipart(tk.Owner, v11Raw, map[string]string{
		"require_signature":     "true",
		"force_overwrite_drift": "true",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("upgrade v1.1.0 multipart upload expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/rollback", map[string]any{
		"target_revision": 1,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rollback after multipart upload expected 200, got %d: %s", resp.StatusCode, raw)
	}
}
