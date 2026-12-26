package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extconformance"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func printExtUsage(w io.Writer) {
	fmt.Fprintln(w, `fdbase ext - Unified FDBase Extension Developer & Supply-Chain CLI

Usage:
  fdbase ext <subcommand> [arguments] [flags]

Subcommands:
  list [--json|--table]
      List registered extensions and health from FDBase gateway
  install <slug> [--no-auto-start] [--json|--table]
      Install a plugin from the configured extension registry
  uninstall <slug> [--json|--table]
      Uninstall a plugin from the FDBase gateway
  init <slug> [--dir <path>] [--kind connector|channel|app|wasm] [--display-name <name>] [--json]
      Scaffold a Gold-ready FDBase v2 extension directory
  dev <dir> [--listen 127.0.0.1:8787] [--socket <uds>] [--role member] [--cmd <bin>] [--watch] [--json]
      Zero-PG, zero-Docker embedded Wire v2 UDS/WS mock host (KV, temp CAS, RBAC toggle, netsec sim, /apps proxy, <300ms reload)
  conformance <manifest.json|dir|file.fdbpkg> [--pubkey <path|b64>] [--require-signature] [--os <os>] [--arch <arch>] [--json]
      Run unified pkg/extconformance checks against a manifest, plugin directory, or .fdbpkg archive
  keygen [--out-priv <path>] [--out-pub <path>] [--tuf-root <path>] [--revocations <path>] [--role tier2-official] [--json]
      Generate Ed25519 signing keys and optional offline TUF-Lite root.json / revocations.json
  pack <dir> --out <file.fdbpkg> [--os <os>] [--arch <arch>] [--entrypoint <rel>] [--sign-key <priv>] [--role <role>] [--require-signature] [--json]
      Build a deterministic PAX .fdbpkg with package.json {os,arch,entrypoint}, flat checksums.json, and Ed25519 signature
  sign <file.fdbpkg> --sign-key <priv> [--out <file.fdbpkg>] [--role <role>] [--json]
      Deterministically sign/re-sign an existing .fdbpkg archive with Ed25519
  verify <file.fdbpkg> [--pubkey <path|b64>] [--tuf-root <path>] [--cold-root-pub <path|b64>] [--revocations <path>] [--require-signature] [--os <os>] [--arch <arch>] [--json]
      Offline verify .fdbpkg archive safety, checksums.json, package.json, and Ed25519 / TUF-Lite trust chain
  registry-sync <dir> [--pkg <file.fdbpkg>] [--oci <ref>] [--out <entry.json>] [--json]
      Validate plugin metadata + artifacts and generate a canonical fdbase-registry entry JSON`)
}

func dispatchExtSubcommand(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		printExtUsage(env.stderr)
		return ExitBadArgs
	}
	switch args[0] {
	case "help", "-h", "--help":
		printExtUsage(env.stdout)
		return ExitOK
	case "list":
		return cmdExtList(ctx, env, opts, args[1:])
	case "install":
		return cmdExtInstall(ctx, env, opts, args[1:])
	case "uninstall":
		return cmdExtUninstall(ctx, env, opts, args[1:])
	case "init":
		return cmdExtInit(env, opts, args[1:])
	case "dev":
		return cmdExtDev(ctx, env, opts, args[1:])
	case "conformance":
		return cmdExtConformance(env, opts, args[1:])
	case "keygen":
		return cmdExtKeygen(env, opts, args[1:])
	case "pack":
		return cmdExtPack(env, opts, args[1:])
	case "sign":
		return cmdExtSign(env, opts, args[1:])
	case "verify":
		return cmdExtVerify(env, opts, args[1:])
	case "registry-sync":
		return cmdExtRegistrySync(env, opts, args[1:])
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown ext subcommand: %s", args[0]))
		printExtUsage(env.stderr)
		return ExitBadArgs
	}
}

func cmdExtList(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext list", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, opts.gatewayURL+"/api/v1/extensions", nil, renderExtensionsTable)
}

