package devstudio

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPG17L2BuildSandboxHeadersRollbackAndTraversal(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	artifactsDir := t.TempDir()
	svc, err := NewService(ServiceConfig{
		Pool:         fx.pool,
		DirectPool:   fx.pool,
		Vault:        fx.vault,
		EventBus:     fx.bus,
		ArtifactsDir: artifactsDir,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	// Force builtin fallback path deterministically for this test.
	svc.esbuildLookup = func(string) (string, error) { return "", errors.New("esbuild not installed") }

	slug := "l2-app-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	app, err := svc.RegisterApp(ctx, RegisterAppInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    slug,
		Name:    "L2 Invoice Viewer",
		Kind:    AppKindStaticMicroapp,
	})
	if err != nil {
		t.Fatalf("RegisterApp failed: %v", err)
	}

	// 1. Build & publish v1.0.0.
	resV1, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:     app.ID,
		Version:   "v1.0.0",
		EntryHTML: `<!doctype html><html><head><title>V1</title></head><body><h1>Release V1</h1></body></html>`,
		ScriptJS:  `export const version = "v1.0.0"; console.log("boot v1");`,
		StylesCSS: `body { color: #111; }`,
		Assets: map[string]string{
			"assets/data.json":   `{"release":"v1.0.0"}`,
			"components/card.js": `export const card = "v1-card";`,
		},
		Notes: "initial L2 release",
	})
	if err != nil {
		t.Fatalf("BuildAndPublishL2 v1 failed: %v", err)
	}
	if resV1.AppID != app.ID || resV1.Slug != slug || resV1.Version != "v1.0.0" {
		t.Fatalf("unexpected v1 build identity: %+v", resV1)
	}
	if resV1.Builder != L2BuilderBuiltin {
		t.Fatalf("expected builder=%q, got %q", L2BuilderBuiltin, resV1.Builder)
	}
	if resV1.EntryURL != "/apps/"+slug+"/" {
		t.Fatalf("unexpected entry URL: %q", resV1.EntryURL)
	}
	if len(resV1.SHA256) != 64 || resV1.SizeBytes <= 0 || resV1.BuiltAt.IsZero() {
		t.Fatalf("unexpected build metadata: %+v", resV1)
	}
	wantFiles := []string{"app.js", "assets/data.json", "components/card.js", "index.html", "styles.css"}
	if !reflect.DeepEqual(resV1.Files, wantFiles) {
		t.Fatalf("unexpected built files: got %v, want %v", resV1.Files, wantFiles)
	}

	// 2. Resolve v1.0.0 assets & assert strict sandbox headers.
	htmlBytes, ct, headers, err := svc.ResolveAppAsset(ctx, slug, "")
	if err != nil {
		t.Fatalf("ResolveAppAsset root failed: %v", err)
	}
	if !strings.Contains(string(htmlBytes), "Release V1") ||
		!strings.Contains(string(htmlBytes), `./styles.css`) ||
		!strings.Contains(string(htmlBytes), `./app.js`) {
		t.Fatalf("unexpected assembled index.html: %s", string(htmlBytes))
	}
	if !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("expected text/html content type, got %q", ct)
	}
	assertSandboxHeaders(t, headers, "v1.0.0")

	jsBytes, jsCT, jsHeaders, err := svc.ResolveAppAsset(ctx, slug, "/app.js")
	if err != nil {
		t.Fatalf("ResolveAppAsset app.js failed: %v", err)
	}
	if !strings.Contains(string(jsBytes), `version = "v1.0.0"`) {
		t.Fatalf("unexpected app.js content: %s", string(jsBytes))
	}
	if !strings.HasPrefix(jsCT, "application/javascript") {
		t.Fatalf("expected application/javascript, got %q", jsCT)
	}
	assertSandboxHeaders(t, jsHeaders, "v1.0.0")

	jsonBytes, jsonCT, _, err := svc.ResolveAppAsset(ctx, slug, "assets/data.json")
	if err != nil {
		t.Fatalf("ResolveAppAsset assets/data.json failed: %v", err)
	}
	if string(jsonBytes) != `{"release":"v1.0.0"}` || !strings.HasPrefix(jsonCT, "application/json") {
		t.Fatalf("unexpected json asset: ct=%q body=%q", jsonCT, string(jsonBytes))
	}

	// 3. Re-publishing immutable v1.0.0 must fail with ErrReleaseExists.
	if _, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:     app.ID,
		Version:   "v1.0.0",
		EntryHTML: `<html><body>mutated</body></html>`,
	}); !errors.Is(err, ErrReleaseExists) {
		t.Fatalf("expected ErrReleaseExists for duplicate v1.0.0, got %v", err)
	}

	// 4. Build & publish v2.0.0 and verify active assets immediately switch to v2.0.0.
	resV2, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:     app.ID,
		Version:   "v2.0.0",
		EntryHTML: `<!doctype html><html><body><h1>Release V2</h1></body></html>`,
		ScriptJS:  `export const version = "v2.0.0";`,
		StylesCSS: `body { color: #2563eb; }`,
		Assets: map[string]string{
			"assets/data.json": `{"release":"v2.0.0"}`,
		},
	})
	if err != nil {
		t.Fatalf("BuildAndPublishL2 v2 failed: %v", err)
	}
	if resV2.SHA256 == resV1.SHA256 {
		t.Fatalf("expected distinct SHA256 for v2.0.0")
	}

	v2HTML, _, v2Headers, err := svc.ResolveAppAsset(ctx, slug, "index.html")
	if err != nil {
		t.Fatalf("ResolveAppAsset v2 index.html failed: %v", err)
	}
	if !strings.Contains(string(v2HTML), "Release V2") {
		t.Fatalf("expected v2 HTML, got: %s", string(v2HTML))
	}
	assertSandboxHeaders(t, v2Headers, "v2.0.0")

	// 5. 1-second atomic rollback back to v1.0.0 and confirm immediate content & header switch.
	start := time.Now()
	rolled, err := svc.RollbackRelease(ctx, app.ID, "v1.0.0")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("RollbackRelease to v1.0.0 failed: %v", err)
	}
	if elapsed > time.Second {
		t.Fatalf("rollback exceeded 1s SLA: %v", elapsed)
	}
	if rolled.ActiveReleaseVersion != "v1.0.0" {
		t.Fatalf("expected active_release_version=v1.0.0, got %q", rolled.ActiveReleaseVersion)
	}

	rolledHTML, _, rolledHeaders, err := svc.ResolveAppAsset(ctx, slug, "")
	if err != nil {
		t.Fatalf("ResolveAppAsset after rollback failed: %v", err)
	}
	if !strings.Contains(string(rolledHTML), "Release V1") {
		t.Fatalf("expected v1 HTML after rollback, got: %s", string(rolledHTML))
	}
	assertSandboxHeaders(t, rolledHeaders, "v1.0.0")

	// 6. Strict path traversal, hidden file, cross-version, and symlink escape blocking.
	traversalCases := []string{
		"../v2.0.0/index.html",
		"../../etc/passwd",
		"assets/../../v2.0.0/index.html",
		"/../v2.0.0/index.html",
		"//etc/passwd",
		`..\v2.0.0\index.html`,
		".env",
		"assets/.secret",
		"index.html\x00.txt",
	}
	for _, badPath := range traversalCases {
		if _, _, _, err := svc.ResolveAppAsset(ctx, slug, badPath); !errors.Is(err, ErrInvalidInput) && !errors.Is(err, ErrNotFound) {
			t.Errorf("expected ErrInvalidInput/ErrNotFound for traversal %q, got %v", badPath, err)
		}
	}

	// Symlink escape inside v1.0.0 pointing to v2.0.0 must be blocked.
	v1Dir := filepath.Join(artifactsDir, slug, "v1.0.0")
	v2Index := filepath.Join(artifactsDir, slug, "v2.0.0", "index.html")
	linkPath := filepath.Join(v1Dir, "escape.html")
	if err := os.Symlink(v2Index, linkPath); err != nil {
		t.Fatalf("create test symlink: %v", err)
	}
	if _, _, _, err := svc.ResolveAppAsset(ctx, slug, "escape.html"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for symlink escaping active version dir, got %v", err)
	}

	// Missing asset returns ErrNotFound.
	if _, _, _, err := svc.ResolveAppAsset(ctx, slug, "missing.js"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing asset, got %v", err)
	}

	// Verify LogHub recorded structured L2 build logs.
	logs, err := svc.GetAppLogs(ctx, slug, 50)
	if err != nil {
		t.Fatalf("GetAppLogs failed: %v", err)
	}
	if len(logs) < 4 {
		t.Fatalf("expected L2 build logs in LogHub, got %d", len(logs))
	}
}

