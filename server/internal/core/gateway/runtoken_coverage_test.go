package gateway

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRunTokenManager_EdgeCasesAndFiles(t *testing.T) {
	if _, err := NewRunTokenManager(nil, 0); err == nil {
		t.Fatalf("nil vault should fail")
	}
	vault := newTestVault(t)
	mgr, err := NewRunTokenManager(vault, 0) // defaults to DefaultRunTokenTTL
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	// Nil/empty safe no-ops
	var nilMgr *RunTokenManager
	if err := nilMgr.AttachPool(context.Background(), nil); err != nil {
		t.Fatalf("nil AttachPool = %v", err)
	}
	nilMgr.SetControlBus(nil)
	mgr.SetControlBus(nil)
	mgr.SetClock(nil)
	mgr.RevokeRunLocal("")
	mgr.RevokeRun("")
	mgr.RevokeUser("")

	// Issue validation errors & TTL clamping
	if _, err := mgr.Issue(RunTokenClaims{OrgID: "o1"}, time.Minute); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("missing run_id should fail: %v", err)
	}
	if _, err := mgr.Issue(RunTokenClaims{RunID: "r1"}, time.Minute); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("missing org_id should fail: %v", err)
	}
	if _, err := mgr.Issue(RunTokenClaims{RunID: "r1", OrgID: "o1", ModelPolicy: "bogus"}, time.Minute); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("bad model_policy should fail: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	mgr.SetClock(func() time.Time { return now })
	tok, err := mgr.Issue(RunTokenClaims{
		RunID:     "run-clamp",
		OrgID:     "org-1",
		UserID:    "user-1",
		ExpiresAt: now.Add(999 * time.Hour).Unix(),
	}, 999*time.Hour)
	if err != nil {
		t.Fatalf("Issue clamp: %v", err)
	}
	claims, err := mgr.Verify(tok)
	if err != nil {
		t.Fatalf("Verify clamped: %v", err)
	}
	if claims.ExpiresAt > now.Add(MaxRunTokenTTL).Unix() {
		t.Fatalf("ExpiresAt was not clamped: %d", claims.ExpiresAt)
	}

	// IsRunRevoked before and after RevokeRun
	if mgr.IsRunRevoked("run-clamp") {
		t.Fatalf("expected run not revoked yet")
	}
	mgr.RevokeRun("run-clamp")
	if !mgr.IsRunRevoked("run-clamp") {
		t.Fatalf("expected run revoked")
	}
	if _, err := mgr.Verify(tok); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected ErrRunTokenRevoked, got %v", err)
	}

	// Verify malformed tokens
	for _, bad := range []string{"bad", "fdrt_v1.a.b.c", "wrong.a.b", "fdrt_v1.a.!!!badb64!!!"} {
		if _, err := mgr.Verify(bad); !errors.Is(err, ErrRunTokenInvalid) {
			t.Fatalf("Verify(%q) = %v, want ErrRunTokenInvalid", bad, err)
		}
	}
	// Valid HMAC over invalid JSON / missing run_id
	badPayload := base64.RawURLEncoding.EncodeToString([]byte(`{bad`))
	sig, _ := vault.HMACSign("run_token", []byte("fdrt_v1."+badPayload))
	if _, err := mgr.Verify("fdrt_v1." + badPayload + "." + base64.RawURLEncoding.EncodeToString(sig)); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("bad json payload should return ErrRunTokenInvalid, got %v", err)
	}

	// Token file helpers
	if err := WriteTokenFile("", "tok"); err == nil {
		t.Fatalf("empty token file path should fail")
	}
	tmpDir := t.TempDir()
	tokPath := filepath.Join(tmpDir, "sub", "agent.tok")
	if err := WriteTokenFileForAgent(tokPath, "secret-token", os.Getgid()); err != nil {
		t.Fatalf("WriteTokenFileForAgent: %v", err)
	}
	raw, err := os.ReadFile(tokPath)
	if err != nil || string(raw) != "secret-token" {
		t.Fatalf("read token file = %q, %v", string(raw), err)
	}
	if err := ClearTokenFileForAgent(tokPath, -1); err != nil {
		t.Fatalf("ClearTokenFileForAgent: %v", err)
	}
	raw2, _ := os.ReadFile(tokPath)
	if len(raw2) != 0 {
		t.Fatalf("expected cleared token file, got %q", string(raw2))
	}
}
