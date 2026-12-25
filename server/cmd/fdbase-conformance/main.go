package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
)

const (
	exitPass = 0
	exitFail = 1
)

type cliEnv struct {
	stdout     io.Writer
	stderr     io.Writer
	httpClient *http.Client
}

func main() {
	env := cliEnv{
		stdout: os.Stdout,
		stderr: os.Stderr,
	}
	os.Exit(run(context.Background(), os.Args[1:], env))
}

func run(ctx context.Context, args []string, env cliEnv) int {
	if env.stdout == nil {
		env.stdout = os.Stdout
	}
	if env.stderr == nil {
		env.stderr = os.Stderr
	}

	// Support global flags before subcommand (e.g., --json host --url ...).
	globalJSON := false
	globalMD := false
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch args[0] {
		case "-h", "--help":
			printUsage(env.stdout)
			return exitPass
		case "-v", "--version":
			fmt.Fprintf(env.stdout, "fdbase-conformance %s\n", config.Version)
			return exitPass
		case "--json":
			globalJSON = true
			args = args[1:]
		case "--markdown", "--md":
			globalMD = true
			args = args[1:]
		default:
			fmt.Fprintf(env.stderr, "error: unknown global flag %q\n\n", args[0])
			printUsage(env.stderr)
			return exitFail
		}
	}

	if len(args) == 0 {
		printUsage(env.stderr)
		return exitFail
	}

	subcmd := args[0]
	subArgs := args[1:]

	switch subcmd {
	case "help", "-h", "--help":
		printUsage(env.stdout)
		return exitPass
	case "version":
		fmt.Fprintf(env.stdout, "fdbase-conformance %s\n", config.Version)
		return exitPass
	case "host":
		return runHostCommand(ctx, subArgs, globalJSON, globalMD, env)
	case "manifest":
		return runManifestCommand(subArgs, globalJSON, globalMD, env)
	case "fitout":
		return runFitoutCommand(ctx, subArgs, globalJSON, globalMD, env)
	case "openapi":
		return runOpenAPICommand(subArgs, globalJSON, globalMD, env)
	case "ontology":
		return runOntologyCommand(subArgs, globalJSON, globalMD, env)
	case "wire":
		return runWireCommand(subArgs, globalJSON, globalMD, env)
	default:
		fmt.Fprintf(env.stderr, "error: unknown subcommand %q\n\n", subcmd)
		printUsage(env.stderr)
		return exitFail
	}
}

func emitReport(env cliEnv, rep *Report, jsonOut, mdOut bool) int {
	switch {
	case jsonOut:
		if err := writeReportJSON(env.stdout, rep); err != nil {
			fmt.Fprintf(env.stderr, "error: encode json report: %v\n", err)
			return exitFail
		}
	case mdOut:
		writeReportMarkdown(env.stdout, rep)
	default:
		writeReportTable(env.stdout, rep)
	}
	if rep.Passed {
		return exitPass
	}
	return exitFail
}

