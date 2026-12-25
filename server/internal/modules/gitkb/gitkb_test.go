package gitkb

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	"github.com/fdbase/fdbase/server/internal/modules/ragpgvector"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type testPGFixture struct {
	pool      *pgxpool.Pool
	vault     *platformcrypto.Vault
	dataDir   string
	orgID     string
	spaceID   string
	spaceSlug string
	userID    string
}

func openTestPG(t *testing.T) testPGFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("gitkb.Migrate failed: %v", err)
	}
	if err := ragpgvector.Migrate(ctx, pool); err != nil {
		t.Fatalf("ragpgvector.Migrate failed: %v", err)
	}

	dataDir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    dataDir,
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "gitkb-org-" + suffix
	spaceSlug := "gitkb-space-" + suffix
	username := "gitkb_user_" + suffix

	var orgID, userID, spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "GitKB Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'GitKB Tester', 'owner', 'active')
		RETURNING id::text
	`, orgID, username, username+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'GitKB Test Space', $4)
		RETURNING id::text
	`, orgID, userID, spaceSlug, filepath.Join(dataDir, "spaces", spaceSlug)).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return testPGFixture{
		pool:      pool,
		vault:     vault,
		dataDir:   dataDir,
		orgID:     orgID,
		spaceID:   spaceID,
		spaceSlug: spaceSlug,
		userID:    userID,
	}
}

func runLocalGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + t.TempDir(),
		"LC_ALL=C",
		"GIT_AUTHOR_NAME=FDBase Tester",
		"GIT_AUTHOR_EMAIL=tester@fdbase.local",
		"GIT_COMMITTER_NAME=FDBase Tester",
		"GIT_COMMITTER_EMAIL=tester@fdbase.local",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\noutput: %s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func writeTestFile(t *testing.T, root, rel string, content []byte) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", rel, err)
	}
	if err := os.WriteFile(full, content, 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

func TestModuleManifestValidationAndRegistry(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod, err := NewModule(ServiceConfig{
		DataDir:  t.TempDir(),
		EventBus: bus,
	})
	if err != nil {
		t.Fatalf("NewModule failed: %v", err)
	}

	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.ID != "fdbase.git-kb" || manifest.Slug != "git-kb" {
		t.Fatalf("unexpected manifest id/slug: %s / %s", manifest.ID, manifest.Slug)
	}
	if len(manifest.Contributes.Sources) != 1 {
		t.Fatalf("expected 1 source contribution, got %d", len(manifest.Contributes.Sources))
	}
	src := manifest.Contributes.Sources[0]
	if src.Provider != "ext:git-kb" || len(src.Kinds) != 2 || src.Kinds[0] != "code" || src.Kinds[1] != "issue" {
		t.Fatalf("unexpected source contribution: %+v", src)
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register failed: %v", err)
	}

	sources := reg.Sources()
	if len(sources) != 1 || sources[0].Slug != "git-kb" || sources[0].Impl == nil {
		t.Fatalf("expected registered SourceExtension for git-kb, got %+v", sources)
	}

	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	hs, err := reg.CheckHealth(ctx, "git-kb")
	if err != nil || !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected healthy ready status, got %+v (err=%v)", hs, err)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop failed: %v", err)
	}
	if hs2 := mod.Health(ctx); hs2.State != "stopped" {
		t.Fatalf("expected stopped state after Stop, got %+v", hs2)
	}
}

