package ops

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func openIsolatedOpsTestPG(t *testing.T) (*pgxpool.Pool, func()) {
	t.Helper()
	candidates := []string{}
	for _, k := range []string{"FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			candidates = append(candidates, v)
		}
	}
	candidates = append(candidates,
		"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
		"postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable",
	)

	var baseDSN string
	var adminPool *pgxpool.Pool
	for _, dsn := range candidates {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		p, err := pgxpool.New(ctx, dsn)
		if err == nil {
			if pingErr := p.Ping(ctx); pingErr == nil {
				baseDSN = dsn
				adminPool = p
				cancel()
				break
			}
			p.Close()
		}
		cancel()
	}
	if adminPool == nil {
		t.Skip("no reachable local PostgreSQL 17 instance; skipping PG17 ops adopt route test")
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_opsadopt_" + hex.EncodeToString(rnd[:])

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}

	u, err := url.Parse(baseDSN)
	if err != nil {
		adminPool.Close()
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName

	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		_, _ = adminPool.Exec(context.Background(), "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
		adminPool.Close()
		t.Fatalf("connect isolated test db %s: %v", dbName, err)
	}
	return pool, func() {
		pool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf("DROP DATABASE IF EXISTS %s WITH (FORCE)", pgx.Identifier{dbName}.Sanitize()))
		adminPool.Close()
	}
}

