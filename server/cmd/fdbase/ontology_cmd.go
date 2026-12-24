package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/osdkgen"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const maxOntologyFileBytes int64 = 4 << 20 // 4 MiB bounded local ontology file read

func cmdOntology(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		printOntologyUsage(env.stderr)
		return ExitBadArgs
	}
	switch args[0] {
	case "help", "-h", "--help":
		printOntologyUsage(env.stdout)
		return ExitOK
	case "validate":
		return cmdOntologyValidate(env, opts, args[1:])
	case "plan":
		return cmdOntologyPlan(ctx, env, opts, args[1:])
	case "apply":
		return cmdOntologyApply(ctx, env, opts, args[1:])
	case "codegen":
		return cmdOntologyCodegen(env, opts, args[1:])
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown ontology subcommand: %s", args[0]))
		printOntologyUsage(env.stderr)
		return ExitBadArgs
	}
}

func printOntologyUsage(w io.Writer) {
	fmt.Fprintln(w, `Usage:
  fdbase ontology validate <file|dir> [--json]
  fdbase ontology plan <file> [--server <url>] [--space <slug>] [--current <old.yaml>] [--overlay <tenant.json>] [--local] [--json]
  fdbase ontology apply <file> [--server <url>] [--space <slug>] [--dry-run] [--json]
  fdbase ontology codegen <file> --lang <ts|python|go> --out <dir> [--package <pkg>] [--json]

Subcommands:
  validate   Offline strict fdbase.ontology/v1 validation (Semantic, Kinetic, Dynamic OSP/PSP)
  plan       Dry-run diff against live server (/api/v1/ontology/plan) or local baseline (--current/--local)
  apply      Apply validated ontology schema to FDBase control plane (/api/v1/ontology/apply)
  codegen    Generate deterministic, zero-dependency typed OSDK client (ts, python, go)`)
}

type ontologyValidateResult struct {
	Valid        bool   `json:"valid"`
	Path         string `json:"path"`
	Namespace    string `json:"namespace,omitempty"`
	ObjectTypes  int    `json:"object_types"`
	LinkTypes    int    `json:"link_types"`
	ActionTypes  int    `json:"action_types"`
	Interfaces   int    `json:"interfaces"`
	Error        string `json:"error,omitempty"`
}

func resolveOntologyInputPath(target string) (string, error) {
	clean := strings.TrimSpace(target)
	if clean == "" {
		return "", errors.New("ontology file path is required")
	}
	info, err := os.Stat(clean)
	if err != nil {
		return "", fmt.Errorf("stat %q: %w", clean, err)
	}
	if !info.IsDir() {
		return clean, nil
	}
	for _, name := range []string{"ontology.yaml", "ontology.yml", "ontology.json"} {
		cand := filepath.Join(clean, name)
		if fi, sErr := os.Stat(cand); sErr == nil && !fi.IsDir() {
			return cand, nil
		}
	}
	return "", fmt.Errorf("directory %q does not contain ontology.yaml, ontology.yml, or ontology.json", clean)
}

func readBoundedOntologyFile(target string) (string, []byte, *extsdk.OntologySchema, error) {
	resolved, err := resolveOntologyInputPath(target)
	if err != nil {
		return "", nil, nil, err
	}
	info, err := os.Lstat(resolved)
	if err != nil {
		return resolved, nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return resolved, nil, nil, fmt.Errorf("%q is not a regular file", resolved)
	}
	raw, err := readBoundedRegularFile(resolved, info, maxOntologyFileBytes)
	if err != nil {
		return resolved, nil, nil, err
	}
	schema, err := extsdk.ParseOntology(raw)
	if err != nil {
		return resolved, raw, nil, err
	}
	return resolved, raw, schema, nil
}

func cmdOntologyValidate(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ontology validate", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	opts, err = cf.apply(opts, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) != 1 {
		writeErrJSON(env.stderr, "usage: fdbase ontology validate <file|dir>")
		return ExitBadArgs
	}

	resolved, _, schema, parseErr := readBoundedOntologyFile(pos[0])
	if parseErr != nil {
		res := ontologyValidateResult{
			Valid: false,
			Path:  pos[0],
			Error: parseErr.Error(),
		}
		if opts.format == "json" {
			return emitJSON(env, res, ExitBadArgs)
		}
		writeErrJSON(env.stderr, parseErr.Error())
		return ExitBadArgs
	}

	res := ontologyValidateResult{
		Valid:       true,
		Path:        resolved,
		Namespace:   schema.Namespace,
		ObjectTypes: len(schema.ObjectTypes),
		LinkTypes:   len(schema.LinkTypes),
		ActionTypes: len(schema.ActionTypes),
		Interfaces:  len(schema.Interfaces),
	}
	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "VALID ontology %q (%s)\n", res.Namespace, res.Path)
	fmt.Fprintf(&buf, "  ObjectTypes: %d | LinkTypes: %d | ActionTypes: %d | Interfaces: %d\n",
		res.ObjectTypes, res.LinkTypes, res.ActionTypes, res.Interfaces)
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}

