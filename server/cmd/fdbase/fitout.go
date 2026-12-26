package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

const maxFitoutArchiveUploadBytes int64 = 50 << 20 // 50 MiB raw archive streamed via multipart/form-data /api/v1/extensions/fitouts/upload

func cmdFitout(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		printFitoutUsage(env.stderr)
		return ExitBadArgs
	}
	switch args[0] {
	case "help", "-h", "--help":
		printFitoutUsage(env.stdout)
		return ExitOK
	case "init":
		return cmdFitoutInit(env, opts, args[1:])
	case "keygen":
		return cmdFitoutKeygen(env, opts, args[1:])
	case "pack":
		return cmdFitoutPack(env, opts, args[1:])
	case "verify":
		return cmdFitoutVerify(env, opts, args[1:])
	case "list":
		return cmdFitoutList(ctx, env, opts, args[1:])
	case "plan":
		return cmdFitoutPlan(ctx, env, opts, args[1:])
	case "install":
		return cmdFitoutInstall(ctx, env, opts, args[1:])
	case "releases":
		return cmdFitoutReleases(ctx, env, opts, args[1:])
	case "rollback":
		return cmdFitoutRollback(ctx, env, opts, args[1:])
	case "uninstall":
		return cmdFitoutUninstall(ctx, env, opts, args[1:])
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown fitout subcommand: %s", args[0]))
		printFitoutUsage(env.stderr)
		return ExitBadArgs
	}
}

func printFitoutUsage(w io.Writer) {
	fmt.Fprintln(w, `fdbase fitout - Layer 4 Turnkey Fit-Out authoring, signing, verification & lifecycle CLI

Usage:
  fdbase fitout <subcommand> [arguments] [flags]

Offline Authoring & Packaging Commands:
  init <slug> [--dir <path>] [--display-name <name>] [--with-sidecar] [--json]
      Scaffold a Gold-ready external Fit-Out bundle directory
  keygen [--out-priv <path>] [--out-pub <path>] [--key-id <id>] [--json]
      Generate an Ed25519 signing key pair (0600 private, 0644 public)
  pack <dir> --out <file.fdbpkg> [--sign-key <priv-path>] [--key-id <id>] [--json]
      Validate and pack a deterministic (optionally signed) .fdbpkg archive
  verify <file.fdbpkg> [--pubkey <path-or-b64>] [--require-signature] [--json]
      Offline-verify .fdbpkg archive safety, SHA-256 checksums, signature, and fitout.json

Online Control-Plane Lifecycle Commands:
  list [--json|--table]
      List installed Fit-Out bundles (GET /api/v1/extensions/fitouts)
  plan <file.fdbpkg> [--pubkey <path-or-b64>] [--require-signature] [--force-overwrite-drift] [--space <id>] [--json]
      Dry-run transition diff against installed defaults & Layer 5 Tenant Overlay
  install <file.fdbpkg> [--pubkey <path-or-b64>] [--require-signature] [--provision-schema] [--force-overwrite-drift] [--space <id>] [--dry-run] [--json]
      Import and atomically install or upgrade a .fdbpkg bundle
  releases <slug> [--json|--table]
      List immutable PG17 release history for a Fit-Out bundle
  rollback <slug> [--revision <N>] [--space <id>] [--json]
      1-click atomic rollback to a prior revision while preserving Layer 5 Tenant Overlay
  uninstall <slug> [--purge-overlays] [--json]
      Uninstall a Fit-Out bundle (preserves tenant overlays unless --purge-overlays is set)`)
}

// --- Offline Subcommands ---

type fitoutInitResult struct {
	Slug        string   `json:"slug"`
	Dir         string   `json:"dir"`
	DisplayName string   `json:"display_name"`
	SchemaName  string   `json:"schema_name"`
	WithSidecar bool     `json:"with_sidecar"`
	Files       []string `json:"files"`
}

func cmdFitoutInit(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout init", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	targetDirFlag := fs.String("dir", "", "Target directory to scaffold (default: ./<slug>)")
	displayNameFlag := fs.String("display-name", "", "Human-readable display name for the Fit-Out bundle")
	withSidecar := fs.Bool("with-sidecar", false, "Include optional Tier C sidecar/ stub")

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
		writeErrJSON(env.stderr, "usage: fdbase fitout init <slug> [--dir <path>] [--display-name <name>] [--with-sidecar] [--json]")
		return ExitBadArgs
	}

	slug := strings.TrimSpace(pos[0])
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: %v", slug, err))
		return ExitBadArgs
	}
	if strings.Contains(slug, "_") || strings.Contains(slug, "--") || strings.HasSuffix(slug, "-") {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: must use lowercase kebab-case without underscores, consecutive hyphens, or trailing hyphens (ManifestV2 compliant)", slug))
		return ExitBadArgs
	}
	schemaName, err := overlay.AppSchemaNameForSlug(slug)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("derive schema name for %q: %v", slug, err))
		return ExitBadArgs
	}

	targetDir := strings.TrimSpace(*targetDirFlag)
	if targetDir == "" {
		targetDir = slug
	}
	if err := ensureEmptyOrNewDir(targetDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	displayName := strings.TrimSpace(*displayNameFlag)
	if displayName == "" {
		displayName = titleizeFitoutSlug(slug) + " Fit-Out"
	}
	displayNameZH := displayName + " 精装套件"

	files := buildFitoutScaffoldFiles(slug, displayName, displayNameZH, schemaName, *withSidecar)
	relPaths := make([]string, 0, len(files))
	for rel := range files {
		relPaths = append(relPaths, rel)
	}
	sort.Strings(relPaths)

	for _, rel := range relPaths {
		full := filepath.Join(targetDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("create dir for %s: %v", rel, err))
			return ExitServerError
		}
		if err := os.WriteFile(full, files[rel], 0o644); err != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write %s: %v", rel, err))
			return ExitServerError
		}
	}

	res := fitoutInitResult{
		Slug:        slug,
		Dir:         targetDir,
		DisplayName: displayName,
		SchemaName:  schemaName,
		WithSidecar: *withSidecar,
		Files:       relPaths,
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Initialized Fit-Out bundle %q in %s\n", res.Slug, res.Dir)
	fmt.Fprintf(&buf, "  Display Name: %s\n", res.DisplayName)
	fmt.Fprintf(&buf, "  PG Schema:    %s\n", res.SchemaName)
	fmt.Fprintf(&buf, "  Files (%d):   %s\n", len(res.Files), strings.Join(res.Files, ", "))
	fmt.Fprintf(&buf, "Next: fdbase-conformance fitout %s\n", res.Dir)
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}