func cmdExtInit(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext init", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	dirFlag := fs.String("dir", "", "Target directory (default ./<slug>)")
	kindFlag := fs.String("kind", "connector", "Plugin kind: connector|channel|app|wasm")
	nameFlag := fs.String("display-name", "", "Human-readable display name")
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) < 1 {
		writeErrJSON(env.stderr, "usage: fdbase ext init <slug> [--dir <path>] [--kind connector|channel|app|wasm] [--display-name <name>] [--json]")
		return ExitBadArgs
	}
	slug := strings.TrimSpace(pos[0])
	if slug == "" || strings.Contains(slug, "_") || strings.Contains(slug, "--") || strings.HasPrefix(slug, "-") || strings.HasSuffix(slug, "-") {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid plugin slug %q: use lowercase kebab-case", slug))
		return ExitBadArgs
	}
	targetDir := strings.TrimSpace(*dirFlag)
	if targetDir == "" {
		targetDir = slug
	}
	if err := ensureEmptyOrNewDir(targetDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	displayName := strings.TrimSpace(*nameFlag)
	if displayName == "" {
		displayName = titleizeFitoutSlug(slug)
	}
	kind := strings.ToLower(strings.TrimSpace(*kindFlag))
	files := buildExtScaffoldFiles(slug, displayName, kind)
	rels := make([]string, 0, len(files))
	for rel := range files {
		rels = append(rels, rel)
	}
	sort.Strings(rels)
	for _, rel := range rels {
		full := filepath.Join(targetDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
		if err := os.WriteFile(full, files[rel], 0o644); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
	}
	res := map[string]any{
		"slug":  slug,
		"kind":  kind,
		"dir":   targetDir,
		"files": rels,
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	fmt.Fprintf(env.stdout, "Initialized FDBase extension %q (%s) in %s (%d files)\n", slug, kind, targetDir, len(rels))
	fmt.Fprintf(env.stdout, "Next: fdbase ext conformance %s && fdbase ext dev %s\n", targetDir, targetDir)
	return ExitOK
}

func buildExtScaffoldFiles(slug, displayName, kind string) map[string][]byte {
	provides := []string{"ext:" + slug}
	var uiSlots []map[string]any
	var storage map[string]any
	switch kind {
	case "channel":
		provides = append(provides, "channel:"+strings.TrimPrefix(slug, "channel-"))
	case "app":
		provides = append(provides, "cap.wire.ontology_provider/v1")
		storage = map[string]any{
			"pgIsolation":   "app_schema",
			"schemaName":    "app_" + strings.ReplaceAll(slug, "-", "_"),
			"migrationsDir": "migrations",
		}
		uiSlots = []map[string]any{{
			"id":         slug + "-nav",
			"slot":       "nav.workspace",
			"renderMode": "tone_ir",
			"path":       "/" + slug,
			"title":      map[string]string{"en": displayName, "zh-CN": displayName},
			"props": map[string]any{
				"nav_key":          slug,
				"tone_ir_endpoint": "/api/v1/ext/routes/" + slug + "/mobile/summary",
				"mobile_fallback":  "tone_ir_compact",
			},
		}}
	default:
		provides = append(provides, extsdk.CapKBConnectorV1)
	}

	manifest := map[string]any{
		"schemaVersion": extsdk.SchemaVersionV2,
		"id":            "fdbase." + slug,
		"slug":          slug,
		"version":       "0.1.0",
		"name": map[string]string{
			"en":    displayName,
			"zh-CN": displayName,
		},
		"description": map[string]string{
			"en":    displayName + " extension for FDBase.",
			"zh-CN": displayName + " FDBase 扩展插件。",
		},
		"license": "Apache-2.0",
		"runtime": map[string]any{
			"tier":        "sidecar",
			"transport":   "unix_socket",
			"healthcheck": "/healthz",
		},
		"provides":       provides,
		"declaredScopes": []string{"cas:write"},
		"permissions": map[string]any{
			"requiredRole":  "member",
			"scopes":        []string{"kb:read"},
			"egressDomains": []string{"api.example.com"},
		},
		"resources": map[string]any{
			"cpuMillis":      500,
			"memoryMiB":      64,
			"maxPids":        32,
			"idleTimeoutSec": 300,
		},
		"configSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"api_token": map[string]any{
					"type":     "string",
					"title":    "API Token",
					"x-secret": true,
				},
			},
		},
	}
	if storage != nil {
		manifest["storage"] = storage
	}
	if len(uiSlots) > 0 {
		manifest["uiSlots"] = uiSlots
	}
	manifestBytes, _ := json.MarshalIndent(manifest, "", "  ")
	manifestBytes = append(manifestBytes, '\n')

	iconSVG := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48">
  <rect width="48" height="48" rx="11" fill="#18181B"/>
  <circle cx="24" cy="24" r="10" fill="#F4F4F5"/>