func TestPG17L2BuildSecurityGuardrails(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	svc, err := NewService(ServiceConfig{
		Pool:         fx.pool,
		DirectPool:   fx.pool,
		Vault:        fx.vault,
		EventBus:     fx.bus,
		ArtifactsDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	svc.esbuildLookup = func(string) (string, error) { return "", errors.New("no esbuild") }

	slug := "l2-sec-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	app, err := svc.RegisterApp(ctx, RegisterAppInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    slug,
		Name:    "L2 Security Test",
		Kind:    AppKindStaticMicroapp,
	})
	if err != nil {
		t.Fatalf("RegisterApp failed: %v", err)
	}

	// 1. Oversized single file (> 5 MiB) rejected.
	oversized := strings.Repeat("a", MaxL2FileBytes+1)
	if _, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:     app.ID,
		Version:   "v1.0.0",
		EntryHTML: "<html><body>ok</body></html>",
		ScriptJS:  oversized,
	}); !errors.Is(err, ErrInvalidInput) || !errors.Is(err, ErrUnsafeArtifact) {
		t.Fatalf("expected ErrInvalidInput+ErrUnsafeArtifact for oversized script, got %v", err)
	}

	// 2. Oversized total bundle (> 5 MiB across multiple assets) rejected.
	chunk := strings.Repeat("b", 2*1024*1024)
	if _, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:     app.ID,
		Version:   "v1.0.1",
		EntryHTML: "<html><body>ok</body></html>",
		Assets: map[string]string{
			"a.txt": chunk,
			"b.txt": chunk,
			"c.txt": chunk,
		},
	}); !errors.Is(err, ErrInvalidInput) || !errors.Is(err, ErrUnsafeArtifact) {
		t.Fatalf("expected ErrInvalidInput+ErrUnsafeArtifact for oversized total bundle, got %v", err)
	}

	// 3. Disallowed filenames (traversal, absolute, hidden, executable extensions).
	badAssets := []string{
		"../outside.js",
		"/etc/passwd",
		".env",
		"assets/.git/config",
		"payload.sh",
		"dropper.exe",
		"shell.php",
		"runner.py",
		`win\path.js`,
	}
	for i, badName := range badAssets {
		_, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
			AppID:     app.ID,
			Version:   "v1.1." + string(rune('0'+i)),
			EntryHTML: "<html><body>ok</body></html>",
			Assets:    map[string]string{badName: "x"},
		})
		if !errors.Is(err, ErrInvalidInput) || !errors.Is(err, ErrUnsafeArtifact) {
			t.Errorf("asset %q: expected ErrInvalidInput+ErrUnsafeArtifact, got %v", badName, err)
		}
	}

	// 4. Undeclared external CDN <script src="http..."> injection blocked.
	cdnPayloads := []string{
		`<html><body><script src="https://cdn.evil.example/app.js"></script></body></html>`,
		`<html><body><script type="module" src='http://cdn.evil.example/mod.js'></script></body></html>`,
		`<html><body><SCRIPT SRC="//cdn.evil.example/proto.js"></SCRIPT></body></html>`,
	}
	for i, html := range cdnPayloads {
		_, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
			AppID:     app.ID,
			Version:   "v1.2." + string(rune('0'+i)),
			EntryHTML: html,
		})
		if !errors.Is(err, ErrInvalidInput) || !errors.Is(err, ErrUnsafeArtifact) {
			t.Errorf("cdn payload[%d]: expected ErrInvalidInput+ErrUnsafeArtifact, got %v", i, err)
		}
	}

	// External script inside secondary HTML asset must also be blocked.
	if _, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:     app.ID,
		Version:   "v1.3.0",
		EntryHTML: "<html><body>safe</body></html>",
		Assets: map[string]string{
			"sub/page.html": `<script src="https://unpkg.com/malicious"></script>`,
		},
	}); !errors.Is(err, ErrInvalidInput) || !errors.Is(err, ErrUnsafeArtifact) {
		t.Fatalf("expected external script in HTML asset to be blocked, got %v", err)
	}

	// Verify LogHub captured security error logs.
	logs := svc.LogHub().History(app.ID, 50)
	foundSecErr := false
	for _, entry := range logs {
		if entry.Stage == "l2_security" && entry.Level == "error" {
			foundSecErr = true
			break
		}
	}
	if !foundSecErr {
		t.Fatalf("expected l2_security error log entry in LogHub, got %+v", logs)
	}
}