func cmdOntologyPlan(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ontology plan", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	serverFlag := fs.String("server", "", "Override FDBase gateway base URL (alias for --url)")
	spaceFlag := fs.String("space", "", "Target Space slug")
	currentFlag := fs.String("current", "", "Optional local baseline ontology.yaml for offline diff")
	overlayFlag := fs.String("overlay", "", "Optional local L5 tenant overlay JSON file for offline diff")
	localFlag := fs.Bool("local", false, "Compute offline local OntologyDiff without contacting a server")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	opts, err = cf.apply(opts, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if srv := strings.TrimSpace(*serverFlag); srv != "" {
		opts.gatewayURL = strings.TrimRight(srv, "/")
	}
	if len(pos) != 1 {
		writeErrJSON(env.stderr, "usage: fdbase ontology plan <file> [--server <url>] [--space <slug>] [--current <old.yaml>] [--overlay <tenant.json>]")
		return ExitBadArgs
	}

	_, rawIncoming, incomingSchema, err := readBoundedOntologyFile(pos[0])
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	// Offline local diff mode when --local or --current or --overlay is specified.
	if *localFlag || strings.TrimSpace(*currentFlag) != "" || strings.TrimSpace(*overlayFlag) != "" {
		var curSchema *extsdk.OntologySchema
		if strings.TrimSpace(*currentFlag) != "" {
			_, _, cs, cErr := readBoundedOntologyFile(*currentFlag)
			if cErr != nil {
				writeErrJSON(env.stderr, fmt.Sprintf("read --current ontology: %v", cErr))
				return ExitBadArgs
			}
			curSchema = cs
		}
		var tenantOverlay map[string]any
		if ovPath := strings.TrimSpace(*overlayFlag); ovPath != "" {
			linfo, lErr := os.Lstat(ovPath)
			if lErr != nil {
				writeErrJSON(env.stderr, fmt.Sprintf("stat --overlay: %v", lErr))
				return ExitBadArgs
			}
			if !linfo.Mode().IsRegular() {
				writeErrJSON(env.stderr, fmt.Sprintf("--overlay %q is not a regular file", ovPath))
				return ExitBadArgs
			}
			ovRaw, oErr := readBoundedRegularFile(ovPath, linfo, maxOntologyFileBytes)
			if oErr != nil {
				writeErrJSON(env.stderr, fmt.Sprintf("read --overlay: %v", oErr))
				return ExitBadArgs
			}
			if err := json.Unmarshal(ovRaw, &tenantOverlay); err != nil {
				writeErrJSON(env.stderr, fmt.Sprintf("parse --overlay JSON: %v", err))
				return ExitBadArgs
			}
		}
		diff := fitout.PlanOntologyTransition(curSchema, incomingSchema, tenantOverlay)
		if opts.format == "json" {
			return emitJSON(env, diff, ExitOK)
		}
		return writeOntologyDiffTable(env, diff)
	}

	payload, err := json.Marshal(map[string]any{
		"schema": incomingSchema,
		"raw":    string(rawIncoming),
	})
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	spaceSlug := strings.TrimSpace(*spaceFlag)
	if spaceSlug == "" {
		spaceSlug = strings.TrimSpace(env.getenv("FDBASE_SPACE"))
	}
	if spaceSlug == "" {
		writeErrJSON(env.stderr, "usage: fdbase ontology plan <file> --space <slug> [--server <url>] (or use --local/--current for offline diff)")
		return ExitBadArgs
	}
	targetURL := opts.gatewayURL + "/api/v1/ontology/spaces/" + urlPathEscapeSegment(spaceSlug) + "/schemas/plan"
	return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, targetURL, payload, nil)
}

