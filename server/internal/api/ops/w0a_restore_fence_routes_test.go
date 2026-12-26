package ops

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
)

func TestOpsRoutes_RestoreFenceStatusAndResume(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	mgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:   dataDir,
		PgDumpBin: "/nonexistent/pg_dump",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	if err := coreops.SetRestoreOutboundFence(ctx, nil, dataDir, true, "bkp_20261226", "owner-1"); err != nil {
		t.Fatalf("SetRestoreOutboundFence: %v", err)
	}

	h := &Handler{
		DataDir: dataDir,
		Backups: mgr,
	}
	ownerP := auth.Principal{
		Org:        auth.Organization{ID: "org-1"},
		User:       auth.User{ID: "owner-1", Role: auth.RoleOwner, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	}
	ownerRouter := mountOpsWithPrincipal(h, &ownerP)

	// GET /api/v1/ops/restore-fence returns active fence.
	rec := httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/restore-fence", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /restore-fence expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var st coreops.RestoreOutboundFenceState
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode restore-fence status: %v", err)
	}
	if !st.OutboundPaused || st.BackupID != "bkp_20261226" {
		t.Fatalf("expected active fence for bkp_20261226, got %+v", st)
	}

	// POST /api/v1/ops/restore-fence/resume clears the fence.
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/restore-fence/resume", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /restore-fence/resume expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var resumed coreops.RestoreOutboundFenceState
	if err := json.Unmarshal(rec.Body.Bytes(), &resumed); err != nil {
		t.Fatalf("decode resume response: %v", err)
	}
	if resumed.OutboundPaused {
		t.Fatalf("expected outbound_paused=false after resume, got %+v", resumed)
	}

	// Subsequent GET confirms cleared state.
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/restore-fence", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"outbound_paused":false`) {
		t.Fatalf("GET /restore-fence after resume expected outbound_paused=false, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestOpsRoutes_RestoreBackup_RestoreDataDirStatePointerBool(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	logoPath := filepath.Join(dataDir, "brand", "logo.svg")
	if err := os.MkdirAll(filepath.Dir(logoPath), 0o700); err != nil {
		t.Fatalf("mkdir brand: %v", err)
	}
	if err := os.WriteFile(logoPath, []byte("<svg>v1</svg>"), 0o600); err != nil {
		t.Fatalf("write logo: %v", err)
	}

	mgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:   dataDir,
		PgDumpBin: "/nonexistent/pg_dump",
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}
	bkp, err := mgr.CreateBackup(ctx, coreops.BackupOptions{Label: "ptr-bool-test"})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}

	// Remove brand/logo.svg so we can observe whether RestoreBackup extracts datadir artifacts.
	if err := os.Remove(logoPath); err != nil {
		t.Fatalf("remove logo: %v", err)
	}

	h := &Handler{
		DataDir: dataDir,
		Backups: mgr,
	}
	ownerP := auth.Principal{
		Org:        auth.Organization{ID: "org-1"},
		User:       auth.User{ID: "owner-1", Role: auth.RoleOwner, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	}
	ownerRouter := mountOpsWithPrincipal(h, &ownerP)

	// 1. Explicit restore_datadir_state: false MUST NOT restore brand/logo.svg.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+bkp.ID+"/restore", strings.NewReader(`{"restore_datadir_state":false}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for logical snapshot restore, got %d body=%s", rec.Code, rec.Body.String())
	}
	if _, statErr := os.Stat(logoPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected brand/logo.svg NOT to be restored when restore_datadir_state=false, statErr=%v", statErr)
	}

	// 2. Omitted restore_datadir_state MUST default to true and extract brand/logo.svg.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+bkp.ID+"/restore", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for logical snapshot restore (omitted flag), got %d body=%s", rec.Code, rec.Body.String())
	}
	got, readErr := os.ReadFile(logoPath)
	if readErr != nil || string(got) != "<svg>v1</svg>" {
		t.Fatalf("expected brand/logo.svg to be restored when restore_datadir_state is omitted, got %q err=%v", string(got), readErr)
	}
}

func TestOpsRoutes_DrillBackup_MasterKeyMismatchReturns422(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	mgrCreate, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:    dataDir,
		PgDumpBin:  "/nonexistent/pg_dump",
		VaultKeyID: "k1_orig",
	})
	if err != nil {
		t.Fatalf("NewBackupManager create: %v", err)
	}
	bkp, err := mgrCreate.CreateBackup(ctx, coreops.BackupOptions{Label: "drill-422"})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}

	mgrMismatch, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:    dataDir,
		PgDumpBin:  "/nonexistent/pg_dump",
		VaultKeyID: "k1_other",
	})
	if err != nil {
		t.Fatalf("NewBackupManager mismatch: %v", err)
	}

	h := &Handler{DataDir: dataDir, Backups: mgrMismatch}
	ownerP := auth.Principal{
		Org:        auth.Organization{ID: "org-1"},
		User:       auth.User{ID: "owner-1", Role: auth.RoleOwner, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	}
	ownerRouter := mountOpsWithPrincipal(h, &ownerP)

	rec := httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/ops/backups/"+bkp.ID+"/drill", nil))
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on drill master_key_kid mismatch, got %d body=%s", rec.Code, rec.Body.String())
	}
}