func TestPG17L2EsbuildPathAndBuiltinDeterminism(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// Create a lightweight mock esbuild CLI executable to test the esbuild detection & execution path.
	binDir := t.TempDir()
	fakeEsbuild := filepath.Join(binDir, "esbuild")
	script := `#!/bin/sh
OUT=""
for arg in "$@"; do
  case "$arg" in
    --outfile=*) OUT="${arg#--outfile=}" ;;
  esac
done
if [ -z "$OUT" ]; then
  echo "missing --outfile" >&2
  exit 1
fi
printf '/* esbuild-bundled-esm */\nexport const ok = true;\n' > "$OUT"
`
	if err := os.WriteFile(fakeEsbuild, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake esbuild: %v", err)
	}

	svc, err := NewService(ServiceConfig{
		Pool:         fx.pool,
		DirectPool:   fx.pool,
		Vault:        fx.vault,
		EventBus:     fx.bus,
		ArtifactsDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	svc.esbuildLookup = func(string) (string, error) { return fakeEsbuild, nil }

	slug := "l2-esb-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	app, err := svc.RegisterApp(ctx, RegisterAppInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    slug,
		Name:    "Esbuild Test App",
		Kind:    AppKindStaticMicroapp,
	})
	if err != nil {
		t.Fatalf("RegisterApp failed: %v", err)
	}

	res, err := svc.BuildAndPublishL2(ctx, L2BuildInput{
		AppID:    app.ID,
		Version:  "v1.0.0",
		ScriptJS: `const answer: number = 42; export default answer;`,
	})
	if err != nil {
		t.Fatalf("BuildAndPublishL2 with esbuild failed: %v", err)
	}
	if res.Builder != L2BuilderEsbuild {
		t.Fatalf("expected builder=%q, got %q", L2BuilderEsbuild, res.Builder)
	}

	jsBytes, _, headers, err := svc.ResolveAppAsset(ctx, slug, "app.js")
	if err != nil {
		t.Fatalf("ResolveAppAsset app.js failed: %v", err)
	}
	if !strings.Contains(string(jsBytes), "esbuild-bundled-esm") {
		t.Fatalf("expected esbuild output, got %q", string(jsBytes))
	}
	assertSandboxHeaders(t, headers, "v1.0.0")

	// Verify deterministic SHA256 for builtin bundler across two independent builds.
	svc.esbuildLookup = func(string) (string, error) { return "", errors.New("disabled") }
	slugA := "l2-det-a-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
	slugB := "l2-det-b-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
	appA, err := svc.RegisterApp(ctx, RegisterAppInput{OrgID: fx.orgID, Slug: slugA, Name: "Det", Kind: AppKindStaticMicroapp})
	if err != nil {
		t.Fatalf("register appA: %v", err)
	}
	appB, err := svc.RegisterApp(ctx, RegisterAppInput{OrgID: fx.orgID, Slug: slugB, Name: "Det", Kind: AppKindStaticMicroapp})
	if err != nil {
		t.Fatalf("register appB: %v", err)
	}

	inA := L2BuildInput{AppID: appA.ID, Version: "v1.0.0", EntryHTML: "<h1>Same</h1>", ScriptJS: "export const x = 1;", StylesCSS: "h1{color:red}"}
	inB := inA
	inB.AppID = appB.ID

	resA, err := svc.BuildAndPublishL2(ctx, inA)
	if err != nil {
		t.Fatalf("build appA: %v", err)
	}
	resB, err := svc.BuildAndPublishL2(ctx, inB)
	if err != nil {
		t.Fatalf("build appB: %v", err)
	}
	if resA.SHA256 != resB.SHA256 || resA.SizeBytes != resB.SizeBytes {
		t.Fatalf("expected deterministic builtin hash/size, got A=(%s,%d) B=(%s,%d)", resA.SHA256, resA.SizeBytes, resB.SHA256, resB.SizeBytes)
	}
}

