package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/bootstrap"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func createIsolatedDaemonTestDB(t *testing.T, prefix string) (*pgxpool.Pool, string) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 minimal-boot test")
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	dbName := fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(rnd[:]))

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG: %v", err)
	}
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("CREATE DATABASE %s: %v", dbName, err)
	}
	adminPool.Close()

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanCancel()
		ap, err := pgxpool.New(cleanCtx, baseDSN)
		if err != nil {
			return
		}
		defer ap.Close()
		_, _ = ap.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName
	dsn := u.String()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect isolated PG %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return pool, dsn
}

var all18L3Tables = []string{
	"space_folders",
	"space_files",
	"space_file_versions",
	"share_links",
	"document_chunks",
	"im_channels",
	"conversations",
	"conversation_participants",
	"agent_runs",
	"conversation_messages",
	"tables",
	"table_fields",
	"table_views",
	"table_records",
	"table_record_revisions",
	"table_record_links",
	"table_sequences",
	"table_staged_batches",
}

func TestMinimalBoot_RealFdbasedBinary_ZeroL3Migrations_And_CoreOps_PG17(t *testing.T) {
	pool, dsn := createIsolatedDaemonTestDB(t, "fdbase_min_boot")
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	// 1. Build real cmd/fdbased binary into t.TempDir().
	binPath := filepath.Join(t.TempDir(), "fdbased")
	buildCmd := exec.CommandContext(ctx, "go", "build", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build cmd/fdbased failed: %v\n%s", err, string(out))
	}

	// Reserve a free local TCP port.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	dataDir := t.TempDir()
	webDistDir := t.TempDir()
	stubIndexHTML := `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <!--FDBASE_BRAND-->
    <title>FDBase</title>
    <script src="/theme-init.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>
`
	if err := os.WriteFile(filepath.Join(webDistDir, "index.html"), []byte(stubIndexHTML), 0o644); err != nil {
		t.Fatalf("write stub index.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDistDir, "theme-init.js"), []byte("window.__FDBASE_THEME_INIT__=true;\n"), 0o644); err != nil {
		t.Fatalf("write stub theme-init.js: %v", err)
	}

	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)

	var stdoutBuf, stderrBuf bytes.Buffer
	proc := exec.CommandContext(ctx, binPath)
	proc.Env = append(os.Environ(),
		fmt.Sprintf("FDBASE_PORT=%d", port),
		fmt.Sprintf("PORT=%d", port),
		"FDBASE_PROFILE=minimal",
		"DATABASE_URL="+dsn,
		"FDBASE_DATABASE_URL="+dsn,
		"DATABASE_DIRECT_URL="+dsn,
		"FDBASE_DATABASE_DIRECT_URL="+dsn,
		"FDBASE_DATA_DIR="+dataDir,
		"FDBASE_WEB_DIST_DIR="+webDistDir,
		"FDBASE_OFFLINE_MODE=true",
		"FDBASE_UPDATE_CHECK_ENABLED=false",
		"FDBASE_PUBLIC_URL="+baseURL,
	)
	proc.Stdout = &stdoutBuf
	proc.Stderr = &stderrBuf

	if err := proc.Start(); err != nil {
		t.Fatalf("start fdbased minimal process: %v", err)
	}
	t.Cleanup(func() {
		if proc.Process != nil {
			_ = proc.Process.Signal(syscall.SIGTERM)
			done := make(chan error, 1)
			go func() { done <- proc.Wait() }()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				_ = proc.Process.Kill()
				<-done
			}
		}
	})

	// Wait for /api/v1/health to return 200 OK.
	httpClient := &http.Client{Timeout: 3 * time.Second}
	ready := false
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		resp, reqErr := httpClient.Get(baseURL + "/api/v1/health")
		if reqErr == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("fdbased minimal did not become healthy in time.\nSTDOUT:\n%s\nSTDERR:\n%s", stdoutBuf.String(), stderrBuf.String())
	}

	// 2. Assert 0 L3 module migrations and 0 of the 18 L3 tables in PG17.
	var hasModTable bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.module_schema_migrations') IS NOT NULL`).Scan(&hasModTable); err != nil {
		t.Fatalf("check module_schema_migrations existence: %v", err)
	}
	if hasModTable {
		var modCount int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM module_schema_migrations`).Scan(&modCount); err != nil {
			t.Fatalf("count module_schema_migrations: %v", err)
		}
		if modCount != 0 {
			t.Fatalf("minimal boot expected 0 module_schema_migrations rows, got %d", modCount)
		}
	}

	for _, tbl := range all18L3Tables {
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1)`, tbl).Scan(&exists); err != nil {
			t.Fatalf("check table %s: %v", tbl, err)
		}
		if exists {
			t.Fatalf("minimal boot created forbidden L3 table %q", tbl)
		}
	}

	var hasVector bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector')`).Scan(&hasVector); err != nil {
		t.Fatalf("check vector extension: %v", err)
	}
	if hasVector {
		t.Fatalf("minimal boot must NOT install pgvector extension")
	}

	// 3. Bootstrap owner via real HTTP API so /api/v1/system/info and L3 404 checks run as an authenticated owner
	//    (proving L3 routes genuinely return 404 Not Found, never 401 Unauthorized).
	bootBody := `{"username":"minadmin","email":"minadmin@test.local","display_name":"Minimal Admin","password":"MinimalPass#2026!"}`
	bootReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	if err != nil {
		t.Fatalf("build bootstrap req: %v", err)
	}
	bootReq.Header.Set("Content-Type", "application/json")
	bootReq.Header.Set("Origin", baseURL)
	bootResp, err := httpClient.Do(bootReq)
	if err != nil {
		t.Fatalf("POST /api/v1/setup/bootstrap: %v", err)
	}
	bootRespBytes, _ := io.ReadAll(bootResp.Body)
	bootCookies := bootResp.Cookies()
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusCreated && bootResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/setup/bootstrap status=%d body=%s", bootResp.StatusCode, string(bootRespBytes))
	}
	var bootPayload struct {
		User struct {
			ID    string `json:"id"`
			OrgID string `json:"org_id"`
		} `json:"user"`
	}
	if err := json.Unmarshal(bootRespBytes, &bootPayload); err != nil || bootPayload.User.ID == "" {
		t.Fatalf("decode bootstrap response: %v (%s)", err, string(bootRespBytes))
	}
	var sessionCookie *http.Cookie
	for _, c := range bootCookies {
		if c.Name == auth.SessionCookieName {
			sessionCookie = c
			break
		}
	}
	if sessionCookie == nil {
		t.Fatalf("bootstrap response missing session cookie %q", auth.SessionCookieName)
	}

	authedGet := func(path string) (*http.Response, []byte) {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+path, nil)
		if rErr != nil {
			t.Fatalf("new req %s: %v", path, rErr)
		}
		req.AddCookie(sessionCookie)
		resp, dErr := httpClient.Do(req)
		if dErr != nil {
			t.Fatalf("GET %s: %v", path, dErr)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b
	}

	// Assert /api/v1/system/info lists ONLY the 6 core modules (0 L3 modules).
	infoResp, infoBytes := authedGet("/api/v1/system/info")
	if infoResp.StatusCode != http.StatusOK {
		t.Fatalf("/api/v1/system/info status=%d body=%s", infoResp.StatusCode, string(infoBytes))
	}
	var sysInfo struct {
		Modules []string `json:"modules"`
	}
	if err := json.Unmarshal(infoBytes, &sysInfo); err != nil {
		t.Fatalf("decode /api/v1/system/info: %v (%s)", err, string(infoBytes))
	}
	if len(sysInfo.Modules) != 6 {
		t.Fatalf("minimal boot /api/v1/system/info expected 6 core modules, got %v", sysInfo.Modules)
	}

	// 4. Assert L3 routes genuinely return 404 on the running minimal daemon even for an authenticated owner.
	for _, p := range []string{
		"/api/v1/tables",
		"/api/v1/conversations",
		"/api/v1/channels",
		"/api/v1/samples",
		"/api/v1/spaces/org-all/files",
	} {
		resp, body := authedGet(p)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("minimal boot expected 404 on %s, got %d (%s)", p, resp.StatusCode, string(body))
		}
	}

	// 5. Assert GDPR.ExportSubject, GDPR.EraseSubject, and SupportBundle.Generate ALL pass on this 0-L3-table DB!
	orgID := bootPayload.User.OrgID
	if orgID == "" {
		if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
			t.Fatalf("lookup seeded org: %v", err)
		}
	}
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	authSvc := auth.NewService(pool, bus)
	adminUser := auth.User{ID: bootPayload.User.ID, OrgID: orgID, Role: auth.RoleOwner, Status: auth.StatusActive}
	memberUser, err := authSvc.CreateUser(ctx, adminUser, auth.CreateUserInput{
		Username:    "minsubject",
		Email:       "minsubject@test.local",
		DisplayName: "Minimal Subject",
		Role:        auth.RoleMember,
		Password:    "MinimalPass#2026!",
	})
	if err != nil {
		t.Fatalf("CreateUser subject: %v", err)
	}

	gdprSvc := coreops.NewGDPRService(pool, bus)
	exp, err := gdprSvc.ExportSubject(ctx, orgID, memberUser.ID)
	if err != nil {
		t.Fatalf("GDPR.ExportSubject failed on 0-L3-table DB: %v", err)
	}
	if exp == nil || exp.SubjectID != memberUser.ID {
		t.Fatalf("unexpected DSAR export on 0-L3-table DB: %+v", exp)
	}

	cert, err := gdprSvc.EraseSubject(ctx, orgID, adminUser.ID, memberUser.ID)
	if err != nil {
		t.Fatalf("GDPR.EraseSubject failed on 0-L3-table DB: %v", err)
	}
	if cert == nil || cert.TargetUserID != memberUser.ID {
		t.Fatalf("unexpected DSAR erase certificate on 0-L3-table DB: %+v", cert)
	}

	sbSvc := coreops.NewSupportBundleService(coreops.SupportBundleConfig{
		Pool:      pool,
		DataDir:   dataDir,
		Version:   "0.3.0-minimal-test",
		StartedAt: time.Now().Add(-time.Minute),
	})
	var zipBuf bytes.Buffer
	if err := sbSvc.Generate(ctx, &zipBuf, orgID); err != nil {
		t.Fatalf("SupportBundle.Generate failed on 0-L3-table DB: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBuf.Bytes()), int64(zipBuf.Len()))
	if err != nil {
		t.Fatalf("open support bundle zip: %v", err)
	}
	if len(zr.File) == 0 {
		t.Fatalf("expected non-empty support bundle zip")
	}

	// 6. Assert Zero-FOUC SPA HTML + strict CSP headers directly from the real fdbased minimal binary.
	spaResp, spaBytes := authedGet("/")
	if spaResp.StatusCode != http.StatusOK {
		t.Fatalf("real minimal fdbased GET / expected 200, got %d: %s", spaResp.StatusCode, string(spaBytes))
	}
	if strings.Contains(string(spaBytes), "<!--FDBASE_BRAND-->") || !strings.Contains(string(spaBytes), "window.__FDBASE_BRAND__") {
		t.Fatalf("real minimal fdbased GET / missing Zero-FOUC brand injection: %s", string(spaBytes))
	}
	if csp := spaResp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self' 'nonce-") || !strings.Contains(csp, "object-src 'none'") {
		t.Fatalf("real minimal fdbased GET / missing strict CSP header: %q", csp)
	}

	// 7. Build and execute the real fdbase-conformance CLI (--profile core) directly against the live minimal fdbased process!
	confBin := filepath.Join(t.TempDir(), "fdbase-conformance")
	confBuild := exec.CommandContext(ctx, "go", "build", "-o", confBin, "../fdbase-conformance")
	if out, err := confBuild.CombinedOutput(); err != nil {
		t.Fatalf("go build cmd/fdbase-conformance failed: %v\n%s", err, string(out))
	}

	confRun := exec.CommandContext(ctx, confBin,
		"host",
		"--url", baseURL,
		"--profile", "core",
		"--cookie", auth.SessionCookieName+"="+sessionCookie.Value,
		"--min-extensions", "0",
		"--json",
	)
	confOut, confErr := confRun.CombinedOutput()
	if confErr != nil {
		t.Fatalf("fdbase-conformance host --profile core against real minimal fdbased failed: %v\n%s", confErr, string(confOut))
	}
	var confRep struct {
		Standard string         `json:"standard"`
		Passed   bool           `json:"passed"`
		Metadata map[string]any `json:"metadata"`
		Checks   []struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Detail string `json:"detail"`
		} `json:"checks"`
	}
	if err := json.Unmarshal(confOut, &confRep); err != nil {
		t.Fatalf("decode conformance core JSON report: %v\n%s", err, string(confOut))
	}
	if !confRep.Passed || confRep.Standard != "FDBase Core Compatible" || confRep.Metadata["profile"] != "core" {
		t.Fatalf("unexpected real minimal fdbased conformance report: passed=%v standard=%q meta=%+v", confRep.Passed, confRep.Standard, confRep.Metadata)
	}
	for _, chk := range confRep.Checks {
		if !strings.EqualFold(chk.Status, "pass") {
			t.Errorf("real minimal fdbased conformance check %s did not pass: status=%s detail=%s", chk.ID, chk.Status, chk.Detail)
		}
	}

	// Confirm --profile flagship fails on the real minimal fdbased process (L3 routes absent).
	flagshipRun := exec.CommandContext(ctx, confBin,
		"host",
		"--url", baseURL,
		"--profile", "flagship",
		"--cookie", auth.SessionCookieName+"="+sessionCookie.Value,
		"--min-extensions", "0",
		"--json",
	)
	if flagshipOut, flagshipErr := flagshipRun.CombinedOutput(); flagshipErr == nil {
		t.Fatalf("expected fdbase-conformance --profile flagship to FAIL on real minimal fdbased, but it passed:\n%s", string(flagshipOut))
	}
}