func runHostCommand(ctx context.Context, args []string, globalJSON, globalMD bool, env cliEnv) int {
	fs := flag.NewFlagSet("host", flag.ContinueOnError)
	fs.SetOutput(env.stderr)

	var (
		rawURL        string
		token         string
		cookie        string
		profile       string
		timeout       time.Duration
		minExtensions int
		liveVerify    bool
		jsonOut       bool
		mdOut         bool
	)
	fs.StringVar(&rawURL, "url", "", "Target FDBase host base URL (e.g. http://127.0.0.1:8080)")
	fs.StringVar(&token, "token", "", "Bearer API token (fdb_...) for authenticated checks")
	fs.StringVar(&cookie, "cookie", "", "Session cookie header or fdbase_session token value")
	fs.StringVar(&profile, "profile", HostProfileFlagship, "Host conformance profile: core (microkernel + extensions + ui-manifest) or flagship (full distribution, default)")
	fs.DurationVar(&timeout, "timeout", 15*time.Second, "HTTP request timeout")
	fs.IntVar(&minExtensions, "min-extensions", 0, "Minimum number of valid registered external extensions expected on /api/v1/extensions (default 0)")
	fs.BoolVar(&liveVerify, "live-verify", false, "Exercise live authenticated ui-manifest, MCP initialize+tools/list, resources/resolve, and negative auth/cross-space isolation checks")
	fs.BoolVar(&jsonOut, "json", globalJSON, "Emit machine-readable JSON conformance report")
	fs.BoolVar(&mdOut, "markdown", globalMD, "Emit Markdown certification report")
	fs.BoolVar(&mdOut, "md", globalMD, "Alias for --markdown")

	normalizedArgs := reorderFlagsFirst(args, map[string]bool{
		"--url": true, "-url": true,
		"--token": true, "-token": true,
		"--cookie": true, "-cookie": true,
		"--profile": true, "-profile": true,
		"--timeout": true, "-timeout": true,
		"--min-extensions": true, "-min-extensions": true,
	})
	if err := fs.Parse(normalizedArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitPass
		}
		return exitFail
	}
	if globalJSON {
		jsonOut = true
	}
	if globalMD {
		mdOut = true
	}

	if rawURL == "" && fs.NArg() > 0 {
		rawURL = fs.Arg(0)
	}
	baseURL, err := validateBaseURL(rawURL)
	if err != nil {
		fmt.Fprintf(env.stderr, "error: %v\n", err)
		return exitFail
	}

	normProfile, pErr := normalizeHostProfile(profile)
	if pErr != nil {
		fmt.Fprintf(env.stderr, "error: %v\n", pErr)
		return exitFail
	}

	rep := runHostSuite(ctx, hostConfig{
		BaseURL:       baseURL,
		Token:         token,
		Cookie:        cookie,
		Profile:       normProfile,
		Timeout:       timeout,
		MinExtensions: minExtensions,
		LiveVerify:    liveVerify,
		HTTPClient:    env.httpClient,
	})

	return emitReport(env, rep, jsonOut, mdOut)
}

func runManifestCommand(args []string, globalJSON, globalMD bool, env cliEnv) int {
	fs := flag.NewFlagSet("manifest", flag.ContinueOnError)
	fs.SetOutput(env.stderr)

	var jsonOut, mdOut bool
	fs.BoolVar(&jsonOut, "json", globalJSON, "Emit machine-readable JSON certification report")
	fs.BoolVar(&mdOut, "markdown", globalMD, "Emit Markdown certification report")
	fs.BoolVar(&mdOut, "md", globalMD, "Alias for --markdown")

	normalizedArgs := reorderFlagsFirst(args, nil)
	if err := fs.Parse(normalizedArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitPass
		}
		return exitFail
	}
	if globalJSON {
		jsonOut = true
	}
	if globalMD {
		mdOut = true
	}

	if fs.NArg() != 1 {
		fmt.Fprintln(env.stderr, "error: manifest requires exactly one path argument: fdbase-conformance manifest <path/to/fdbase-extension.json>")
		return exitFail
	}

	rep := runManifestFileSuite(fs.Arg(0))
	return emitReport(env, rep, jsonOut, mdOut)
}