func TestValidateRemoteURLSSRF(t *testing.T) {
	blockedDefault := []string{
		"http://169.254.169.254/repo.git",
		"https://169.254.169.254/latest/meta-data",
		"https://[::ffff:169.254.169.254]/repo.git",
		"https://metadata.google.internal/repo.git",
		"https://127.0.0.1/org/repo.git",
		"https://127.0.0.2/org/repo.git",
		"https://[::1]/org/repo.git",
		"https://localhost/org/repo.git",
		"https://sub.localhost/org/repo.git",
		"https://0.0.0.0/org/repo.git",
		"https://2130706433/org/repo.git",
		"https://0x7f000001/org/repo.git",
		"https://10.0.0.5/org/repo.git",
		"https://172.16.4.8/org/repo.git",
		"https://192.168.1.20/org/repo.git",
		"https://[fc00::1]/org/repo.git",
		"https://[fe80::1]/org/repo.git",
		"http://github.com/fdbase/fdbase.git",
		"file:///etc/passwd",
		"ext::sh -c id",
		"--upload-pack=evil",
	}

	for _, u := range blockedDefault {
		if err := ValidateRemoteURL(u, false); err == nil {
			t.Errorf("expected SSRF block for %q with allowLAN=false, got nil", u)
		}
	}

	// allowLAN=true permits RFC1918/ULA, but MUST still block loopback and cloud metadata.
	if err := ValidateRemoteURL("https://192.168.1.20/team/repo.git", true); err != nil {
		t.Errorf("expected LAN URL allowed with allowLAN=true, got %v", err)
	}
	if err := ValidateRemoteURL("ssh://git@10.20.30.40/team/repo.git", true); err != nil {
		t.Errorf("expected SSH LAN URL allowed with allowLAN=true, got %v", err)
	}
	for _, stillBlocked := range []string{
		"https://169.254.169.254/repo.git",
		"http://169.254.169.254/repo.git",
		"https://127.0.0.1/repo.git",
		"https://[::1]/repo.git",
		"https://localhost/repo.git",
	} {
		if err := ValidateRemoteURL(stillBlocked, true); err == nil {
			t.Errorf("expected %q STILL blocked even with allowLAN=true", stillBlocked)
		}
	}

	// DNS rebinding to internal/metadata IP must be rejected.
	err := ValidateRemoteURLWithOptions("https://rebind.example.com/org/repo.git", URLValidationOptions{
		AllowLAN: false,
		LookupIP: func(_ context.Context, _ string) ([]net.IP, error) {
			return []net.IP{net.ParseIP("169.254.169.254")}, nil
		},
	})
	if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked on DNS rebind to 169.254.169.254, got %v", err)
	}

	// Valid public HTTPS & SSH URLs with public IP resolution pass.
	publicOpts := URLValidationOptions{
		AllowLAN: false,
		LookupIP: func(_ context.Context, _ string) ([]net.IP, error) {
			return []net.IP{net.ParseIP("140.82.121.4")}, nil
		},
	}
	for _, okURL := range []string{
		"https://github.com/fdbase/fdbase.git",
		"ssh://git@github.com/fdbase/fdbase.git",
	} {
		if err := ValidateRemoteURLWithOptions(okURL, publicOpts); err != nil {
			t.Errorf("expected public URL %q allowed, got %v", okURL, err)
		}
	}

	// AllowLocalForTest allows local temp path, yet still blocks cloud metadata.
	if err := ValidateRemoteURLWithOptions("/tmp/test-repo", URLValidationOptions{AllowLocalForTest: true}); err != nil {
		t.Errorf("expected local path allowed when AllowLocalForTest=true, got %v", err)
	}
	if err := ValidateRemoteURLWithOptions("http://169.254.169.254/repo.git", URLValidationOptions{AllowLocalForTest: true}); err == nil {
		t.Errorf("expected cloud metadata blocked even when AllowLocalForTest=true")
	}
}

func TestShouldSkipFileSecretsAndBinary(t *testing.T) {
	cases := []struct {
		name       string
		path       string
		content    []byte
		wantSkip   bool
		wantReason string
	}{
		{"dotenv root", ".env", []byte("DB_PASS=123"), true, "secret_env_file"},
		{"dotenv nested", "deploy/.env.production", []byte("API_KEY=xyz"), true, "secret_env_file"},
		{"pem key file", "certs/server.key", []byte("key data"), true, "secret_key_file"},
		{"private key block", "docs/key.txt", []byte("-----BEGIN RSA PRIVATE KEY-----\nMIIE..."), true, "secret_private_key"},
		{"github pat", "scripts/ci.sh", []byte("TOKEN=ghp_1234567890abcdefghijklmnop\n"), true, "secret_credential_pattern"},
		{"openai sk key", "config.yaml", []byte("api_key: sk-1234567890abcdefghijklmnop\n"), true, "secret_credential_pattern"},
		{"aws access key", "infra.tf", []byte("access_key = \"AKIAIOSFODNN7EXAMPLE\"\n"), true, "secret_credential_pattern"},
		{"git lfs pointer", "weights/model.bin", []byte("version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12345\n"), true, "git_lfs_pointer"},
		{"binary nul byte", "bin/app.dat", []byte{0x7f, 'E', 'L', 'F', 0x00, 0x02}, true, "binary_file"},
		{"oversized file", "big.txt", make([]byte, DefaultMaxFileBytes+10), true, "file_too_large"},
		{"normal go file", "pkg/math.go", []byte("package math\n\nfunc Add(a, b int) int { return a + b }\n"), false, ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			skip, reason := ShouldSkipFile(tc.path, tc.content)
			if skip != tc.wantSkip || reason != tc.wantReason {
				t.Fatalf("ShouldSkipFile(%q) = (%v, %q), want (%v, %q)", tc.path, skip, reason, tc.wantSkip, tc.wantReason)
			}
		})
	}
}

