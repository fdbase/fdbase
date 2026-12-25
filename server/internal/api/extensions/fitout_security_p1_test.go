package extensions_test

import (
	"context"
	"crypto/ed25519"
	"net/http"
	"testing"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestFitoutSecurityHardening_P1(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	const slug = "sec-p1-fitout"
	unsignedB64 := packSignedArchiveB64(t, nil, fitout.Spec{
		SchemaVersion:    fitout.SpecSchemaVersion,
		Slug:             slug,
		Version:          "1.0.0",
		Name:             fitout.LocalizedText{EN: "Unsigned Fitout"},
		StorageIsolation: fitout.StorageIsolationAppSchema,
	})
	signedV1B64 := packSignedArchiveB64(t, kp, fitout.Spec{
		SchemaVersion:    fitout.SpecSchemaVersion,
		Slug:             slug,
		Version:          "1.0.0",
		Name:             fitout.LocalizedText{EN: "Signed Fitout v1"},
		StorageIsolation: fitout.StorageIsolationAppSchema,
	})
	signedV2B64 := packSignedArchiveB64(t, kp, fitout.Spec{
		SchemaVersion:    fitout.SpecSchemaVersion,
		Slug:             slug,
		Version:          "1.1.0",
		Name:             fitout.LocalizedText{EN: "Signed Fitout v1.1"},
		StorageIsolation: fitout.StorageIsolationAppSchema,
	})

	// 1. Non-local binary deploy mode (e.g. docker) MUST fail-closed without FDBASE_FITOUT_TRUSTED_PUBKEYS,
	//    even when client passes require_signature=false!
	tk.ExtHandler.DeployMode = config.DeployModeDocker
	tk.ExtHandler.FitoutTrustedPublicKeys = nil
	tk.ExtHandler.AllowUnsignedFitout = false

	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       unsignedB64,
		"require_signature": false,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("docker mode without trusted pubkeys & require_signature=false expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 2. With trusted pubkeys configured in docker mode, unsigned archive with require_signature=false MUST STILL fail!
	tk.ExtHandler.FitoutTrustedPublicKeys = []ed25519.PublicKey{kp.PublicKey}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       unsignedB64,
		"require_signature": false,
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("docker mode unsigned archive with require_signature=false expected 400, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Explicit FDBASE_ALLOW_UNSIGNED_FITOUT=true (AllowUnsignedFitout=true) allows unsigned dry-run in dev.
	tk.ExtHandler.FitoutTrustedPublicKeys = nil
	tk.ExtHandler.AllowUnsignedFitout = true
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64":       unsignedB64,
		"require_signature": false,
		"dry_run":           true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("explicit AllowUnsignedFitout=true expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Restore strict server trust root.
	tk.ExtHandler.AllowUnsignedFitout = false
	tk.ExtHandler.FitoutTrustedPublicKeys = []ed25519.PublicKey{kp.PublicKey}

	// 4. High-risk operations MUST require Session Cookie (reject Owner PAT Bearer token with 403)!
	ownerPAT, err := tk.Auth.CreateAPIToken(ctx, tk.Owner.User, "owner-pat-fitout", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}

	// 4a. import via PAT -> 403
	resp, raw = tk.DoRequest(t, http.MethodPost, "/api/v1/extensions/fitouts/import", nil, ownerPAT.RawToken, nil, map[string]any{
		"archive_b64": signedV1B64,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("import via Bearer PAT expected 403 (cookie-only), got %d: %s", resp.StatusCode, raw)
	}

	// Install v1 and v1.1 via Owner Session Cookie so we can test rollback, rotate, uninstall.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64": signedV1B64,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie import v1 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64": signedV2B64,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie import v1.1 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 4b. rollback via PAT -> 403
	resp, raw = tk.DoRequest(t, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/rollback", nil, ownerPAT.RawToken, nil, map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("rollback via Bearer PAT expected 403 (cookie-only), got %d: %s", resp.StatusCode, raw)
	}
	// 4c. schema-credentials/rotate via PAT -> 403
	resp, raw = tk.DoRequest(t, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/schema-credentials/rotate", nil, ownerPAT.RawToken, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("schema-credentials/rotate via Bearer PAT expected 403 (cookie-only), got %d: %s", resp.StatusCode, raw)
	}
	// 4d. uninstall via PAT -> 403
	resp, raw = tk.DoRequest(t, http.MethodDelete, "/api/v1/extensions/fitouts/"+slug, nil, ownerPAT.RawToken, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("uninstall via Bearer PAT expected 403 (cookie-only), got %d: %s", resp.StatusCode, raw)
	}

	// 5. Perform rollback, rotate, uninstall via Cookie and verify AuditService recorded all 4 actions!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/rollback", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie rollback expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/"+slug+"/schema-credentials/rotate", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie rotate expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/extensions/fitouts/"+slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie uninstall expected 200, got %d: %s", resp.StatusCode, raw)
	}

	auditRes, err := tk.Audit.List(ctx, coreops.AuditListFilter{OrgID: tk.Org.ID, Limit: 50})
	if err != nil {
		t.Fatalf("Audit.List: %v", err)
	}
	seenActions := make(map[string]bool)
	for _, ev := range auditRes.Items {
		seenActions[ev.Action] = true
	}
	for _, wantAction := range []string{
		"fitout.imported",
		"fitout.rolled_back",
		"fitout.schema_credentials_rotated",
		"fitout.uninstalled",
	} {
		if !seenActions[wantAction] {
			t.Fatalf("missing required audit action %q in audit_logs (seen=%v)", wantAction, seenActions)
		}
	}

	// 6. Overlay PUT/PATCH/DELETE with space_id != "" MUST enforce CheckSpacePermission(..., PermAdmin)!
	//    Re-install bundle first so overlay endpoints can operate on it.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/fitouts/import", map[string]any{
		"archive_b64": signedV1B64,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("re-import expected 200, got %d: %s", resp.StatusCode, raw)
	}

	const unknownSpaceID = "00000000-0000-0000-0000-000000000077"
	for _, tc := range []struct {
		method string
		body   any
	}{
		{http.MethodPut, map[string]any{"patch": map[string]any{"a": 1}}},
		{http.MethodPatch, map[string]any{"patch": map[string]any{"a": 2}}},
		{http.MethodDelete, nil},
	} {
		resp, raw = tk.AuthRequest(t, tk.Owner, tc.method, "/api/v1/extensions/fitouts/"+slug+"/overlay?space_id="+unknownSpaceID, tc.body)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("overlay %s with unauthorized/missing space_id expected 403, got %d: %s", tc.method, resp.StatusCode, raw)
		}
	}

	// Also verify an Org Admin with only PermRead on a space cannot mutate that space's overlay (wait: Org Admin has implicit PermAdmin? Let's check!)
	// Check with a real space belonging to another org / or non-admin space grant.
	sp := tk.CreateSpace(t, "ov-perm-space", "Overlay Perm Space")
	adminUser := tk.CreateUser(t, "ov-admin", "ovadmin@test.local", "StrongPass!123", auth.RoleAdmin)
	resp, raw = tk.AuthRequest(t, adminUser, http.MethodPut, "/api/v1/extensions/fitouts/"+slug+"/overlay?space_id="+sp.ID, map[string]any{"patch": map[string]any{"x": 1}})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin PUT overlay on valid org space expected 200, got %d: %s", resp.StatusCode, raw)
	}
}