</svg>
`
	readmeEN := fmt.Sprintf("# %s\n\n%s extension for FDBase.\n\n## Capabilities\n- Wire v2 UDS/WS out-of-process sidecar\n\n## Configuration\n1. Configure `api_token` in FDBase Settings -> Extensions.\n", displayName, displayName)
	readmeZH := fmt.Sprintf("# %s\n\nFDBase %s 扩展插件。\n\n## 能做什么\n- 基于 Wire v2 隔离进程运行\n\n## 怎么启用与配置\n1. 在 FDBase 设置 -> 扩展中配置 `api_token`。\n", displayName, displayName)
	mainGo := fmt.Sprintf(`package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	client := wireclient.New(wireclient.Config{
		Slug:       %q,
		Version:    "0.1.0",
		SocketPath: os.Getenv("FDBASE_WIRE_SOCKET"),
		Endpoint:   os.Getenv("FDBASE_WIRE_ENDPOINT"),
		Token:      os.Getenv("FDBASE_PLUGIN_TOKEN"),
	})
	if err := client.RunWithReconnect(ctx); err != nil {
		log.Fatalf("%s exited: %%v", err)
	}
}
`, slug, slug)

	out := map[string][]byte{
		"fdbase-extension.json": manifestBytes,
		"icon.svg":              []byte(iconSVG),
		"README.md":             []byte(readmeEN),
		"README.zh-CN.md":       []byte(readmeZH),
		"main.go":               []byte(mainGo),
	}
	if kind == "app" {
		schema := "app_" + strings.ReplaceAll(slug, "-", "_")
		mig := fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s;

CREATE TABLE IF NOT EXISTS %s.items (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	space_id TEXT NOT NULL,
	title TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE %s.items ENABLE ROW LEVEL SECURITY;
ALTER TABLE %s.items FORCE ROW LEVEL SECURITY;
CREATE POLICY items_tenant_rls ON %s.items
	USING (org_id = current_setting('fdbase.org_id', true) AND space_id = current_setting('fdbase.space_id', true));
`, schema, schema, schema, schema, schema)
		out["migrations/0001_init.sql"] = []byte(mig)
	}
	return out
}