func TestFullMode_MigrationsIdempotent_And_CordisDSARSupportBundleHooks_PG17(t *testing.T) {
	pool, _ := createIsolatedDaemonTestDB(t, "fdbase_full_hooks")
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	enabledModules, err := bootstrap.ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileEnterprise})
	if err != nil {
		t.Fatalf("bootstrap.ResolveEnabledBuiltinModules(enterprise): %v", err)
	}
	// Include optional rag-pgvector alongside enterprise modules to verify all 13 L3 module migrations.
	enabledModules[ragpgvector.ModuleSlug] = true

	// Run full migrations twice to verify 100% idempotency across core + all 13 L3 modules.
	if err := bootstrap.RunAllMigrationsLocked(ctx, pool, enabledModules); err != nil {
		t.Fatalf("first bootstrap.RunAllMigrationsLocked(enterprise) failed: %v", err)
	}
	if err := bootstrap.RunAllMigrationsLocked(ctx, pool, enabledModules); err != nil {
		t.Fatalf("second bootstrap.RunAllMigrationsLocked(enterprise) failed: %v", err)
	}

	var distinctMods int
	if err := pool.QueryRow(ctx, `SELECT COUNT(DISTINCT module_slug) FROM module_schema_migrations`).Scan(&distinctMods); err != nil {
		t.Fatalf("count module_schema_migrations: %v", err)
	}
	if distinctMods != 13 {
		t.Fatalf("enterprise profile expected 13 distinct migrated modules, got %d", distinctMods)
	}

	var orgID, spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup seeded org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces ORDER BY created_at ASC LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup seeded space: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	authSvc := auth.NewService(pool, bus)
	bootRes, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		Username: "fulladmin", Email: "fulladmin@test.local", DisplayName: "Full Admin", Password: "FullPass#2026!",
	})
	if err != nil {
		t.Fatalf("Bootstrap admin: %v", err)
	}
	adminUser := bootRes.User
	targetUser, err := authSvc.CreateUser(ctx, adminUser, auth.CreateUserInput{
		Username: "fullsubject", Email: "fullsubject@test.local", DisplayName: "Full Subject", Role: auth.RoleMember, Password: "FullPass#2026!",
	})
	if err != nil {
		t.Fatalf("CreateUser subject: %v", err)
	}

	// Seed conversation + message owned by targetUser.
	convStore := conversations.NewPGStore(pool)
	conv, err := convStore.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		OwnerID: targetUser.ID,
		Title:   "Hooked DSAR Conversation",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	parts, err := convStore.ListParticipants(ctx, conv.ID)
	if err != nil || len(parts) == 0 {
		t.Fatalf("ListParticipants: len=%d err=%v", len(parts), err)
	}
	var userPartID string
	for _, p := range parts {
		if p.SubjectType == conversations.SubjectUser && p.SubjectID == targetUser.ID {
			userPartID = p.ID
			break
		}
	}
	if userPartID == "" {
		t.Fatalf("expected user participant for %s, got %+v", targetUser.ID, parts)
	}
	if _, err := convStore.AppendMessage(ctx, conversations.AppendMessageInput{
		ConversationID:      conv.ID,
		SenderType:          conversations.SenderUser,
		SenderParticipantID: userPartID,
		ContentMD:           "Sensitive PII message to erase",
	}); err != nil {
		t.Fatalf("AppendMessage: %v", err)
	}

	// Seed IM channel with secret credential.
	vault, err := crypto.NewVault(crypto.VaultConfig{DataDir: t.TempDir(), DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	chStore := channels.NewStore(pool, vault)
	if _, err := chStore.Create(ctx, channels.CreateChannelInput{
		OrgID:       orgID,
		Kind:        channels.KindOfficialBuiltin,
		Slug:        "hook-feishu-" + uuid.NewString()[:6],
		Name:        "Hooked Feishu Channel",
		Driver:      channels.DriverFeishuLarkWS,
		Transport:   channels.TransportBuiltin,
		Credentials: map[string]any{"app_secret": "SUPER_SECRET_CHANNEL_KEY_999"},
		RiskAck:     true,
		Enabled:     true,
	}); err != nil {
		t.Fatalf("channels.Create: %v", err)
	}

	// Wire Cordis-style DSAR hook & SupportBundle section provider and verify end-to-end.
	gdprSvc := coreops.NewGDPRService(pool, bus)
	unsubDSAR := gdprSvc.RegisterDSARHook(conversations.ModuleSlug, conversations.NewDSARHook(pool))
	defer unsubDSAR()

	exp, err := gdprSvc.ExportSubject(ctx, orgID, targetUser.ID)
	if err != nil {
		t.Fatalf("GDPR.ExportSubject with hook: %v", err)
	}
	if len(exp.Conversations) != 1 || len(exp.Messages) != 1 {
		t.Fatalf("expected hooked DSAR export to include 1 conversation and 1 message, got convs=%d msgs=%d", len(exp.Conversations), len(exp.Messages))
	}

	cert, err := gdprSvc.EraseSubject(ctx, orgID, adminUser.ID, targetUser.ID)
	if err != nil {
		t.Fatalf("GDPR.EraseSubject with hook: %v", err)
	}
	if cert.Counts.MessagesRedacted != 1 {
		t.Fatalf("expected hooked DSAR erase to redact 1 message, got %+v", cert.Counts)
	}

	sbSvc := coreops.NewSupportBundleService(coreops.SupportBundleConfig{
		Pool:      pool,
		DataDir:   t.TempDir(),
		Version:   "0.3.0-full-test",
		StartedAt: time.Now().Add(-time.Minute),
	})
	unsubSB := sbSvc.RegisterSectionProvider("channels_sanitized.json", channels.NewSupportBundleSectionProvider(pool))
	defer unsubSB()

	var zipBuf bytes.Buffer
	if err := sbSvc.Generate(ctx, &zipBuf, orgID); err != nil {
		t.Fatalf("SupportBundle.Generate with channels hook: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBuf.Bytes()), int64(zipBuf.Len()))
	if err != nil {
		t.Fatalf("open support bundle zip: %v", err)
	}
	foundChannels := false
	for _, f := range zr.File {
		if f.Name == "channels_sanitized.json" {
			foundChannels = true
			rc, err := f.Open()
			if err != nil {
				t.Fatalf("open channels_sanitized.json: %v", err)
			}
			raw, _ := io.ReadAll(rc)
			_ = rc.Close()
			if !strings.Contains(string(raw), "hook-feishu-") {
				t.Fatalf("expected channel slug in channels_sanitized.json, got %s", string(raw))
			}
			if strings.Contains(string(raw), "SUPER_SECRET_CHANNEL_KEY_999") {
				t.Fatalf("secret leaked into channels_sanitized.json!")
			}
		}
	}
	if !foundChannels {
		t.Fatalf("expected channels_sanitized.json in support bundle when channels hook is wired")
	}

	// Verify bare storage.MigrateCheck still runs cleanly.
	if rep, err := storage.MigrateCheck(ctx, pool, storage.MigrateCheckOptions{CurrentVersion: "0.3.0"}); err != nil || !rep.OK {
		t.Fatalf("storage.MigrateCheck(full): ok=%v err=%v", rep.OK, err)
	}
}