func TestAdoptExternalRoute_RBACAndCookieGuards(t *testing.T) {
	// Non-nil Auth service triggers real RequireSessionCookie + RequireAdminOrOwner checks.
	authSvc := auth.NewService(nil, nil)
	h := &Handler{Auth: authSvc}

	t.Run("unauthenticated request returns 401", func(t *testing.T) {
		router := mountOpsWithPrincipal(h, nil)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/migrations/adopt-external", strings.NewReader(`{"plugin_slug":"workspace-calendar","dry_run":true}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("bearer token (non-cookie) admin returns 403", func(t *testing.T) {
		router := mountOpsWithPrincipal(h, &auth.Principal{
			Org:        auth.Organization{ID: "org-1"},
			User:       auth.User{ID: "u-owner", OrgID: "org-1", Role: auth.RoleOwner, Status: auth.StatusActive},
			AuthMethod: auth.AuthMethodBearer,
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/migrations/adopt-external", strings.NewReader(`{"plugin_slug":"workspace-calendar","dry_run":true}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for non-cookie auth, got %d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("member with session cookie returns 403", func(t *testing.T) {
		router := mountOpsWithPrincipal(h, &auth.Principal{
			Org:        auth.Organization{ID: "org-1"},
			User:       auth.User{ID: "u-member", OrgID: "org-1", Role: auth.RoleMember, Status: auth.StatusActive},
			AuthMethod: auth.AuthMethodCookie,
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/migrations/adopt-external", strings.NewReader(`{"plugin_slug":"workspace-calendar","dry_run":true}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for member role, got %d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("owner with cookie and missing plugin_slug returns 400", func(t *testing.T) {
		router := mountOpsWithPrincipal(h, &auth.Principal{
			Org:        auth.Organization{ID: "org-1"},
			User:       auth.User{ID: "u-owner", OrgID: "org-1", Role: auth.RoleOwner, Status: auth.StatusActive},
			AuthMethod: auth.AuthMethodCookie,
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/migrations/adopt-external", strings.NewReader(`{"plugin_slug":""}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for empty plugin_slug, got %d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("owner with cookie and nil DB services returns 503", func(t *testing.T) {
		router := mountOpsWithPrincipal(h, &auth.Principal{
			Org:        auth.Organization{ID: "org-1"},
			User:       auth.User{ID: "u-owner", OrgID: "org-1", Role: auth.RoleOwner, Status: auth.StatusActive},
			AuthMethod: auth.AuthMethodCookie,
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/migrations/adopt-external", strings.NewReader(`{"plugin_slug":"workspace-calendar","dry_run":true}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 when DB services nil, got %d body=%s", rec.Code, rec.Body.String())
		}
	})
}

func TestAdoptExternalRoute_PG17_AuditLogAndRoundTrip(t *testing.T) {
	pool, cleanup := openIsolatedOpsTestPG(t)
	defer cleanup()

	ctx := context.Background()
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}

	var orgID, spaceID, userID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM public.organizations LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM public.spaces LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup space: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM public.users LIMIT 1`).Scan(&userID); err != nil {
		t.Fatalf("lookup user: %v", err)
	}

	// Seed a legacy workspace-meetings table with FK to public.organizations & public.spaces.
	if _, err := pool.Exec(ctx, `
		CREATE TABLE public.meetings (
			id UUID PRIMARY KEY,
			org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
			space_id UUID NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
			title TEXT NOT NULL
		)
	`); err != nil {
		t.Fatalf("create meetings: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.meetings (id, org_id, space_id, title)
		VALUES ('77777777-7777-4777-8777-777777777777', $1, $2, 'Weekly Sync')
	`, orgID, spaceID); err != nil {
		t.Fatalf("seed meeting row: %v", err)
	}

	auditSvc := coreops.NewAuditService(pool)
	authSvc := auth.NewService(pool, nil)
	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir: t.TempDir(),
		Pool:    pool,
	})
	if err != nil {
		t.Fatalf("NewBackupManager: %v", err)
	}

	h := &Handler{
		Auth:    authSvc,
		Audit:   auditSvc,
		Backups: backupMgr,
	}
	router := mountOpsWithPrincipal(h, &auth.Principal{
		Org:        auth.Organization{ID: orgID},
		User:       auth.User{ID: userID, OrgID: orgID, Role: auth.RoleAdmin, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	})

	call := func(payload map[string]any) (int, []byte) {
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ops/migrations/adopt-external", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Code, rec.Body.Bytes()
	}

	// 1. Unknown plugin slug -> 400.
	if code, body := call(map[string]any{"plugin_slug": "users", "dry_run": true}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown plugin_slug, got %d body=%s", code, string(body))
	}

	// 2. DryRun -> 200.
	code, body := call(map[string]any{"plugin_slug": "workspace-meetings", "dry_run": true})
	if code != http.StatusOK {
		t.Fatalf("dry-run expected 200, got %d body=%s", code, string(body))
	}
	var dryRes overlay.AdoptExternalResult
	if err := json.Unmarshal(body, &dryRes); err != nil {
		t.Fatalf("unmarshal dry-run response: %v", err)
	}
	if !dryRes.DryRun || dryRes.Applied || dryRes.TargetSchema != "app_workspace_meetings" {
		t.Fatalf("unexpected dry-run result: %+v", dryRes)
	}

	// 3. Live Adopt -> 200.
	code, body = call(map[string]any{"plugin_slug": "workspace-meetings"})
	if code != http.StatusOK {
		t.Fatalf("live adopt expected 200, got %d body=%s", code, string(body))
	}
	var adoptRes overlay.AdoptExternalResult
	if err := json.Unmarshal(body, &adoptRes); err != nil {
		t.Fatalf("unmarshal adopt response: %v", err)
	}
	if !adoptRes.Applied || !adoptRes.ExternalOwnedMarked {
		t.Fatalf("unexpected live adopt result: %+v", adoptRes)
	}

	// 4. Live Rollback -> 200.
	code, body = call(map[string]any{"plugin_slug": "workspace-meetings", "rollback": true})
	if code != http.StatusOK {
		t.Fatalf("live rollback expected 200, got %d body=%s", code, string(body))
	}

	// 5. Verify immutable audit_logs captured dry-run, adopt, and rollback actions!
	listed, err := auditSvc.List(ctx, coreops.AuditListFilter{OrgID: orgID, Limit: 20})
	if err != nil {
		t.Fatalf("auditSvc.List: %v", err)
	}
	seenActions := map[string]bool{}
	for _, it := range listed.Items {
		seenActions[it.Action] = true
	}
	for _, want := range []string{
		"ops.migrations.adopt_external_dry_run",
		"ops.migrations.adopt_external",
		"ops.migrations.rollback_external",
	} {
		if !seenActions[want] {
			t.Fatalf("expected audit_logs to record %q, got actions=%v", want, seenActions)
		}
	}
}