func TestChunkCodeSymbolAwarenessAndOverlapFallback(t *testing.T) {
	goSrc := `package pricing

import "math"

// MarginConfig defines export margin settings.
type MarginConfig struct {
	Rate float64
}

// CalculateExportMargin computes net export profit margin.
func (c *MarginConfig) CalculateExportMargin(cost, revenue float64) float64 {
	if revenue == 0 {
		return 0
	}
	return math.Round(((revenue-cost)/revenue)*10000) / 100
}

func HelperClamp(v float64) float64 {
	if v < 0 {
		return 0
	}
	return v
}
`
	goChunks := ChunkCode("pkg/pricing/calc.go", goSrc)
	if len(goChunks) < 3 {
		t.Fatalf("expected >= 3 symbol chunks for Go file, got %d: %+v", len(goChunks), goChunks)
	}
	var foundMethod bool
	for _, ch := range goChunks {
		if ch.Lang != "go" {
			t.Fatalf("expected git_lang=go, got %q", ch.Lang)
		}
		if ch.SymbolPath == "MarginConfig.CalculateExportMargin" {
			foundMethod = true
			if ch.LineStart <= 0 || ch.LineEnd < ch.LineStart {
				t.Fatalf("invalid line range %d-%d", ch.LineStart, ch.LineEnd)
			}
			if !strings.Contains(ch.Content, "CalculateExportMargin") {
				t.Fatalf("method chunk missing body: %q", ch.Content)
			}
		}
	}
	if !foundMethod {
		t.Fatalf("expected symbol MarginConfig.CalculateExportMargin in chunks: %+v", goChunks)
	}

	// Markdown heading awareness (must ignore headings inside fenced code block).
	mdSrc := "# Overview\nIntro text\n\n```bash\n# not a heading\necho hi\n```\n\n## Architecture\nDetails here.\n"
	mdChunks := ChunkCode("docs/guide.md", mdSrc)
	if len(mdChunks) != 2 {
		t.Fatalf("expected 2 markdown heading chunks, got %d: %+v", len(mdChunks), mdChunks)
	}
	if mdChunks[1].SymbolPath != "Overview > Architecture" {
		t.Fatalf("expected breadcrumb 'Overview > Architecture', got %q", mdChunks[1].SymbolPath)
	}

	// Oversized function (> 1,200 tokens) triggers 15% overlap fallback with accurate line ranges.
	var bigFunc strings.Builder
	bigFunc.WriteString("package big\n\nfunc HugeProcessor() {\n")
	for i := 0; i < 400; i++ {
		fmt.Fprintf(&bigFunc, "\tresult%d := computeDeterministicLineValueForOverlapChunking(%d, \"payload_segment_token_budget\")\n", i, i)
	}
	bigFunc.WriteString("}\n")

	bigChunks := ChunkCode("pkg/big/huge.go", bigFunc.String())
	if len(bigChunks) < 3 {
		t.Fatalf("expected oversized Go function to split into >= 3 chunks, got %d", len(bigChunks))
	}
	// Verify overlapping line ranges between consecutive sub-chunks of HugeProcessor.
	overlapSeen := false
	for i := 1; i < len(bigChunks); i++ {
		if bigChunks[i].SymbolPath == "HugeProcessor" && bigChunks[i-1].SymbolPath == "HugeProcessor" {
			if bigChunks[i].LineStart <= bigChunks[i-1].LineEnd {
				overlapSeen = true
			}
		}
	}
	if !overlapSeen {
		t.Fatalf("expected overlapping line ranges between oversized fallback chunks: %+v", bigChunks)
	}
}