func ensureEmptyOrNewDir(dir string) error {
	info, err := os.Stat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return os.MkdirAll(dir, 0o755)
		}
		return fmt.Errorf("stat target directory %q: %w", dir, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("target path %q already exists and is not a directory", dir)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("read target directory %q: %w", dir, err)
	}
	if len(entries) > 0 {
		return fmt.Errorf("refusing to overwrite non-empty directory %q (%d existing entries)", dir, len(entries))
	}
	return nil
}

func titleizeFitoutSlug(slug string) string {
	parts := strings.Split(slug, "-")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" {
			continue
		}
		out = append(out, strings.ToUpper(p[:1])+p[1:])
	}
	if len(out) == 0 {
		return slug
	}
	return strings.Join(out, " ")
}

func buildFitoutScaffoldFiles(slug, displayNameEN, displayNameZH, schemaName string, withSidecar bool) map[string][]byte {
	snakeSlug := strings.ReplaceAll(slug, "-", "_")
	tableID := "tbl_" + snakeSlug + "_items"

	extManifest := map[string]any{
		"schemaVersion": "fdbase.ext/v2",
		"id":            "fitout." + slug,
		"slug":          slug,
		"version":       "0.1.0",
		"name": map[string]string{
			"en":    displayNameEN,
			"zh-CN": displayNameZH,
		},
		"description": map[string]string{
			"en":    fmt.Sprintf("Turnkey declarative Fit-Out bundle for %s.", displayNameEN),
			"zh-CN": fmt.Sprintf("%s 声明式行业精装套件。", displayNameZH),
		},
		"license": "Apache-2.0",
		"runtime": map[string]string{
			"tier":      "declarative",
			"transport": "none",
		},
		"storage": map[string]string{
			"pgIsolation": "app_schema",
			"schemaName":  schemaName,
		},
		"provides": []string{
			fmt.Sprintf("ext.%s.ui", slug),
			fmt.Sprintf("ext.%s.skill", slug),
			fmt.Sprintf("ext.%s.overlay", slug),
		},
		"declaredScopes": []string{"space:read", "table:read"},
		"uiSlots": []map[string]any{
			{
				"id":   slug + "-overview",
				"slot": "nav.workspace",
				"title": map[string]string{
					"en":    displayNameEN + " Overview",
					"zh-CN": displayNameZH + "总览",
				},
				"entry":         "./views/overview.tone.json",
				"order":         20,
				"required_role": "member",
			},
		},
		"configSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"default_locale": map[string]any{
					"type":    "string",
					"enum":    []string{"en", "zh-CN"},
					"default": "en",
					"title":   "Default Locale",
				},
				"webhook_secret": map[string]any{
					"type":      "string",
					"format":    "password",
					"writeOnly": true,
					"x-secret":  true,
					"title":     "Outbound Webhook Secret",
				},
			},
		},
		"permissions": map[string]any{
			"requiredRole": "member",
			"scopes":       []string{"space:read", "table:read"},
		},
	}

	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "0.1.0",
		Name: fitout.LocalizedText{
			EN: displayNameEN,
			ZH: displayNameZH,
		},
		Description: fitout.LocalizedText{
			EN: fmt.Sprintf("Turnkey declarative Fit-Out bundle for %s.", displayNameEN),
			ZH: fmt.Sprintf("%s 声明式行业精装套件。", displayNameZH),
		},
		RequiresCoreVersion:  ">=0.6.0",
		RequiredCapabilities: []string{"space:read", "table:read"},
		StorageIsolation:     fitout.StorageIsolationAppSchema,
		SchemaName:           schemaName,
		DefaultsFile:         "defaults.json",
		Assets: fitout.FitoutAssets{
			Tables:     []string{"tables/starter.json"},
			Workflows:  []string{"workflows/starter.json"},
			Skills:     []string{"skills/starter/SKILL.md"},
			ToneBlocks: []string{"views/overview.tone.json"},
		},
	}

	defaultsDoc := map[string]any{
		"locale":   "en",
		"currency": "USD",
		"features": map[string]any{
			"approval_gate": true,
		},
	}

	starterTable := map[string]any{
		"id":   tableID,
		"name": displayNameEN + " Items",
		"fields": []map[string]any{
			{"key": "fld_item_code", "label": "Item Code", "type": "text", "required": true},
			{"key": "fld_item_title", "label": "Title", "type": "text", "required": true},
			{"key": "fld_item_status", "label": "Status", "type": "single_select", "options": []string{"draft", "in_review", "approved"}},
			{"key": "fld_item_amount", "label": "Amount", "type": "number"},
		},
	}

	starterWorkflow := map[string]any{
		"id":           slug + "-approval-flow",
		"name":         displayNameEN + " Approval Workflow",
		"trigger_type": "manual",
		"nodes": []map[string]any{
			{
				"id":    "node_validate",
				"type":  "check",
				"label": "Validate Record Fields",
			},
			{
				"id":            "node_hitl_gate",
				"type":          "approval_gate",
				"label":         "Manager Approval",
				"approval_kind": slug + ".record.approve",
			},
		},
	}

	overviewToneIR := map[string]any{
		"schema_version": "tone.blocks/v1",
		"id":             slug + "-overview-board",
		"title":          displayNameEN + " Overview",
		"root": map[string]any{
			"id":   slug + "-page",
			"type": "AppPage",
			"children": []map[string]any{
				{
					"id":   slug + "-kpis",
					"type": "MetricStrip",
					"binding": map[string]any{
						"table_id": tableID,
						"metrics": []map[string]string{
							{"field_key": "fld_item_amount"},
						},
					},
				},
				{
					"id":   slug + "-grid",
					"type": "DataGridBlock",
					"binding": map[string]any{
						"table_id": tableID,
						"columns": []map[string]string{
							{"field_key": "fld_item_code"},
							{"field_key": "fld_item_title"},
							{"field_key": "fld_item_status"},
							{"field_key": "fld_item_amount"},
						},
					},
				},
				{
					"id":   slug + "-hitl-card",
					"type": "ApprovalActionCard",
					"action": map[string]any{
						"approval_kind":  slug + ".record.approve",
						"context_fields": []string{"fld_item_code", "fld_item_amount"},
					},
				},
			},
		},
	}

	skillMD := fmt.Sprintf(`---
name: %s-starter
version: 0.1.0
description: Safe operational assistant skill for %s.
scopes:
  - space:read
  - table:read
---

# %s Assistant

## Purpose
Assist authorized workspace members with inspecting structured records and preparing approval requests inside the isolated `+"`%s`"+` workspace.

## Operating Rules
1. Read structured data only through declared read-only tools within the caller's authorized space.
2. Require explicit HITL approval (`+"`%s.record.approve`"+`) before executing state-changing actions.
3. Never expose credentials, system environment variables, or cross-tenant records.
`, slug, displayNameEN, displayNameEN, schemaName, slug)

	readmeMD := fmt.Sprintf(`# %s

External FDBase Layer 4 Fit-Out bundle (`+"`%s`"+`).

## Quickstart

`+"```bash"+`
# 1. Certify bundle directory (target: Gold)
fdbase-conformance fitout .

# 2. Generate Ed25519 signing keypair OUTSIDE the bundle directory (never pack private keys!)
fdbase fitout keygen --out-priv ../fitout.key --out-pub ../fitout.pub

# 3. Pack deterministic signed .fdbpkg archive outside the bundle directory
fdbase fitout pack . --out ../%s-0.1.0.fdbpkg --sign-key ../fitout.key

# 4. Verify offline & certify archive
fdbase fitout verify ../%s-0.1.0.fdbpkg --pubkey ../fitout.pub --require-signature
fdbase-conformance fitout ../%s-0.1.0.fdbpkg --pubkey ../fitout.pub --require-signature

# 5. Dry-run plan & install to FDBase
fdbase fitout plan ../%s-0.1.0.fdbpkg
fdbase fitout install ../%s-0.1.0.fdbpkg --provision-schema
`+"```"+`
`, displayNameEN, slug, slug, slug, slug, slug, slug)

	files := map[string][]byte{
		"fdbase-extension.json":    mustMarshalPrettyJSON(extManifest),
		"fitout.json":              mustMarshalPrettyJSON(spec),
		"defaults.json":            mustMarshalPrettyJSON(defaultsDoc),
		"README.md":                []byte(readmeMD),
		"skills/starter/SKILL.md":  []byte(skillMD),
		"tables/starter.json":      mustMarshalPrettyJSON(starterTable),
		"workflows/starter.json":   mustMarshalPrettyJSON(starterWorkflow),
		"views/overview.tone.json": mustMarshalPrettyJSON(overviewToneIR),
	}

	if withSidecar {
		sidecarManifest := map[string]any{
			"schema_version": "fdbase.sidecar/v1",
			"slug":           slug,
			"transport":      "ext/wire/v2",
			"health_path":    "/healthz",
			"pg_schema":      schemaName,
			"egress_domains": []string{},
		}
		sidecarReadme := fmt.Sprintf("# %s Sidecar Stub\n\nOptional Tier C out-of-process connector running over `ext/wire` v2 with isolated PostgreSQL schema `%s`.\n", displayNameEN, schemaName)
		files["sidecar/sidecar-manifest.json"] = mustMarshalPrettyJSON(sidecarManifest)
		files["sidecar/README.md"] = []byte(sidecarReadme)
	}

	return files
}