func runFitoutCommand(ctx context.Context, args []string, globalJSON, globalMD bool, env cliEnv) int {
	fs := flag.NewFlagSet("fitout", flag.ContinueOnError)
	fs.SetOutput(env.stderr)

	var (
		pubKey      string
		requireSig  bool
		coreVersion string
		liveVerify  bool
		rawURL     string
		token      string
		cookie     string
		spaceID    string
		timeout    time.Duration
		jsonOut    bool
		mdOut      bool
	)
	fs.StringVar(&pubKey, "pubkey", "", "Ed25519 public key file path or raw base64 string for .fdbpkg signature verification")
	fs.BoolVar(&requireSig, "require-signature", false, "Require valid Ed25519 signature when certifying a .fdbpkg archive")
	fs.StringVar(&coreVersion, "core-version", "", "Optional host core SemVer (e.g. 0.3.0) to enforce fitout.json requires_core_version compatibility")
	fs.BoolVar(&liveVerify, "live-verify", false, "Verify fit-out compatibility and dry-run transition plan against a live FDBase control plane")
	fs.StringVar(&rawURL, "url", "", "Target FDBase host base URL for --live-verify (e.g. http://127.0.0.1:8080)")
	fs.StringVar(&token, "token", "", "Bearer API token (fdb_...) for --live-verify")
	fs.StringVar(&cookie, "cookie", "", "Session cookie header or fdbase_session token value for --live-verify")
	fs.StringVar(&spaceID, "space-id", "", "Optional target space ID for --live-verify plan check")
	fs.DurationVar(&timeout, "timeout", 15*time.Second, "HTTP request timeout for --live-verify")
	fs.BoolVar(&jsonOut, "json", globalJSON, "Emit machine-readable JSON certification report")
	fs.BoolVar(&mdOut, "markdown", globalMD, "Emit Markdown certification report")
	fs.BoolVar(&mdOut, "md", globalMD, "Alias for --markdown")

	normalizedArgs := reorderFlagsFirst(args, map[string]bool{
		"--pubkey": true, "-pubkey": true,
		"--core-version": true, "-core-version": true,
		"--url": true, "-url": true,
		"--token": true, "-token": true,
		"--cookie": true, "-cookie": true,
		"--space-id": true, "-space-id": true,
		"--timeout": true, "-timeout": true,
	})
	if err := fs.Parse(normalizedArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitPass
		}
		return exitFail
	}
	if globalJSON {
		jsonOut = true
	}
	if globalMD {
		mdOut = true
	}

	if fs.NArg() != 1 {
		fmt.Fprintln(env.stderr, "error: fitout requires exactly one path argument: fdbase-conformance fitout <bundle-dir|bundle.fdbpkg|path/to/fdbase-extension.json> [--pubkey <path-or-b64>] [--require-signature] [--live-verify --url <host> --token <tok>]")
		return exitFail
	}

	rep := runFitoutTargetSuite(fs.Arg(0), fitoutSuiteOptions{
		Context:          ctx,
		PubKey:           pubKey,
		RequireSignature: requireSig,
		CoreVersion:      coreVersion,
		LiveVerify:       liveVerify,
		BaseURL:          rawURL,
		Token:            token,
		Cookie:           cookie,
		SpaceID:          spaceID,
		Timeout:          timeout,
		HTTPClient:       env.httpClient,
	})
	return emitReport(env, rep, jsonOut, mdOut)
}

func runOpenAPICommand(args []string, globalJSON, globalMD bool, env cliEnv) int {
	fs := flag.NewFlagSet("openapi", flag.ContinueOnError)
	fs.SetOutput(env.stderr)

	var (
		profile string
		jsonOut bool
		mdOut   bool
	)
	fs.StringVar(&profile, "profile", HostProfileFlagship, "OpenAPI conformance profile: core or flagship (default)")
	fs.BoolVar(&jsonOut, "json", globalJSON, "Emit machine-readable JSON certification report")
	fs.BoolVar(&mdOut, "markdown", globalMD, "Emit Markdown certification report")
	fs.BoolVar(&mdOut, "md", globalMD, "Alias for --markdown")

	normalizedArgs := reorderFlagsFirst(args, map[string]bool{
		"--profile": true, "-profile": true,
	})
	if err := fs.Parse(normalizedArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitPass
		}
		return exitFail
	}
	if globalJSON {
		jsonOut = true
	}
	if globalMD {
		mdOut = true
	}

	normProfile, pErr := normalizeHostProfile(profile)
	if pErr != nil {
		fmt.Fprintf(env.stderr, "error: %v\n", pErr)
		return exitFail
	}
	if fs.NArg() != 1 {
		fmt.Fprintln(env.stderr, "error: openapi requires exactly one path argument: fdbase-conformance openapi <path/to/openapi.json>")
		return exitFail
	}

	rep := runOpenAPIFileSuite(fs.Arg(0), normProfile)
	return emitReport(env, rep, jsonOut, mdOut)
}