func cmdExtConformance(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext conformance", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pubKeyFlag := fs.String("pubkey", "", "Ed25519 public key file path or base64 (for .fdbpkg)")
	requireSig := fs.Bool("require-signature", false, "Require valid Ed25519 signature (for .fdbpkg)")
	targetOS := fs.String("os", "", "Optional target OS assertion for .fdbpkg")
	targetArch := fs.String("arch", "", "Optional target Arch assertion for .fdbpkg")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) < 1 {
		writeErrJSON(env.stderr, "usage: fdbase ext conformance <manifest.json|dir|file.fdbpkg> [--json]")
		return ExitBadArgs
	}
	target := pos[0]
	info, err := os.Stat(target)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("stat %q: %v", target, err))
		return ExitBadArgs
	}

	var rep *extconformance.Report
	switch {
	case info.IsDir():
		rep = extconformance.ValidatePluginDir(target)
	case strings.HasSuffix(strings.ToLower(target), ".fdbpkg"):
		var trusted []ed25519.PublicKey
		if pk := strings.TrimSpace(*pubKeyFlag); pk != "" {
			pub, pErr := loadEd25519PublicKey(pk)
			if pErr != nil {
				writeErrJSON(env.stderr, pErr.Error())
				return ExitBadArgs
			}
			trusted = append(trusted, pub)
		}
		verRep, _ := extconformance.VerifyPackageFile(target, extconformance.VerifyPackageOptions{
			TrustedPublicKeys: trusted,
			RequireSignature:  *requireSig,
			TargetOS:          *targetOS,
			TargetArch:        *targetArch,
		})
		if verRep != nil {
			rep = verRep.Report
		} else {
			writeErrJSON(env.stderr, "failed to verify package")
			return ExitServerError
		}
	default:
		data, rErr := os.ReadFile(target)
		if rErr != nil {
			writeErrJSON(env.stderr, rErr.Error())
			return ExitBadArgs
		}
		rep = extconformance.ValidateManifestBytes(target, data)
	}

	exitCode := ExitOK
	if !rep.Passed {
		exitCode = ExitServerError
	}
	if opts.format == "json" {
		return emitJSON(env, rep, exitCode)
	}
	fmt.Fprintf(env.stdout, "Conformance (%s) [%s]: passed=%v (%d/%d passed, %d failed, %d warned)\n",
		rep.Suite, rep.Certification, rep.Passed, rep.Summary.Passed, rep.Summary.Total, rep.Summary.Failed, rep.Summary.Warned)
	for _, ch := range rep.Checks {
		fmt.Fprintf(env.stdout, "  [%s] %s: %s\n", strings.ToUpper(string(ch.Status)), ch.ID, ch.Detail)
	}
	return exitCode
}