func mustMarshalPrettyJSON(v any) []byte {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		panic(err)
	}
	return append(b, '\n')
}

type fitoutKeygenResult struct {
	KeyID          string `json:"key_id"`
	PublicKeyB64   string `json:"public_key_b64"`
	PrivateKeyB64  string `json:"private_key_b64,omitempty"`
	PrivateKeyPath string `json:"private_key_path,omitempty"`
	PublicKeyPath  string `json:"public_key_path,omitempty"`
}

func cmdFitoutKeygen(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout keygen", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	outPriv := fs.String("out-priv", "", "Path to write Ed25519 private key (mode 0600)")
	outPub := fs.String("out-pub", "", "Path to write Ed25519 public key (mode 0644)")
	keyIDFlag := fs.String("key-id", "", "Optional custom key identifier (default: derived from public key)")
	forceOverwrite := fs.Bool("force", false, "Overwrite existing key files if present")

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

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	keyID := strings.TrimSpace(*keyIDFlag)
	if keyID == "" {
		keyID = kp.KeyID
	}

	res := fitoutKeygenResult{
		KeyID:        keyID,
		PublicKeyB64: kp.PublicKeyB64,
	}

	if p := strings.TrimSpace(*outPriv); p != "" {
		if err := writeKeyFileSecure(p, []byte(kp.PrivateKeyB64+"\n"), 0o600, *forceOverwrite); err != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write private key %q: %v", p, err))
			if errors.Is(err, os.ErrExist) {
				return ExitBadArgs
			}
			return ExitServerError
		}
		res.PrivateKeyPath = p
	} else {
		res.PrivateKeyB64 = kp.PrivateKeyB64
	}

	if p := strings.TrimSpace(*outPub); p != "" {
		if err := writeKeyFileSecure(p, []byte(kp.PublicKeyB64+"\n"), 0o644, *forceOverwrite); err != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write public key %q: %v", p, err))
			if errors.Is(err, os.ErrExist) {
				return ExitBadArgs
			}
			return ExitServerError
		}
		res.PublicKeyPath = p
	}

	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Generated Ed25519 signing key pair\n")
	fmt.Fprintf(&buf, "  Key ID:     %s\n", res.KeyID)
	fmt.Fprintf(&buf, "  Public Key: %s\n", res.PublicKeyB64)
	if res.PublicKeyPath != "" {
		fmt.Fprintf(&buf, "  Pub File:   %s (0644)\n", res.PublicKeyPath)
	}
	if res.PrivateKeyPath != "" {
		fmt.Fprintf(&buf, "  Priv File:  %s (0600)\n", res.PrivateKeyPath)
	} else {
		fmt.Fprintf(&buf, "  Priv Key:   %s\n", res.PrivateKeyB64)
	}
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}