func writeOntologyDiffTable(env cliEnv, diff *fitout.OntologyDiff) int {
	var buf bytes.Buffer
	tw := tabwriter.NewWriter(&buf, 0, 4, 2, ' ', 0)
	fmt.Fprintf(tw, "NAMESPACE\t%s\n", diff.Namespace)
	fmt.Fprintf(tw, "SAFE_NON_DESTRUCTIVE\t%v\n", diff.SafeNonDestructive)
	fmt.Fprintf(tw, "ADDED_OBJECTS\t%s\n", strings.Join(diff.AddedObjects, ", "))
	fmt.Fprintf(tw, "UPDATED_OBJECTS\t%s\n", strings.Join(diff.UpdatedObjects, ", "))
	fmt.Fprintf(tw, "ADDED_ACTIONS\t%s\n", strings.Join(diff.AddedActions, ", "))
	fmt.Fprintf(tw, "UPDATED_ACTIONS\t%s\n", strings.Join(diff.UpdatedActions, ", "))
	fmt.Fprintf(tw, "PRESERVED_TENANT_OVERRIDES\t%s\n", strings.Join(diff.PreservedTenantOverrides, ", "))
	_ = tw.Flush()
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}

func cmdOntologyApply(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ontology apply", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	serverFlag := fs.String("server", "", "Override FDBase gateway base URL (alias for --url)")
	spaceFlag := fs.String("space", "", "Target Space slug")
	dryRunFlag := fs.Bool("dry-run", false, "Preview ontology changes without applying")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	opts, err = cf.apply(opts, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if srv := strings.TrimSpace(*serverFlag); srv != "" {
		opts.gatewayURL = strings.TrimRight(srv, "/")
	}
	if len(pos) != 1 {
		writeErrJSON(env.stderr, "usage: fdbase ontology apply <file> [--server <url>] [--space <slug>] [--dry-run]")
		return ExitBadArgs
	}

	_, rawIncoming, incomingSchema, err := readBoundedOntologyFile(pos[0])
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	payload, err := json.Marshal(map[string]any{
		"schema": incomingSchema,
		"raw":    string(rawIncoming),
	})
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	spaceSlug := strings.TrimSpace(*spaceFlag)
	if spaceSlug == "" {
		spaceSlug = strings.TrimSpace(env.getenv("FDBASE_SPACE"))
	}
	if spaceSlug == "" {
		writeErrJSON(env.stderr, "usage: fdbase ontology apply <file> --space <slug> [--server <url>] [--dry-run]")
		return ExitBadArgs
	}

	method := http.MethodPut
	endpoint := "/api/v1/ontology/spaces/" + urlPathEscapeSegment(spaceSlug) + "/schemas"
	if *dryRunFlag {
		method = http.MethodPost
		endpoint += "/plan"
	}
	return doGatewayFormatted(ctx, env, opts, "json", method, opts.gatewayURL+endpoint, payload, nil)
}

func urlPathEscapeSegment(seg string) string {
	return strings.NewReplacer("/", "%2F", "?", "%3F", "#", "%23", " ", "%20").Replace(seg)
}

func cmdOntologyCodegen(env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ontology codegen", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	langFlag := fs.String("lang", "", "Target SDK language: ts | python | go (required)")
	outFlag := fs.String("out", "", "Output directory for generated OSDK files (required)")
	pkgFlag := fs.String("package", "", "Optional Go package name override (only for --lang go)")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	opts, err = cf.apply(opts, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) != 1 || strings.TrimSpace(*langFlag) == "" || strings.TrimSpace(*outFlag) == "" {
		writeErrJSON(env.stderr, "usage: fdbase ontology codegen <file> --lang <ts|python|go> --out <dir>")
		return ExitBadArgs
	}

	lang, err := osdkgen.ParseLanguage(*langFlag)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	_, _, schema, err := readBoundedOntologyFile(pos[0])
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	res, err := osdkgen.Generate(schema, lang, strings.TrimSpace(*outFlag), osdkgen.Options{
		PackageName: strings.TrimSpace(*pkgFlag),
	})
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	if opts.format == "json" {
		return emitJSON(env, res, ExitOK)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Generated %s OSDK for ontology %q in %s\n", res.Language, res.Namespace, res.OutDir)
	for _, f := range res.Files {
		fmt.Fprintf(&buf, "  - %s (%d bytes, sha256=%s)\n", f.Path, f.Bytes, f.SHA256[:12])
	}
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return ExitOK
}