// reorderFlagsFirst moves flags before positional arguments so callers can pass
// `--json` either before or after positional args (e.g., `manifest ext.json --json`).
func reorderFlagsFirst(args []string, valueFlags map[string]bool) []string {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if strings.HasPrefix(arg, "-") && arg != "-" {
			flags = append(flags, arg)
			if !strings.Contains(arg, "=") && valueFlags[arg] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
			continue
		}
		positional = append(positional, arg)
	}
	return append(flags, positional...)
}

func printUsage(w io.Writer) {
	fmt.Fprint(w, `fdbase-conformance — FDBase Open Standard Automated Conformance Suite

Usage:
  fdbase-conformance host --url <baseURL> [--profile core|flagship] [--token <api_token>] [--cookie <cookie>] [--live-verify] [--min-extensions <n>] [--timeout 15s] [--json|--markdown]
  fdbase-conformance manifest <path/to/fdbase-extension.json> [--json|--markdown]
  fdbase-conformance fitout <bundle-dir|bundle.fdbpkg|path/to/fdbase-extension.json> [--pubkey <path-or-b64>] [--require-signature] [--live-verify --url <host> --token <tok>] [--json|--markdown]
  fdbase-conformance openapi <path/to/openapi.json> [--profile core|flagship] [--json|--markdown]
  fdbase-conformance ontology <path/to/ontology.yaml|dir> [--json|--markdown]
  fdbase-conformance wire [--json|--markdown]
  fdbase-conformance version

Suites:
  host       Verify an FDBase distribution for "FDBase Compatible" certification:
               1. Probes & Prometheus /metrics (/api/v1/healthz, /api/v1/readyz, /metrics)
               2. OpenAPI 3.1 contract (/openapi.json with core paths)
               3. Zero-FOUC bilingual white-label contract (/api/v1/brand & GET /)
               4. Cold-start setup & auth boundary (/api/v1/setup/status & /api/v1/auth/me)
               5. Open extension registry (/api/v1/extensions via extsdk.ManifestV2.Validate)
               6. Local protocol invariants (fdb:// URI, AbstractCardIR <=32B token, CloudEvents v1.0, Reverse WS JSON-RPC 2.0, Wire v2 Ecosystem & Host-RPC)

  wire       Verify Wire v2 ecosystem & Host-RPC protocol invariants (offline deterministic vectors):
               - 13 canonical primitives: event.emit, trigger.{enable,disable,poll}, tool.options, host.kv.*, host.file.{upload_inline,presign_upload,commit}, host.llm.invoke, host.credential.refresh
               - Adversarial negative vectors: namespace spoofing, recursion depth cap, 1 MiB KV / 4 MiB inline file ceilings, tenant/space/plugin isolation, replay defense & secret redaction

  manifest   Verify an extension manifest for "Works with FDBase" certification (Gold / Silver / Fail):
               - schemaVersion ("fdbase.ext/v2"), extsdk.ParseManifestV2 + Validate()
               - Capabilities (provides) & 12-slot UI contract, fdb:// URI pattern safety
               - License & runtime tier boundary, channel <=32B callback token & Reverse WS JSON-RPC 2.0 contract
               - Gold criteria: bilingual i18n, least-privilege permissions, unified /api/v1/ext/channels/{slug}/ws endpoint, x-secret hygiene

Exit Codes:
  0  All required conformance checks passed
  1  One or more required checks failed (or invalid CLI invocation)
`)
}