type fitoutPackOutput struct {
	Output       string `json:"output"`
	Slug         string `json:"slug"`
	Version      string `json:"version"`
	SHA256       string `json:"sha256"`
	ArchiveBytes int64  `json:"archive_bytes"`
	PayloadBytes int64  `json:"payload_bytes"`
	FileCount    int    `json:"file_count"`
	Signed       bool   `json:"signed"`
	KeyID        string `json:"key_id,omitempty"`
}

func cmdFitoutPack(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout pack", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	outPath := fs.String("out", "", "Output .fdbpkg file path (required)")
	outShort := fs.String("o", "", "Alias for --out")
	signKeyPath := fs.String("sign-key", "", "Optional path to Ed25519 private key file")
	keyID := fs.String("key-id", "", "Optional signing key ID override")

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
	targetOut := strings.TrimSpace(*outPath)
	if targetOut == "" {
		targetOut = strings.TrimSpace(*outShort)
	}
	if len(pos) < 1 || targetOut == "" {
		writeErrJSON(env.stderr, "usage: fdbase fitout pack <dir> --out <file.fdbpkg> [--sign-key <priv-path>] [--key-id <id>] [--json]")
		return ExitBadArgs
	}

	srcDir := strings.TrimSpace(pos[0])
	if inside, err := isPathWithinDir(targetOut, srcDir); err == nil && inside {
		writeErrJSON(env.stderr, fmt.Sprintf("refusing to write --out %q inside bundle source directory %q (write archive outside source dir)", targetOut, srcDir))
		return ExitBadArgs
	}
	if kp := strings.TrimSpace(*signKeyPath); kp != "" {
		if inside, err := isPathWithinDir(kp, srcDir); err == nil && inside {
			writeErrJSON(env.stderr, fmt.Sprintf("refusing to pack bundle containing private signing key %q inside source directory %q (move key outside source dir)", kp, srcDir))
			return ExitBadArgs
		}
	}
	specRaw, err := os.ReadFile(filepath.Join(srcDir, fitout.SpecFileName))
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("read %s in %q: %v", fitout.SpecFileName, srcDir, err))
		return ExitBadArgs
	}
	spec, err := fitout.ParseSpec(specRaw)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("validate %s: %v", fitout.SpecFileName, err))
		return ExitBadArgs
	}

	var packOpts fitout.PackOptions
	if kp := strings.TrimSpace(*signKeyPath); kp != "" {
		priv, err := loadPrivateKeyFile(kp)
		if err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		pub := priv.Public().(ed25519.PublicKey)
		derivedKID := fitout.KeyIDFromPublicKey(pub)
		if reqKID := strings.TrimSpace(*keyID); reqKID != "" && reqKID != derivedKID {
			writeErrJSON(env.stderr, fmt.Sprintf("custom --key-id %q does not match canonical key ID %q derived from --sign-key", reqKID, derivedKID))
			return ExitBadArgs
		}
		packOpts.PrivateKey = priv
		packOpts.KeyID = derivedKID
		packOpts.SignedAt = time.Unix(0, 0).UTC()
	}

	var archiveBuf bytes.Buffer
	packRes, err := fitout.PackDir(srcDir, &archiveBuf, packOpts)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("pack %q: %v", srcDir, err))
		return ExitServerError
	}

	if err := os.MkdirAll(filepath.Dir(targetOut), 0o755); err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("create parent dir for %q: %v", targetOut, err))
		return ExitServerError
	}
	if err := os.WriteFile(targetOut, archiveBuf.Bytes(), 0o644); err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("write %q: %v", targetOut, err))
		return ExitServerError
	}

	out := fitoutPackOutput{
		Output:       targetOut,
		Slug:         spec.Slug,
		Version:      spec.Version,
		SHA256:       packRes.SHA256,
		ArchiveBytes: int64(archiveBuf.Len()),
		PayloadBytes: packRes.TotalBytes,
		FileCount:    packRes.FileCount,
		Signed:       packRes.Signed,
		KeyID:        packRes.KeyID,
	}
	if opts.format == "json" {
		return emitJSON(env, out, ExitOK)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Packed %s@%s -> %s\n", out.Slug, out.Version, out.Output)
	fmt.Fprintf(&buf, "  SHA-256:    %s\n", out.SHA256)
	fmt.Fprintf(&buf, "  Size:       %d bytes (%s, payload %d bytes)\n", out.ArchiveBytes, formatBytesHuman(out.ArchiveBytes), out.PayloadBytes)
	fmt.Fprintf(&buf, "  Files:      %d\n", out.FileCount)
	if out.Signed {
		fmt.Fprintf(&buf, "  Signature:  signed (key_id=%s)\n", out.KeyID)
	} else {
		fmt.Fprintf(&buf, "  Signature:  unsigned\n")
	}
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}