func cmdExtKeygen(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext keygen", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	outPriv := fs.String("out-priv", "", "Optional output path for base64 Ed25519 private key (0600)")
	outPub := fs.String("out-pub", "", "Optional output path for base64 Ed25519 public key (0644)")
	tufRootPath := fs.String("tuf-root", "", "Optional output path for signed TUF-Lite root.json")
	revPath := fs.String("revocations", "", "Optional output path for empty TUF-Lite revocations.json")
	role := fs.String("role", extconformance.TUFRoleTier2Official, "TUF-Lite key role")

	if _, err := parseInterspersedFlags(fs, args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	kid := extconformance.KeyIDFromPublicKey(pub)
	pubB64 := base64.StdEncoding.EncodeToString(pub)
	privB64 := base64.StdEncoding.EncodeToString(priv)

	if p := strings.TrimSpace(*outPriv); p != "" {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
		if err := os.WriteFile(p, []byte(privB64+"\n"), 0o600); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
	}
	if p := strings.TrimSpace(*outPub); p != "" {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
		if err := os.WriteFile(p, []byte(pubB64+"\n"), 0o644); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
	}
	if p := strings.TrimSpace(*tufRootPath); p != "" {
		root := &extconformance.TUFTrustRoot{
			SchemaVersion: "fdbase.tuf-root/v1",
			Version:       1,
			GeneratedAt:   time.Now().UTC().Format(time.RFC3339),
			ExpiresAt:     time.Now().UTC().AddDate(1, 0, 0).Format(time.RFC3339),
			Keys: []extconformance.TUFKeyEntry{{
				KeyID:        kid,
				PublicKeyB64: pubB64,
				Role:         strings.TrimSpace(*role),
			}},
		}
		if err := root.SignRoot(priv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
		b, _ := json.MarshalIndent(root, "", "  ")
		b = append(b, '\n')
		if err := os.WriteFile(p, b, 0o644); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
	}
	if p := strings.TrimSpace(*revPath); p != "" {
		rev := &extconformance.TUFRevocations{
			SchemaVersion: "fdbase.tuf-revocations/v1",
			Version:       1,
			UpdatedAt:     time.Now().UTC().Format(time.RFC3339),
		}
		b, _ := json.MarshalIndent(rev, "", "  ")
		b = append(b, '\n')
		if err := os.WriteFile(p, b, 0o644); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
	}

	res := map[string]any{
		"key_id":         kid,
		"public_key_b64": pubB64,
		"role":           strings.TrimSpace(*role),
	}
	if strings.TrimSpace(*outPriv) == "" {
		res["private_key_b64"] = privB64
	} else {
		res["private_key_path"] = strings.TrimSpace(*outPriv)
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	fmt.Fprintf(env.stdout, "Generated Ed25519 key pair (key_id=%s)\n  Public: %s\n", kid, pubB64)
	return ExitOK
}

func cmdExtPack(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext pack", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	outFile := fs.String("out", "", "Output .fdbpkg path")
	osFlag := fs.String("os", runtime.GOOS, "Target OS for package.json")
	archFlag := fs.String("arch", runtime.GOARCH, "Target Arch for package.json")
	entryFlag := fs.String("entrypoint", "", "Relative entrypoint path inside archive (required for Tier 2 sidecar)")
	signKeyFlag := fs.String("sign-key", "", "Ed25519 private key file path or base64")
	roleFlag := fs.String("role", extconformance.TUFRoleTier2Official, "Signature TUF-Lite role")
	reqSig := fs.Bool("require-signature", false, "Fail closed if signing key is missing")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) < 1 || strings.TrimSpace(*outFile) == "" {
		writeErrJSON(env.stderr, "usage: fdbase ext pack <dir> --out <file.fdbpkg> [--os <os>] [--arch <arch>] [--entrypoint <rel>] [--sign-key <priv>] [--require-signature]")
		return ExitBadArgs
	}

	var priv ed25519.PrivateKey
	if sk := strings.TrimSpace(*signKeyFlag); sk != "" {
		priv, err = loadEd25519PrivateKey(sk)
		if err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
	} else if envKey := strings.TrimSpace(env.getenv("FDBASE_SIGNING_PRIVATE_KEY_B64")); envKey != "" {
		priv, err = extconformance.ParsePrivateKeyBase64(envKey)
		if err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
	}

	var buf bytes.Buffer
	res, err := extconformance.PackDir(pos[0], &buf, extconformance.PackOptions{
		OS:               *osFlag,
		Arch:             *archFlag,
		Entrypoint:       *entryFlag,
		PrivateKey:       priv,
		Role:             *roleFlag,
		RequireSignature: *reqSig,
	})
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	if err := os.MkdirAll(filepath.Dir(*outFile), 0o755); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	if err := os.WriteFile(*outFile, buf.Bytes(), 0o644); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	fmt.Fprintf(env.stdout, "Packed %s (%d files, signed=%v, sha256=%s)\n", *outFile, res.FileCount, res.Signed, res.SHA256)
	return ExitOK
}

func cmdExtSign(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext sign", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	outFile := fs.String("out", "", "Output signed .fdbpkg path (defaults to in-place atomic replace)")
	signKeyFlag := fs.String("sign-key", "", "Ed25519 private key file path or base64")
	roleFlag := fs.String("role", extconformance.TUFRoleTier2Official, "TUF-Lite signing role")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) < 1 {
		writeErrJSON(env.stderr, "usage: fdbase ext sign <file.fdbpkg> --sign-key <priv> [--out <file.fdbpkg>] [--json]")
		return ExitBadArgs
	}

	var priv ed25519.PrivateKey
	if sk := strings.TrimSpace(*signKeyFlag); sk != "" {
		priv, err = loadEd25519PrivateKey(sk)
	} else if envKey := strings.TrimSpace(env.getenv("FDBASE_SIGNING_PRIVATE_KEY_B64")); envKey != "" {
		priv, err = extconformance.ParsePrivateKeyBase64(envKey)
	} else {
		err = errors.New("signing key required via --sign-key or FDBASE_SIGNING_PRIVATE_KEY_B64")
	}
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	inData, err := os.ReadFile(pos[0])
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	var outBuf bytes.Buffer
	res, err := extconformance.SignArchive(bytes.NewReader(inData), &outBuf, priv, "", *roleFlag, time.Unix(0, 0).UTC())
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	dest := strings.TrimSpace(*outFile)
	if dest == "" {
		dest = pos[0]
	}
	if err := os.WriteFile(dest, outBuf.Bytes(), 0o644); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	fmt.Fprintf(env.stdout, "Signed %s (key_id=%s, sha256=%s)\n", dest, res.KeyID, res.SHA256)
	return ExitOK
}

func cmdExtVerify(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext verify", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pubKeyFlag := fs.String("pubkey", "", "Trusted Ed25519 public key file path or base64")
	tufRootPath := fs.String("tuf-root", "", "Optional TUF-Lite root.json path")
	coldRootPub := fs.String("cold-root-pub", "", "Optional cold root Ed25519 public key file path or base64")
	revPath := fs.String("revocations", "", "Optional TUF-Lite revocations.json path")
	reqSig := fs.Bool("require-signature", false, "Require valid Ed25519 signature")
	targetOS := fs.String("os", "", "Optional target OS")
	targetArch := fs.String("arch", "", "Optional target Arch")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) < 1 {
		writeErrJSON(env.stderr, "usage: fdbase ext verify <file.fdbpkg> [--pubkey <path|b64>] [--tuf-root <path>] [--require-signature]")
		return ExitBadArgs
	}

	vOpts := extconformance.VerifyPackageOptions{
		RequireSignature: *reqSig,
		TargetOS:         *targetOS,
		TargetArch:       *targetArch,
	}
	if pk := strings.TrimSpace(*pubKeyFlag); pk != "" {
		pub, pErr := loadEd25519PublicKey(pk)
		if pErr != nil {
			writeErrJSON(env.stderr, pErr.Error())
			return ExitBadArgs
		}
		vOpts.TrustedPublicKeys = append(vOpts.TrustedPublicKeys, pub)
	}
	if cp := strings.TrimSpace(*coldRootPub); cp != "" {
		pub, pErr := loadEd25519PublicKey(cp)
		if pErr != nil {
			writeErrJSON(env.stderr, pErr.Error())
			return ExitBadArgs
		}
		vOpts.ColdRootKeys = append(vOpts.ColdRootKeys, pub)
	}
	if rp := strings.TrimSpace(*tufRootPath); rp != "" {
		b, rErr := os.ReadFile(rp)
		if rErr != nil {
			writeErrJSON(env.stderr, rErr.Error())
			return ExitBadArgs
		}
		var root extconformance.TUFTrustRoot
		if uErr := json.Unmarshal(b, &root); uErr != nil {
			writeErrJSON(env.stderr, uErr.Error())
			return ExitBadArgs
		}
		vOpts.TUFRoot = &root
	}
	if rvp := strings.TrimSpace(*revPath); rvp != "" {
		b, rErr := os.ReadFile(rvp)
		if rErr != nil {
			writeErrJSON(env.stderr, rErr.Error())
			return ExitBadArgs
		}
		var rev extconformance.TUFRevocations
		if uErr := json.Unmarshal(b, &rev); uErr != nil {
			writeErrJSON(env.stderr, uErr.Error())
			return ExitBadArgs
		}
		vOpts.Revocations = &rev
	}

	verRep, vErr := extconformance.VerifyPackageFile(pos[0], vOpts)
	exitCode := ExitOK
	if vErr != nil || verRep == nil || !verRep.Report.Passed {
		exitCode = ExitServerError
	}
	if opts.format == "json" {
		if verRep != nil {
			return emitJSON(env, verRep, exitCode)
		}
		writeErrJSON(env.stderr, vErr.Error())
		return exitCode
	}
	if verRep != nil {
		fmt.Fprintf(env.stdout, "Verified %s: passed=%v signed=%v sha256=%s\n", pos[0], verRep.Report.Passed, verRep.SignatureVerified, verRep.ArchiveSHA256)
	} else {
		fmt.Fprintf(env.stderr, "Verification failed: %v\n", vErr)
	}
	return exitCode
}