func TestVerifyWebhookSignatureProviders(t *testing.T) {
	body := []byte(`{"ref":"refs/heads/main","after":"abc123"}`)
	secret := "whsec_fdbase_super_secret"

	// 1. GitHub X-Hub-Signature-256
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	ghHeaders := http.Header{}
	ghHeaders.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	if err := VerifyWebhookSignature(ProviderGitHub, secret, ghHeaders, body); err != nil {
		t.Fatalf("GitHub webhook verification failed: %v", err)
	}
	if err := VerifyWebhookSignature(ProviderGitHub, secret, ghHeaders, []byte(`{"tampered":true}`)); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature for tampered GitHub body, got %v", err)
	}

	// 2. GitLab X-Gitlab-Token
	glHeaders := http.Header{}
	glHeaders.Set("X-Gitlab-Token", secret)
	if err := VerifyWebhookSignature(ProviderGitLab, secret, glHeaders, body); err != nil {
		t.Fatalf("GitLab webhook verification failed: %v", err)
	}
	glHeaders.Set("X-Gitlab-Token", "wrong-token")
	if err := VerifyWebhookSignature(ProviderGitLab, secret, glHeaders, body); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature for wrong GitLab token, got %v", err)
	}

	// 3. Gitee HMAC-SHA256 with ±300s timestamp replay guard
	now := time.Now().UTC()
	tsMS := strconv.FormatInt(now.UnixMilli(), 10)
	gMac := hmac.New(sha256.New, []byte(secret))
	gMac.Write([]byte(tsMS + "\n" + secret))
	giteeHeaders := http.Header{}
	giteeHeaders.Set("X-Gitee-Timestamp", tsMS)
	giteeHeaders.Set("X-Gitee-Token", base64.StdEncoding.EncodeToString(gMac.Sum(nil)))
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, giteeHeaders, body, now); err != nil {
		t.Fatalf("Gitee webhook verification failed: %v", err)
	}
	// Expired replay (> 300s old) must be rejected.
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, giteeHeaders, body, now.Add(10*time.Minute)); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected replay rejection for stale Gitee timestamp, got %v", err)
	}
}

func TestGitExecutorProductionSecurityFlags(t *testing.T) {
	joined := strings.Join(DefaultGitExecutor.BuildBaseArgs(), " ")
	for _, flag := range []string{
		"core.hooksPath=/dev/null",
		"submodule.recurse=false",
		"core.symlinks=false",
		"protocol.file.allow=never",
		"protocol.ext.allow=never",
	} {
		if !strings.Contains(joined, flag) {
			t.Fatalf("DefaultGitExecutor missing security flag %q in %q", flag, joined)
		}
	}
}