type fitoutVerifyOutput struct {
	Valid             bool   `json:"valid"`
	Archive           string `json:"archive"`
	Slug              string `json:"slug"`
	Version           string `json:"version"`
	DisplayName       string `json:"display_name"`
	StorageIsolation  string `json:"storage_isolation"`
	SchemaName        string `json:"schema_name,omitempty"`
	SHA256            string `json:"sha256"`
	FileCount         int    `json:"file_count"`
	TotalBytes        int64  `json:"total_bytes"`
	SignaturePresent  bool   `json:"signature_present"`
	SignatureVerified bool   `json:"signature_verified"`
	SignatureKeyID    string `json:"signature_key_id,omitempty"`
}

func cmdFitoutVerify(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout verify", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pubKeyArg := fs.String("pubkey", "", "Optional Ed25519 public key file path or raw base64 string")
	requireSig := fs.Bool("require-signature", false, "Fail if the archive is unsigned or untrusted")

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
		writeErrJSON(env.stderr, "usage: fdbase fitout verify <file.fdbpkg> [--pubkey <path-or-b64>] [--require-signature] [--json]")
		return ExitBadArgs
	}

	archivePath := strings.TrimSpace(pos[0])
	var trustedKeys []ed25519.PublicKey
	if pk := strings.TrimSpace(*pubKeyArg); pk != "" {
		pub, _, err := loadPublicKeyInput(pk)
		if err != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("invalid --pubkey: %v", err))
			return ExitBadArgs
		}
		trustedKeys = append(trustedKeys, pub)
	}

	f, err := os.Open(archivePath)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("open %q: %v", archivePath, err))
		return ExitBadArgs
	}
	defer f.Close()

	extracted, err := fitout.InspectAndExtract(f, fitout.ExtractOptions{
		TrustedPublicKeys: trustedKeys,
		RequireSignature:  *requireSig,
	})
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("verify archive %q: %v", archivePath, err))
		return ExitServerError
	}

	spec, _, err := fitout.ResolveArchiveSpec(extracted)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("validate spec in %q: %v", archivePath, err))
		return ExitServerError
	}

	keyID := ""
	if extracted.Signature != nil {
		keyID = extracted.Signature.KeyID
	}
	res := fitoutVerifyOutput{
		Valid:             true,
		Archive:           archivePath,
		Slug:              spec.Slug,
		Version:           spec.Version,
		DisplayName:       spec.Name.DisplayName(spec.Slug),
		StorageIsolation:  spec.StorageIsolation,
		SchemaName:        spec.SchemaName,
		SHA256:            extracted.SHA256,
		FileCount:         extracted.FileCount,
		TotalBytes:        extracted.TotalBytes,
		SignaturePresent:  extracted.Signature != nil,
		SignatureVerified: extracted.SignatureVerified,
		SignatureKeyID:    keyID,
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Verified %s (%s@%s)\n", res.Archive, res.Slug, res.Version)
	fmt.Fprintf(&buf, "  SHA-256:   %s\n", res.SHA256)
	fmt.Fprintf(&buf, "  Files:     %d (%s)\n", res.FileCount, formatBytesHuman(res.TotalBytes))
	fmt.Fprintf(&buf, "  Isolation: %s", res.StorageIsolation)
	if res.SchemaName != "" {
		fmt.Fprintf(&buf, " (%s)", res.SchemaName)
	}
	fmt.Fprintln(&buf)
	switch {
	case res.SignatureVerified:
		fmt.Fprintf(&buf, "  Signature: VERIFIED (key_id=%s)\n", res.SignatureKeyID)
	case res.SignaturePresent:
		fmt.Fprintf(&buf, "  Signature: present (key_id=%s, unverified: pass --pubkey to verify)\n", res.SignatureKeyID)
	default:
		fmt.Fprintf(&buf, "  Signature: unsigned\n")
	}
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}

// --- Online Lifecycle Subcommands ---

func cmdFitoutList(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout list", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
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
	u := opts.gatewayURL + "/api/v1/extensions/fitouts"
	return doGatewayFormatted(ctx, env, opts, "table", http.MethodGet, u, nil, renderFitoutListTable)
}

func cmdFitoutPlan(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout plan", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pubKeyArg := fs.String("pubkey", "", "Optional Ed25519 public key file path or raw base64 string")
	requireSig := fs.Bool("require-signature", false, "Require valid Ed25519 signature on server import")
	forceOverwrite := fs.Bool("force-overwrite-drift", false, "Report L5 customized asset drifts as overwritten instead of preserved")
	spaceID := fs.String("space", "", "Optional space ID for tenant overlay conflict analysis")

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
		writeErrJSON(env.stderr, "usage: fdbase fitout plan <file.fdbpkg> [--pubkey <path-or-b64>] [--require-signature] [--force-overwrite-drift] [--space <id>] [--json]")
		return ExitBadArgs
	}

	return doFitoutMultipartOrJSONImport(ctx, env, opts, pos[0], *pubKeyArg, *requireSig, true, false, *forceOverwrite, *spaceID)
}

func cmdFitoutInstall(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout install", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pubKeyArg := fs.String("pubkey", "", "Optional Ed25519 public key file path or raw base64 string")
	requireSig := fs.Bool("require-signature", false, "Require valid Ed25519 signature on server import")
	provisionSchema := fs.Bool("provision-schema", false, "Provision isolated app_<slug> PG schema and role")
	forceOverwrite := fs.Bool("force-overwrite-drift", false, "Overwrite L5 customized drifted assets instead of preserving them")
	spaceID := fs.String("space", "", "Optional space ID for tenant overlay conflict analysis")
	dryRun := fs.Bool("dry-run", false, "Compute transition plan without mutating database state")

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
		writeErrJSON(env.stderr, "usage: fdbase fitout install <file.fdbpkg> [--pubkey <path-or-b64>] [--require-signature] [--provision-schema] [--force-overwrite-drift] [--space <id>] [--dry-run] [--json]")
		return ExitBadArgs
	}

	return doFitoutMultipartOrJSONImport(ctx, env, opts, pos[0], *pubKeyArg, *requireSig, *dryRun, *provisionSchema, *forceOverwrite, *spaceID)
}