func cmdExtRegistrySync(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext registry-sync", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pkgPath := fs.String("pkg", "", "Optional .fdbpkg path to compute sha256 and size_bytes")
	ociRef := fs.String("oci", "", "Optional OCI image reference (e.g. ghcr.io/fdbase/ext-pm:0.15.0@sha256:...)")
	outPath := fs.String("out", "", "Optional output path to write registry entry JSON")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) < 1 {
		writeErrJSON(env.stderr, "usage: fdbase ext registry-sync <dir> [--pkg <file.fdbpkg>] [--oci <ref>] [--out <entry.json>] [--json]")
		return ExitBadArgs
	}
	dir := pos[0]
	rep := extconformance.ValidatePluginDir(dir)
	if !rep.Passed {
		if opts.format == "json" {
			return emitJSON(env, rep, ExitServerError)
		}
		writeErrJSON(env.stderr, fmt.Sprintf("plugin directory %q failed conformance checks", dir))
		return ExitServerError
	}
	rawManifest, err := os.ReadFile(filepath.Join(dir, "fdbase-extension.json"))
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	m, err := extsdk.ParseManifestV2(rawManifest)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	artifacts := map[string]any{}
	if pp := strings.TrimSpace(*pkgPath); pp != "" {
		b, rErr := os.ReadFile(pp)
		if rErr != nil {
			writeErrJSON(env.stderr, rErr.Error())
			return ExitBadArgs
		}
		sum := sha256.Sum256(b)
		artifacts["fdbpkg"] = map[string]any{
			"filename":   filepath.Base(pp),
			"sha256":     hex.EncodeToString(sum[:]),
			"size_bytes": len(b),
		}
	}
	if oci := strings.TrimSpace(*ociRef); oci != "" {
		artifacts["oci"] = oci
	}

	entry := map[string]any{
		"schema_version": "fdbase.registry-entry/v1",
		"id":             m.ID,
		"slug":           m.Slug,
		"version":        m.Version,
		"name":           m.Name,
		"description":    m.Description,
		"license":        m.License,
		"runtime":        m.Runtime,
		"provides":       m.Provides,
		"status":         "published",
		"artifacts":      artifacts,
	}
	if op := strings.TrimSpace(*outPath); op != "" {
		b, _ := json.MarshalIndent(entry, "", "  ")
		b = append(b, '\n')
		if err := os.MkdirAll(filepath.Dir(op), 0o755); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
		if err := os.WriteFile(op, b, 0o644); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitServerError
		}
	}
	if opts.format == "json" || strings.TrimSpace(*outPath) == "" {
		return emitJSON(env, entry, ExitOK)
	}
	fmt.Fprintf(env.stdout, "Wrote registry entry for %s@%s to %s\n", m.Slug, m.Version, *outPath)
	return ExitOK
}

func loadEd25519PublicKey(pathOrB64 string) (ed25519.PublicKey, error) {
	if data, err := os.ReadFile(pathOrB64); err == nil {
		return extconformance.ParsePublicKeyBase64(string(data))
	}
	return extconformance.ParsePublicKeyBase64(pathOrB64)
}

func loadEd25519PrivateKey(pathOrB64 string) (ed25519.PrivateKey, error) {
	if data, err := os.ReadFile(pathOrB64); err == nil {
		return extconformance.ParsePrivateKeyBase64(string(data))
	}
	return extconformance.ParsePrivateKeyBase64(pathOrB64)
}