func TestEndToEndPG17BareMirrorSyncIncrementalSearchIssuesAndUnbind(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// 1. Verify Migrate idempotency & 3 module tables without altering document_chunks.
	if err := Migrate(ctx, fx.pool); err != nil {
		t.Fatalf("second Migrate call failed: %v", err)
	}
	var migCount int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM module_schema_migrations WHERE module_slug = 'git-kb'
	`).Scan(&migCount); err != nil {
		t.Fatalf("query module_schema_migrations: %v", err)
	}
	if migCount != 1 {
		t.Fatalf("expected 1 migration for git-kb, got %d", migCount)
	}
	for _, tbl := range []string{"git_repositories", "git_sync_runs", "git_issues"} {
		var exists bool
		if err := fx.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM information_schema.tables
				WHERE table_schema = 'public' AND table_name = $1
			)
		`, tbl).Scan(&exists); err != nil || !exists {
			t.Fatalf("expected table %s to exist (exists=%v, err=%v)", tbl, exists, err)
		}
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var indexedEvents int
	_, _ = bus.Subscribe(extsdk.EventKBSourceIndexed, func(_ context.Context, _ drivers.Event) {
		indexedEvents++
	})

	svc, err := NewService(ServiceConfig{
		Pool:              fx.pool,
		Vault:             fx.vault,
		DataDir:           fx.dataDir,
		EventBus:          bus,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	chunkIdx := ragpgvector.NewStore(fx.pool, nil)
	svc.SetChunkIndex(chunkIdx)

	// 2. Verify SSRF hard-blocks 169.254.169.254 even on BindRepository.
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.spaceID,
		Name:      "Evil Metadata Repo",
		Provider:  ProviderGeneric,
		RemoteURL: "http://169.254.169.254/repo.git",
	}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for 169.254.169.254, got %v", err)
	}

	// 3. Build a real local Git test repository in t.TempDir() containing Go, Markdown, .env, PAT, binary, LFS.
	srcRepoDir := filepath.Join(t.TempDir(), "sample-repo")
	if err := os.MkdirAll(srcRepoDir, 0o755); err != nil {
		t.Fatalf("mkdir srcRepoDir: %v", err)
	}
	runLocalGit(t, srcRepoDir, "init", "-b", "main")

	writeTestFile(t, srcRepoDir, "pkg/pricing/calculator.go", []byte(`package pricing

// CalculateExportMargin computes cross-border FOB export margin percentage.
func CalculateExportMargin(unitCost, sellingPrice float64) float64 {
	if sellingPrice <= 0 {
		return 0
	}
	return ((sellingPrice - unitCost) / sellingPrice) * 100.0
}
`))
	writeTestFile(t, srcRepoDir, "docs/architecture.md", []byte(`# 跨境报价引擎架构

本模块负责外贸报价毛利核算与多币种汇率锁单。

## 核心规则

所有底价字段必须通过服务端权限裁剪，禁止泄露给无权限角色。
`))
	writeTestFile(t, srcRepoDir, ".env", []byte("DATABASE_PASSWORD=top_secret_do_not_index\n"))
	writeTestFile(t, srcRepoDir, "secrets/leaked.txt", []byte("GITHUB_TOKEN=ghp_1234567890abcdefghijklmnop\n"))
	writeTestFile(t, srcRepoDir, "assets/blob.bin", []byte{0x89, 'P', 'N', 'G', 0x00, 0x01, 0x02})
	writeTestFile(t, srcRepoDir, "models/weights.bin", []byte("version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n"))
	writeTestFile(t, srcRepoDir, "pkg/deprecated/legacy.go", []byte(`package deprecated

func ObsoleteLegacyQuoteFormula() string {
	return "DEPRECATED_LEGACY_TOKEN_ZZZ"
}
`))
	writeTestFile(t, srcRepoDir, "pkg/rename_old.go", []byte(`package pkg

func OldNameBeforeRename() string {
	return "BEFORE_RENAME_UNIQUE_MARKER"
}
`))

	runLocalGit(t, srcRepoDir, "add", ".")
	runLocalGit(t, srcRepoDir, "commit", "-m", "initial commit with code, docs, and secrets")
	commit1 := runLocalGit(t, srcRepoDir, "rev-parse", "HEAD")

	// 4. Bind repository with encrypted auth & webhook secrets.
	repo, err := svc.BindRepository(ctx, BindRepositoryInput{
		OrgID:             fx.orgID,
		SpaceID:           fx.spaceID,
		Slug:              "pricing-engine",
		Name:              "Pricing Engine",
		Provider:          ProviderGitHub,
		RemoteURL:         srcRepoDir,
		AuthMode:          AuthModePAT,
		AuthSecret:        "pat_secret_never_exposed",
		WebhookSecret:     "whsec_real_pg_secret",
		TrackedRefs:       []string{"main"},
		CreatedBy:         fx.userID,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository failed: %v", err)
	}
	if !repo.HasAuth || !repo.HasWebhookSecret {
		t.Fatalf("expected HasAuth=true and HasWebhookSecret=true, got %+v", repo)
	}

	// Verify DB stores enc:v1: ciphertext and never plaintext.
	var rawAuthEnc, rawWebhookEnc string
	if err := fx.pool.QueryRow(ctx, `
		SELECT auth_enc, webhook_secret_enc FROM git_repositories WHERE id = $1::uuid
	`, repo.ID).Scan(&rawAuthEnc, &rawWebhookEnc); err != nil {
		t.Fatalf("query encrypted columns: %v", err)
	}
	if !strings.HasPrefix(rawAuthEnc, "enc:v1:") || !strings.HasPrefix(rawWebhookEnc, "enc:v1:") {
		t.Fatalf("expected enc:v1: ciphertext, got auth=%q webhook=%q", rawAuthEnc, rawWebhookEnc)
	}
	if strings.Contains(rawAuthEnc, "pat_secret") || strings.Contains(rawWebhookEnc, "whsec_real") {
		t.Fatalf("plaintext secret leaked into DB columns")
	}

	// Verify VerifyRepoWebhook decrypts webhook_secret_enc with row AAD.
	whBody := []byte(`{"action":"push"}`)
	whMac := hmac.New(sha256.New, []byte("whsec_real_pg_secret"))
	whMac.Write(whBody)
	whHeaders := http.Header{}
	whHeaders.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(whMac.Sum(nil)))
	if err := svc.VerifyRepoWebhook(ctx, repo.ID, whHeaders, whBody); err != nil {
		t.Fatalf("VerifyRepoWebhook failed: %v", err)
	}

	// Verify ListRepositories returns the bound repo.
	listed, err := svc.ListRepositories(ctx, fx.spaceID)
	if err != nil || len(listed) != 1 || listed[0].ID != repo.ID {
		t.Fatalf("ListRepositories unexpected result: len=%d err=%v", len(listed), err)
	}

	// 5. Initial SyncRepository: clones bare mirror, skips .env/PAT/binary/LFS, writes document_chunks.
	run1, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerInitial})
	if err != nil {
		t.Fatalf("initial SyncRepository failed: %v", err)
	}
	if run1.Status != SyncStatusSucceeded || run1.AfterSHA != commit1 || run1.Stats.Mode != "full" {
		t.Fatalf("unexpected initial SyncRun: %+v", run1)
	}
	if run1.Stats.SkippedReasons["secret_env_file"] != 1 {
		t.Fatalf("expected .env skipped with reason secret_env_file, got %+v", run1.Stats.SkippedReasons)
	}
	if run1.Stats.SkippedReasons["secret_credential_pattern"] != 1 {
		t.Fatalf("expected PAT file skipped with reason secret_credential_pattern, got %+v", run1.Stats.SkippedReasons)
	}
	if run1.Stats.SkippedReasons["binary_file"] != 1 {
		t.Fatalf("expected binary file skipped with reason binary_file, got %+v", run1.Stats.SkippedReasons)
	}
	if run1.Stats.SkippedReasons["git_lfs_pointer"] != 1 {
		t.Fatalf("expected LFS pointer skipped with reason git_lfs_pointer, got %+v", run1.Stats.SkippedReasons)
	}

	// Verify bare mirror exists at <dataDir>/git/<space-slug>/<repo-slug>/mirror.git and NO working tree exists.
	mirrorDir, err := MirrorPath(fx.dataDir, fx.spaceSlug, repo.Slug)
	if err != nil {
		t.Fatalf("MirrorPath failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(mirrorDir, "HEAD")); err != nil {
		t.Fatalf("expected bare mirror HEAD at %s: %v", mirrorDir, err)
	}
	if _, err := os.Stat(filepath.Join(mirrorDir, "pkg", "pricing", "calculator.go")); !os.IsNotExist(err) {
		t.Fatalf("working tree file must NEVER be checked out in bare mirror")
	}

	// Verify ZERO chunks exist for .env or secrets/leaked.txt in document_chunks.
	var secretChunkCount int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = 'ext:git-kb'
		  AND (source_uri LIKE '%.env%' OR content LIKE '%top_secret_do_not_index%' OR content LIKE '%ghp_%')
	`, fx.spaceID).Scan(&secretChunkCount); err != nil {
		t.Fatalf("query secret chunks: %v", err)
	}
	if secretChunkCount != 0 {
		t.Fatalf("expected 0 secret chunks in document_chunks, got %d", secretChunkCount)
	}

	// Verify code chunk URI format, line_start/line_end/symbol_path/git_lang anchor_meta.
	expectedCalcURI := fmt.Sprintf("fdb://%s/ext:git-kb/code/%s@main:pkg/pricing/calculator.go", fx.spaceSlug, repo.ID)
	var calcRev string
	var anchorRaw []byte
	if err := fx.pool.QueryRow(ctx, `
		SELECT source_rev, anchor_meta
		FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = 'ext:git-kb'
		  AND source_kind = 'code'
		  AND source_uri = $2
		  AND content LIKE '%CalculateExportMargin%'
		LIMIT 1
	`, fx.spaceID, expectedCalcURI).Scan(&calcRev, &anchorRaw); err != nil {
		t.Fatalf("expected indexed calculator.go chunk at %s: %v", expectedCalcURI, err)
	}
	if calcRev != commit1 {
		t.Fatalf("expected source_rev=%s, got %s", commit1, calcRev)
	}
	var anchorMap map[string]any
	if err := json.Unmarshal(anchorRaw, &anchorMap); err != nil {
		t.Fatalf("unmarshal anchor_meta: %v", err)
	}
	if anchorMap["git_lang"] != "go" || anchorMap["symbol_path"] != "CalculateExportMargin" {
		t.Fatalf("unexpected anchor_meta: %+v", anchorMap)
	}
	if ls, ok := anchorMap["line_start"].(float64); !ok || ls < 1 {
		t.Fatalf("expected valid line_start in anchor_meta: %+v", anchorMap)
	}

	// Verify microkernel unified kb.SearchService finds both English camelCase subwords & CJK markdown!
	searchSvc := kb.NewSearchServiceWithIndex(fx.pool, chunkIdx)
	codeHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.spaceID},
		Query:           "export margin",
		SourceProviders: []string{SourceProvider},
		SourceKinds:     []string{SourceKindCode},
	})
	if err != nil {
		t.Fatalf("kb.SearchService code search failed: %v", err)
	}
	if len(codeHits) == 0 || codeHits[0].SourceURI != expectedCalcURI {
		t.Fatalf("expected calculator.go hit from unified kb search, got %+v", codeHits)
	}

	cjkHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.spaceID},
		Query:           "毛利核算",
	})
	if err != nil {
		t.Fatalf("kb.SearchService CJK search failed: %v", err)
	}
	if len(cjkHits) == 0 || !strings.HasSuffix(cjkHits[0].SourceURI, ":docs/architecture.md") {
		t.Fatalf("expected docs/architecture.md CJK hit, got %+v", cjkHits)
	}

	// Verify direct bare-mirror read/log/grep without checkout.
	blobBytes, err := svc.ReadRepoFile(ctx, repo.ID, "main", "pkg/pricing/calculator.go")
	if err != nil || !strings.Contains(string(blobBytes), "CalculateExportMargin") {
		t.Fatalf("ReadRepoFile failed: err=%v", err)
	}
	fileBlob, err := svc.ReadFileBlob(ctx, repo.ID, "main", "pkg/pricing/calculator.go")
	if err != nil || fileBlob.Language != "go" || fileBlob.IsBinary || !strings.Contains(fileBlob.Content, "CalculateExportMargin") {
		t.Fatalf("ReadFileBlob failed: blob=%+v err=%v", fileBlob, err)
	}
	if _, err := svc.ReadFileBlob(ctx, repo.ID, "main", "../../etc/passwd"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal path, got %v", err)
	}
	logEntries, err := svc.RepoLog(ctx, repo.ID, "main", 5)
	if err != nil || len(logEntries) == 0 || logEntries[0].Commit != commit1 {
		t.Fatalf("RepoLog unexpected: %+v err=%v", logEntries, err)
	}
	grepMatches, err := svc.RepoGrep(ctx, repo.ID, "main", "CalculateExportMargin", 10)
	if err != nil || len(grepMatches) == 0 || grepMatches[0].Path != "pkg/pricing/calculator.go" {
		t.Fatalf("RepoGrep unexpected: %+v err=%v", grepMatches, err)
	}

	// 6. Commit 2: delete legacy.go, rename rename_old.go -> rename_new.go, modify calculator.go.
	if err := os.Remove(filepath.Join(srcRepoDir, "pkg", "deprecated", "legacy.go")); err != nil {
		t.Fatalf("remove legacy.go: %v", err)
	}
	if err := os.Rename(
		filepath.Join(srcRepoDir, "pkg", "rename_old.go"),
		filepath.Join(srcRepoDir, "pkg", "rename_new.go"),
	); err != nil {
		t.Fatalf("rename file: %v", err)
	}
	writeTestFile(t, srcRepoDir, "pkg/pricing/calculator.go", []byte(`package pricing

// CalculateExportMargin computes cross-border FOB export margin percentage.
func CalculateExportMargin(unitCost, sellingPrice float64) float64 {
	if sellingPrice <= 0 {
		return 0
	}
	return ((sellingPrice - unitCost) / sellingPrice) * 100.0
}

// ApplyTariffDiscount applies preferential trade agreement tariff discount.
func ApplyTariffDiscount(amount, discountPct float64) float64 {
	return amount * (1.0 - discountPct/100.0)
}
`))
	runLocalGit(t, srcRepoDir, "add", "-A")
	runLocalGit(t, srcRepoDir, "commit", "-m", "delete legacy, rename file, add ApplyTariffDiscount")
	commit2 := runLocalGit(t, srcRepoDir, "rev-parse", "HEAD")

	run2, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerWebhook})
	if err != nil {
		t.Fatalf("incremental SyncRepository failed: %v", err)
	}
	if run2.Status != SyncStatusSucceeded || run2.AfterSHA != commit2 || run2.Stats.Mode != "incremental" {
		t.Fatalf("expected incremental succeeded sync run at %s, got %+v", commit2, run2)
	}
	if run2.Stats.FilesDeleted < 2 {
		t.Fatalf("expected >= 2 deleted/renamed old paths purged, got %+v", run2.Stats)
	}

	// Assert 0 residual chunks for deleted legacy.go and old rename_old.go!
	var residualDeleted int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = 'ext:git-kb'
		  AND (source_uri LIKE '%legacy.go%' OR source_uri LIKE '%rename_old.go%')
	`, fx.spaceID).Scan(&residualDeleted); err != nil {
		t.Fatalf("query residual deleted chunks: %v", err)
	}
	if residualDeleted != 0 {
		t.Fatalf("expected 0 residual chunks for deleted/renamed paths, got %d", residualDeleted)
	}

	// Assert ApplyTariffDiscount & rename_new.go are indexed and searchable.
	tariffHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.spaceID},
		Query:           "ApplyTariffDiscount",
		SourceProviders: []string{SourceProvider},
	})
	if err != nil || len(tariffHits) == 0 || tariffHits[0].SourceRev != commit2 {
		t.Fatalf("expected ApplyTariffDiscount hit at %s, got %+v (err=%v)", commit2, tariffHits, err)
	}

	// 7. Issue mirroring into git_issues + polymorphic document_chunks.
	issues, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{
		{
			Number:           42,
			ExternalID:       "gh_issue_42",
			Title:            "Fix customs tariff rounding edge case",
			BodyMD:           "When tariff rate is 12.5%, ApplyTariffDiscount should round to 2 decimal places.",
			State:            IssueStateOpen,
			Labels:           []string{"bug", "pricing"},
			AssigneeExternal: "alice",
			AuthorExternal:   "bob",
			URL:              "https://github.com/fdbase/pricing-engine/issues/42",
			Meta:             json.RawMessage(`{"linked_pr": 43}`),
		},
	})
	if err != nil || len(issues) != 1 || issues[0].Number != 42 {
		t.Fatalf("UpsertIssues failed: issues=%+v err=%v", issues, err)
	}

	listedIssues, err := svc.ListIssues(ctx, repo.ID, ListIssuesFilter{State: IssueStateOpen})
	if err != nil || len(listedIssues) != 1 || listedIssues[0].Number != 42 {
		t.Fatalf("ListIssues unexpected: %+v err=%v", listedIssues, err)
	}

	expectedIssueURI := fmt.Sprintf("fdb://%s/ext:git-kb/issue/%s#42", fx.spaceSlug, repo.ID)
	issueHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.spaceID},
		Query:           "customs tariff rounding",
		SourceProviders: []string{SourceProvider},
		SourceKinds:     []string{SourceKindIssue},
	})
	if err != nil || len(issueHits) == 0 || issueHits[0].SourceURI != expectedIssueURI {
		t.Fatalf("expected issue hit at %s from unified kb search, got %+v (err=%v)", expectedIssueURI, issueHits, err)
	}

	if indexedEvents < 3 {
		t.Fatalf("expected >= 3 kb.source.indexed events emitted, got %d", indexedEvents)
	}

	// 8. UnbindRepository must cascade-delete all document_chunks, DB rows, and bare mirror dir.
	if err := svc.UnbindRepository(ctx, repo.ID); err != nil {
		t.Fatalf("UnbindRepository failed: %v", err)
	}

	var remainingChunks, remainingIssues, remainingRuns int
	_ = fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = 'ext:git-kb'
	`, fx.spaceID).Scan(&remainingChunks)
	_ = fx.pool.QueryRow(ctx, `SELECT COUNT(*) FROM git_issues WHERE repo_id = $1::uuid`, repo.ID).Scan(&remainingIssues)
	_ = fx.pool.QueryRow(ctx, `SELECT COUNT(*) FROM git_sync_runs WHERE repo_id = $1::uuid`, repo.ID).Scan(&remainingRuns)

	if remainingChunks != 0 || remainingIssues != 0 || remainingRuns != 0 {
		t.Fatalf("expected complete cascade cleanup on UnbindRepository, got chunks=%d issues=%d runs=%d",
			remainingChunks, remainingIssues, remainingRuns)
	}
	if _, err := os.Stat(mirrorDir); !os.IsNotExist(err) {
		t.Fatalf("expected bare mirror directory %s to be deleted on unbind", mirrorDir)
	}
}