func cmdFitoutReleases(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout releases", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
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
		writeErrJSON(env.stderr, "usage: fdbase fitout releases <slug> [--json]")
		return ExitBadArgs
	}
	slug := strings.TrimSpace(pos[0])
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: %v", slug, err))
		return ExitBadArgs
	}
	if strings.Contains(slug, "_") || strings.Contains(slug, "--") || strings.HasSuffix(slug, "-") {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: must use lowercase kebab-case without underscores, consecutive hyphens, or trailing hyphens (ManifestV2 compliant)", slug))
		return ExitBadArgs
	}
	u := fmt.Sprintf("%s/api/v1/extensions/fitouts/%s/releases", opts.gatewayURL, url.PathEscape(slug))
	return doGatewayFormatted(ctx, env, opts, "table", http.MethodGet, u, nil, renderFitoutReleasesTable)
}

func cmdFitoutRollback(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout rollback", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	revision := fs.Int("revision", 0, "Target revision number to restore (0 selects previous distinct revision)")
	spaceID := fs.String("space", "", "Optional space ID for tenant overlay diff")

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
		writeErrJSON(env.stderr, "usage: fdbase fitout rollback <slug> [--revision <N>] [--space <id>] [--json]")
		return ExitBadArgs
	}
	if *revision < 0 {
		writeErrJSON(env.stderr, "invalid --revision: must be >= 0")
		return ExitBadArgs
	}
	slug := strings.TrimSpace(pos[0])
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: %v", slug, err))
		return ExitBadArgs
	}
	if strings.Contains(slug, "_") || strings.Contains(slug, "--") || strings.HasSuffix(slug, "-") {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: must use lowercase kebab-case without underscores, consecutive hyphens, or trailing hyphens (ManifestV2 compliant)", slug))
		return ExitBadArgs
	}

	u := fmt.Sprintf("%s/api/v1/extensions/fitouts/%s/rollback", opts.gatewayURL, url.PathEscape(slug))
	if sid := strings.TrimSpace(*spaceID); sid != "" {
		u += "?space_id=" + url.QueryEscape(sid)
	}
	payload := map[string]any{}
	if *revision > 0 {
		payload["target_revision"] = *revision
	}
	body, _ := json.Marshal(payload)
	return doGatewayFormatted(ctx, env, opts, "table", http.MethodPost, u, body, renderFitoutRollbackTable)
}

func cmdFitoutUninstall(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("fitout uninstall", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	purgeOverlays := fs.Bool("purge-overlays", false, "Purge caller org Layer 5 tenant overlays before uninstalling")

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
		writeErrJSON(env.stderr, "usage: fdbase fitout uninstall <slug> [--purge-overlays] [--json]")
		return ExitBadArgs
	}
	slug := strings.TrimSpace(pos[0])
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: %v", slug, err))
		return ExitBadArgs
	}
	if strings.Contains(slug, "_") || strings.Contains(slug, "--") || strings.HasSuffix(slug, "-") {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid slug %q: must use lowercase kebab-case without underscores, consecutive hyphens, or trailing hyphens (ManifestV2 compliant)", slug))
		return ExitBadArgs
	}

	u := fmt.Sprintf("%s/api/v1/extensions/fitouts/%s?purge_overlays=%s",
		opts.gatewayURL, url.PathEscape(slug), strconv.FormatBool(*purgeOverlays))
	return doGatewayFormatted(ctx, env, opts, "table", http.MethodDelete, u, nil, renderFitoutUninstallTable)
}

// --- Helpers & Renderers ---

func loadPrivateKeyFile(path string) (ed25519.PrivateKey, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("read signing key %q: %w", path, err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("signing key %q is a directory", path)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read signing key %q: %w", path, err)
	}
	priv, err := fitout.ParsePrivateKeyBase64(strings.TrimSpace(string(raw)))
	if err != nil {
		return nil, fmt.Errorf("parse signing key %q: %w", path, err)
	}
	return priv, nil
}

func loadPublicKeyInput(raw string) (ed25519.PublicKey, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, "", fmt.Errorf("empty public key")
	}
	content := trimmed
	if info, err := os.Stat(trimmed); err == nil && !info.IsDir() {
		b, readErr := os.ReadFile(trimmed)
		if readErr != nil {
			return nil, "", fmt.Errorf("read public key file %q: %w", trimmed, readErr)
		}
		content = strings.TrimSpace(string(b))
	}
	pub, err := fitout.ParsePublicKeyBase64(content)
	if err != nil {
		return nil, "", err
	}
	return pub, base64.StdEncoding.EncodeToString(pub), nil
}

func buildFitoutImportPayload(archivePath, pubKeyArg string, requireSig, dryRun, provisionSchema, forceOverwrite bool, spaceID string) ([]byte, error) {
	p := strings.TrimSpace(archivePath)
	linfo, err := os.Lstat(p)
	if err != nil {
		return nil, fmt.Errorf("open archive %q: %w", p, err)
	}
	if !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("archive %q is not a regular file", p)
	}
	raw, err := readBoundedRegularFile(p, linfo, maxFitoutArchiveUploadBytes)
	if err != nil {
		return nil, fmt.Errorf("read archive %q: %w", p, err)
	}
	if len(raw) == 0 {
		return nil, fmt.Errorf("archive %q is empty", p)
	}

	payload := map[string]any{
		"archive_b64": base64.StdEncoding.EncodeToString(raw),
	}
	if pk := strings.TrimSpace(pubKeyArg); pk != "" {
		_, b64, err := loadPublicKeyInput(pk)
		if err != nil {
			return nil, fmt.Errorf("invalid --pubkey: %w", err)
		}
		payload["pubkey_b64"] = b64
	}
	if requireSig {
		payload["require_signature"] = true
	}
	if dryRun {
		payload["dry_run"] = true
	}
	if provisionSchema {
		payload["provision_schema"] = true
	}
	if forceOverwrite {
		payload["force_overwrite_drift"] = true
	}
	if sid := strings.TrimSpace(spaceID); sid != "" {
		payload["space_id"] = sid
	}
	return json.Marshal(payload)
}