func TestL2SandboxCSPDirectives(t *testing.T) {
	for _, want := range []string{
		"connect-src 'none'",
		"form-action 'none'",
		"object-src 'none'",
		"base-uri 'self'",
		"frame-ancestors 'self'",
		"sandbox allow-scripts allow-forms",
	} {
		if !strings.Contains(L2SandboxCSP, want) {
			t.Errorf("L2SandboxCSP missing required directive %q: %q", want, L2SandboxCSP)
		}
	}
	for _, forbidden := range []string{
		"allow-same-origin",
		"allow-top-navigation",
	} {
		if strings.Contains(L2SandboxCSP, forbidden) {
			t.Errorf("L2SandboxCSP must never include %q: %q", forbidden, L2SandboxCSP)
		}
	}
}

func assertSandboxHeaders(t *testing.T, headers map[string]string, wantVersion string) {
	t.Helper()
	if headers["Content-Security-Policy"] != L2SandboxCSP {
		t.Fatalf("unexpected CSP header:\n got: %q\nwant: %q", headers["Content-Security-Policy"], L2SandboxCSP)
	}
	if !strings.Contains(headers["Content-Security-Policy"], "form-action 'none'") {
		t.Fatalf("CSP header must enforce form-action 'none', got %q", headers["Content-Security-Policy"])
	}
	if headers["X-Content-Type-Options"] != "nosniff" {
		t.Fatalf("expected X-Content-Type-Options=nosniff, got %q", headers["X-Content-Type-Options"])
	}
	if headers["Referrer-Policy"] != "no-referrer" {
		t.Fatalf("expected Referrer-Policy=no-referrer, got %q", headers["Referrer-Policy"])
	}
	if headers["X-FDBase-App-Version"] != wantVersion {
		t.Fatalf("expected X-FDBase-App-Version=%q, got %q", wantVersion, headers["X-FDBase-App-Version"])
	}
}