func doFitoutMultipartOrJSONImport(
	ctx context.Context,
	env cliEnv,
	opts cliOptions,
	archivePath, pubKeyArg string,
	requireSig, dryRun, provisionSchema, forceOverwrite bool,
	spaceID string,
) int {
	p := strings.TrimSpace(archivePath)
	linfo, err := os.Lstat(p)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("open archive %q: %v", p, err))
		return ExitBadArgs
	}
	if !linfo.Mode().IsRegular() {
		writeErrJSON(env.stderr, fmt.Sprintf("archive %q is not a regular file", p))
		return ExitBadArgs
	}
	if linfo.Size() == 0 {
		writeErrJSON(env.stderr, fmt.Sprintf("archive %q is empty", p))
		return ExitBadArgs
	}
	if linfo.Size() > maxFitoutArchiveUploadBytes {
		writeErrJSON(env.stderr, fmt.Sprintf("archive %q (%d bytes) exceeds 50 MiB limit", p, linfo.Size()))
		return ExitBadArgs
	}

	var pubKeyB64 string
	if pk := strings.TrimSpace(pubKeyArg); pk != "" {
		_, b64, pkErr := loadPublicKeyInput(pk)
		if pkErr != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("invalid --pubkey: %v", pkErr))
			return ExitBadArgs
		}
		pubKeyB64 = b64
	}

	tok, _, err := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitForbidden
	}

	f, err := os.Open(p)
	if err != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("open archive %q: %v", p, err))
		return ExitBadArgs
	}

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	contentType := mw.FormDataContentType()
	go func() {
		defer f.Close()
		fw, cErr := mw.CreateFormFile("archive", filepath.Base(p))
		if cErr != nil {
			_ = pw.CloseWithError(cErr)
			return
		}
		if _, wErr := io.Copy(fw, io.LimitReader(f, maxFitoutArchiveUploadBytes+1)); wErr != nil {
			_ = pw.CloseWithError(wErr)
			return
		}
		if pubKeyB64 != "" {
			_ = mw.WriteField("pubkey_b64", pubKeyB64)
		}
		if requireSig {
			_ = mw.WriteField("require_signature", "true")
		}
		if dryRun {
			_ = mw.WriteField("dry_run", "true")
		}
		if provisionSchema {
			_ = mw.WriteField("provision_schema", "true")
		}
		if forceOverwrite {
			_ = mw.WriteField("force_overwrite_drift", "true")
		}
		if sid := strings.TrimSpace(spaceID); sid != "" {
			_ = mw.WriteField("space_id", sid)
		}
		_ = pw.CloseWithError(mw.Close())
	}()

	uploadURL := opts.gatewayURL + "/api/v1/extensions/fitouts/upload"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, uploadURL, pr)
	if err != nil {
		_ = pr.Close()
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Accept", "application/json")
	if sessionCookie := strings.TrimSpace(env.getenv("FDBASE_SESSION_COOKIE")); sessionCookie != "" {
		req.AddCookie(&http.Cookie{Name: "fdbase_session", Value: sessionCookie})
		if parsedURL, parseErr := url.Parse(uploadURL); parseErr == nil && parsedURL.Scheme != "" && parsedURL.Host != "" {
			req.Header.Set("Origin", parsedURL.Scheme+"://"+parsedURL.Host)
		}
	} else if strings.TrimSpace(tok) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(tok))
	}

	client := effectiveTransferClient(env, opts.timeout)
	resp, err := client.Do(req)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	body, readErr := readBoundedBody(resp.Body, 0)
	_ = resp.Body.Close()
	if readErr != nil {
		writeErrJSON(env.stderr, readErr.Error())
		return ExitServerError
	}

	// Backward compatibility with older hosts that only expose Base64 JSON /fitouts/import.
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
		reqBody, bErr := buildFitoutImportPayload(p, pubKeyArg, requireSig, dryRun, provisionSchema, forceOverwrite, spaceID)
		if bErr != nil {
			writeErrJSON(env.stderr, bErr.Error())
			return ExitBadArgs
		}
		return doGatewayFormatted(ctx, env, opts, "table", http.MethodPost, opts.gatewayURL+"/api/v1/extensions/fitouts/import", reqBody, renderFitoutImportTable)
	}

	return emitHTTPResult(env, opts, "table", resp.StatusCode, body, renderFitoutImportTable)
}

func renderFitoutListTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []overlay.FitoutBundle `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, b := range resp.Items {
		updated := "-"
		if !b.UpdatedAt.IsZero() {
			updated = b.UpdatedAt.UTC().Format(time.RFC3339)
		}
		rows = append(rows, []string{
			dashOr(b.Slug),
			dashOr(b.Version),
			shortCell(b.DisplayName, 32),
			dashOr(b.SchemaName),
			updated,
		})
	}
	return renderTable([]string{"SLUG", "VERSION", "DISPLAY_NAME", "SCHEMA", "UPDATED_AT"}, rows), true
}

func renderFitoutImportTable(body []byte) ([]byte, bool) {
	var resp struct {
		DryRun            bool                  `json:"dry_run"`
		SHA256            string                `json:"sha256"`
		SignatureVerified bool                  `json:"signature_verified"`
		SignatureKeyID    string                `json:"signature_key_id"`
		Spec              fitout.Spec           `json:"spec"`
		Plan              fitout.TransitionPlan `json:"plan"`
		Release           *fitout.Release       `json:"release"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || (resp.Plan.Action == "" && resp.Spec.Slug == "") {
		return nil, false
	}
	slug := resp.Plan.Slug
	if slug == "" {
		slug = resp.Spec.Slug
	}

	var buf bytes.Buffer
	mode := "INSTALL"
	if resp.DryRun {
		mode = "DRY-RUN PLAN"
	}
	fmt.Fprintf(&buf, "Fit-Out %s: %s (%s -> %s, action=%s)\n",
		mode, dashOr(slug), dashOr(resp.Plan.FromVersion), dashOr(resp.Plan.ToVersion), dashOr(resp.Plan.Action))
	fmt.Fprintf(&buf, "  SHA-256:    %s\n", dashOr(resp.SHA256))
	fmt.Fprintf(&buf, "  Signature:  verified=%t key_id=%s\n", resp.SignatureVerified, dashOr(resp.SignatureKeyID))
	if resp.Release != nil {
		fmt.Fprintf(&buf, "  Release:    rev=%d schema=%s\n", resp.Release.Revision, dashOr(resp.Release.SchemaName))
	}
	buf.WriteString("\n")
	writePlanDiffSection(&buf, resp.Plan)
	return buf.Bytes(), true
}

func writePlanDiffSection(buf *bytes.Buffer, p fitout.TransitionPlan) {
	rows := [][]string{
		{"added", strconv.Itoa(len(p.AddedKeys)), joinKeysOrDash(p.AddedKeys)},
		{"changed", strconv.Itoa(len(p.UpdatedKeys)), joinKeysOrDash(p.UpdatedKeys)},
		{"removed", strconv.Itoa(len(p.RemovedKeys)), joinKeysOrDash(p.RemovedKeys)},
		{"preserved_by_overlay", strconv.Itoa(len(p.PreservedTenantOverrides)), joinKeysOrDash(p.PreservedTenantOverrides)},
		{"conflicting_with_overlay", strconv.Itoa(len(p.ConflictingTenantOverrides)), joinKeysOrDash(p.ConflictingTenantOverrides)},
	}
	buf.Write(renderTable([]string{"CATEGORY", "COUNT", "KEYS"}, rows))
	if len(p.AssetDrifts) > 0 {
		buf.WriteString("\n")
		dRows := make([][]string, 0, len(p.AssetDrifts))
		for _, d := range p.AssetDrifts {
			dRows = append(dRows, []string{
				dashOr(d.AssetKind),
				dashOr(d.AssetSlug),
				dashOr(d.SpaceSlug),
				dashOr(d.Resolution),
				shortCell(d.Detail, 48),
			})
		}
		buf.Write(renderTable([]string{"DRIFT_KIND", "ASSET", "SPACE", "RESOLUTION", "DETAIL"}, dRows))
	}
	if len(p.SecretReadiness) > 0 {
		buf.WriteString("\n")
		sRows := make([][]string, 0, len(p.SecretReadiness))
		for _, s := range p.SecretReadiness {
			sRows = append(sRows, []string{
				dashOr(s.Key),
				dashOr(s.Scope),
				strconv.FormatBool(s.Required),
				strconv.FormatBool(s.Configured),
			})
		}
		buf.Write(renderTable([]string{"SECRET_KEY", "SCOPE", "REQUIRED", "CONFIGURED"}, sRows))
	}
}

func joinKeysOrDash(keys []string) string {
	if len(keys) == 0 {
		return "-"
	}
	return strings.Join(keys, ", ")
}

func renderFitoutReleasesTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []fitout.Release `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, r := range resp.Items {
		created := "-"
		if !r.CreatedAt.IsZero() {
			created = r.CreatedAt.UTC().Format(time.RFC3339)
		}
		rows = append(rows, []string{
			strconv.Itoa(r.Revision),
			dashOr(r.Version),
			dashOr(r.Action),
			strconv.FormatBool(r.SignatureVerified),
			dashOr(r.SignatureKeyID),
			dashOr(r.SchemaName),
			created,
		})
	}
	return renderTable([]string{"REV", "VERSION", "ACTION", "VERIFIED", "KEY_ID", "SCHEMA", "CREATED_AT"}, rows), true
}

func renderFitoutRollbackTable(body []byte) ([]byte, bool) {
	var resp fitout.RollbackResult
	if err := json.Unmarshal(body, &resp); err != nil || resp.Release.FitoutSlug == "" {
		return nil, false
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Rolled back %s to revision %d (version=%s, new_rev=%d)\n\n",
		resp.Release.FitoutSlug, resp.TargetRevision, dashOr(resp.Release.Version), resp.Release.Revision)
	writePlanDiffSection(&buf, resp.Plan)
	return buf.Bytes(), true
}

func renderFitoutUninstallTable(body []byte) ([]byte, bool) {
	var resp fitout.UninstallResult
	if err := json.Unmarshal(body, &resp); err != nil || resp.Slug == "" {
		return nil, false
	}
	return renderTable(
		[]string{"SLUG", "REMOVED", "OVERLAYS_PURGED"},
		[][]string{{
			dashOr(resp.Slug),
			strconv.FormatBool(resp.Removed),
			strconv.FormatInt(resp.OverlaysPurged, 10),
		}},
	), true
}

// writeKeyFileSecure creates a key file with atomic permissions (O_CREATE|O_EXCL unless force=true)
// so private keys never experience a WriteFile->Chmod TOCTOU window or silent overwrite.
func writeKeyFileSecure(path string, data []byte, perm os.FileMode, force bool) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create parent dir: %w", err)
	}
	flags := os.O_WRONLY | os.O_CREATE
	if force {
		flags |= os.O_TRUNC
	} else {
		flags |= os.O_EXCL
	}
	f, err := os.OpenFile(path, flags, perm)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("%w (pass --force to overwrite)", err)
		}
		return err
	}
	defer f.Close()
	if err := f.Chmod(perm); err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		return err
	}
	return f.Sync()
}

// isPathWithinDir reports whether targetPath resolves to dir or any descendant inside dir.
func isPathWithinDir(targetPath, dir string) (bool, error) {
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return false, err
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return false, err
	}
	rel, err := filepath.Rel(absDir, absTarget)
	if err != nil {
		return false, err
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))), nil
}
