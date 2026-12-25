package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"
	"unicode/utf8"

	"github.com/fdbase/fdbase/server/internal/config"
)

const (
	// MaxInlineStdoutBytes is the hard inline stdout threshold (12 KiB).
	// Any payload larger than this is automatically spilled to $TMPDIR/fdbase-out/*.json.
	MaxInlineStdoutBytes = 12288

	defaultRequestTimeout  = 30 * time.Second
	defaultTransferTimeout = 10 * time.Minute

	defaultMaxResponseBodyBytes int64 = 32 << 20  // 32 MiB bounded API response cap
	defaultMaxDownloadBytes     int64 = 512 << 20 // 512 MiB bounded streaming download cap
	maxRunTokenFileBytes        int64 = 16 * 1024 // 16 KiB max run token file size

	// Deterministic CLI exit codes per ARCHITECTURE.md §6.1.
	ExitOK              = 0
	ExitServerError     = 1
	ExitBadArgs         = 2
	ExitForbidden       = 3
	ExitNotFound        = 4
	ExitConflict        = 5
	ExitApprovalPending = 10
)

type cliEnv struct {
	getenv           func(string) string
	stdin            io.Reader
	stdout           io.Writer
	stderr           io.Writer
	httpClient       *http.Client
	tmpDir           string
	maxResponseBytes int64
}

type spillEnvelope struct {
	Truncated  bool   `json:"truncated"`
	Bytes      int    `json:"bytes"`
	LimitBytes int    `json:"limit_bytes"`
	OutputPath string `json:"output_path"`
	Preview    string `json:"preview"`
	Hint       string `json:"hint"`
}

type doctorCheck struct {
	Name    string `json:"name"`
	Status  string `json:"status"` // ok | warn | fail | skipped
	Detail  string `json:"detail,omitempty"`
	Latency string `json:"latency,omitempty"`
}

type doctorReport struct {
	Status     string        `json:"status"` // ok | degraded | fail
	GatewayURL string        `json:"gateway_url"`
	TokenSrc   string        `json:"token_source"`
	Timestamp  string        `json:"timestamp"`
	Checks     []doctorCheck `json:"checks"`
}

func main() {
	env := cliEnv{
		getenv: os.Getenv,
		stdin:  os.Stdin,
		stdout: os.Stdout,
		stderr: os.Stderr,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
		},
		tmpDir: os.TempDir(),
	}
	code := run(context.Background(), os.Args[1:], env)
	os.Exit(code)
}

type cliOptions struct {
	gatewayURL string
	token      string
	format     string // "", "json", "table"
	timeout    time.Duration
}

type commonFlagValues struct {
	gateway *string
	url     *string
	token   *string
	asJSON  *bool
	asTable *bool
	format  *string
	timeout *time.Duration
}

func bindCommonFlags(fs *flag.FlagSet, includeJSON bool) *commonFlagValues {
	cf := &commonFlagValues{
		gateway: fs.String("gateway", "", "Override FDBase gateway base URL"),
		url:     fs.String("url", "", "Override FDBase gateway base URL (alias for --gateway)"),
		token:   fs.String("token", "", "Override bearer API/run token"),
		asTable: fs.Bool("table", false, "Render human-friendly aligned table output"),
		format:  fs.String("format", "", "Output format: json or table"),
		timeout: fs.Duration("timeout", 0, "Override HTTP request timeout (e.g. 60s, 5m)"),
	}
	if includeJSON {
		cf.asJSON = fs.Bool("json", false, "Render raw JSON output")
	}
	return cf
}

func (cf *commonFlagValues) apply(base cliOptions, getenv func(string) string) (cliOptions, error) {
	out := base
	overrideURL := strings.TrimSpace(*cf.url)
	if overrideURL == "" {
		overrideURL = strings.TrimSpace(*cf.gateway)
	}
	if overrideURL != "" {
		out.gatewayURL = resolveGatewayURL(overrideURL, getenv)
	}
	if tok := strings.TrimSpace(*cf.token); tok != "" {
		out.token = tok
	}
	if cf.asJSON != nil && *cf.asJSON {
		out.format = "json"
	}
	if *cf.asTable {
		out.format = "table"
	}
	if f := strings.ToLower(strings.TrimSpace(*cf.format)); f != "" {
		if f != "json" && f != "table" {
			return out, fmt.Errorf("invalid --format %q (expected json or table)", *cf.format)
		}
		out.format = f
	}
	if cf.timeout != nil && *cf.timeout != 0 {
		if *cf.timeout < 0 {
			return out, fmt.Errorf("invalid --timeout %s (must be positive)", cf.timeout.String())
		}
		out.timeout = *cf.timeout
	}
	return out, nil
}

type boolFlag interface {
	IsBoolFlag() bool
}

// parseInterspersedFlags allows flags to appear before or after positional arguments
// (e.g. `fdbase erp query conn_1 --sql "SELECT 1" --json`), while respecting `--`.
func parseInterspersedFlags(fs *flag.FlagSet, args []string) ([]string, error) {
	flagArgs := make([]string, 0, len(args))
	positionals := make([]string, 0, len(args))

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positionals = append(positionals, args[i+1:]...)
			break
		}
		if strings.HasPrefix(arg, "-") && len(arg) > 1 {
			trimmed := strings.TrimLeft(arg, "-")
			name := trimmed
			hasEq := false
			if eqIdx := strings.IndexByte(trimmed, '='); eqIdx >= 0 {
				name = trimmed[:eqIdx]
				hasEq = true
			}
			f := fs.Lookup(name)
			if f == nil {
				// Forward unknown flag so FlagSet.Parse emits the standard error.
				flagArgs = append(flagArgs, arg)
				continue
			}
			flagArgs = append(flagArgs, arg)
			if !hasEq {
				isBool := false
				if bf, ok := f.Value.(boolFlag); ok && bf.IsBoolFlag() {
					isBool = true
				}
				if !isBool && i+1 < len(args) {
					i++
					flagArgs = append(flagArgs, args[i])
				}
			}
			continue
		}
		positionals = append(positionals, arg)
	}

	if err := fs.Parse(flagArgs); err != nil {
		return nil, err
	}
	positionals = append(positionals, fs.Args()...)
	return positionals, nil
}

func run(ctx context.Context, args []string, env cliEnv) int {
	if env.getenv == nil {
		env.getenv = os.Getenv
	}
	if env.httpClient == nil {
		env.httpClient = &http.Client{Timeout: 30 * time.Second}
	}
	if env.tmpDir == "" {
		env.tmpDir = os.TempDir()
	}

	globalFS := flag.NewFlagSet("fdbase", flag.ContinueOnError)
	globalFS.SetOutput(env.stderr)
	globalCF := bindCommonFlags(globalFS, true)
	if err := globalFS.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printUsage(env.stderr)
			return ExitOK
		}
		return ExitBadArgs
	}

	rest := globalFS.Args()
	if len(rest) == 0 {
		printUsage(env.stderr)
		return ExitBadArgs
	}

	opts := cliOptions{
		gatewayURL: resolveGatewayURL("", env.getenv),
	}
	var err error
	opts, err = globalCF.apply(opts, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	cmd := rest[0]
	subArgs := rest[1:]

	switch cmd {
	case "help", "-h", "--help":
		printUsage(env.stdout)
		return ExitOK
	case "version":
		return cmdVersion(env)
	case "login":
		return cmdLogin(ctx, env, opts, subArgs)
	case "logout":
		return cmdLogout(ctx, env, opts, subArgs)
	case "whoami":
		return cmdWhoami(ctx, env, opts, subArgs)
	case "health":
		return cmdHealth(ctx, env, opts, subArgs)
	case "doctor":
		return cmdDoctor(ctx, env, opts, subArgs)
	case "space":
		return cmdSpace(ctx, env, opts, subArgs)
	case "kb":
		return cmdKB(ctx, env, opts, subArgs)
	case "search":
		return cmdSearch(ctx, env, opts, subArgs)
	case "resolve":
		return cmdResolve(ctx, env, opts, subArgs)
	case "table":
		return cmdTable(ctx, env, opts, subArgs)
	case "approve", "approval":
		return cmdApprove(ctx, env, opts, subArgs)
	case "ext":
		return cmdExt(ctx, env, opts, subArgs)
	case "fitout":
		return cmdFitout(ctx, env, opts, subArgs)
	case "ontology":
		return cmdOntology(ctx, env, opts, subArgs)
	case "eval":
		return cmdEval(ctx, env, opts, subArgs)
	case "cluster":
		return cmdCluster(ctx, env, opts, subArgs)
	case "update":
		return cmdUpdate(ctx, env, opts, subArgs)
	case "backup":
		return cmdBackup(ctx, env, opts, subArgs)
	case "workflow":
		return cmdWorkflow(ctx, env, opts, subArgs)
	case "project":
		return cmdProject(ctx, env, opts, subArgs)
	case "git":
		return cmdGit(ctx, env, opts, subArgs)
	case "meeting":
		return cmdMeeting(ctx, env, opts, subArgs)
	case "collab":
		return cmdCollab(ctx, env, opts, subArgs)
	case "cloud":
		return cmdCloud(ctx, env, opts, subArgs)
	case "app":
		return cmdApp(ctx, env, opts, subArgs)
	case "erp":
		return cmdERP(ctx, env, opts, subArgs)
	case "sqpkg":
		return cmdSQPKG(ctx, env, opts, subArgs)
	case "node":
		return cmdNode(ctx, env, opts, subArgs)
	case "mcp":
		return cmdMCP(ctx, env, opts, subArgs)
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown command: %s", cmd))
		printUsage(env.stderr)
		return ExitBadArgs
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `fdbase - FDBase pure-HTTP AI & ops CLI (zero DB dependency)

Usage:
  fdbase [--url <url>] [--token <tok>] [--json|--table] <command> [subcommand] [flags]

Core Commands (M2/M3):
  version                                         Print CLI version and runtime info
  login [--url <url>] --token-stdin               Authenticate and store PAT in OS Keychain or 0600 credentials file
  logout [--url <url>]                            Revoke current PAT on server and clear local credentials
  whoami [--url <url>]                            Print active gateway URL, token source, user, and org
  health                                          Check FDBase control plane liveness (/api/v1/health)
  doctor [--local-only]                           Run gateway, auth, permissions, and tool diagnostics
  space list                                      List accessible spaces
  space ls <slug> [path]                          List files in a space
  space read <slug> <path>                        Read a text file in a space
  kb search [--space <slug>] [--limit N] <query>  Search unified KB (files/code/issues)
  search [--space <slug>] [--types <csv>] [--limit N] <query>  Federated global search (/api/v1/search)
  resolve <fdb://...>                             Resolve canonical fdb:// resource URI (/api/v1/resources/resolve)
  table list [--space <slug>]                     List tables
  table schema <table_id>                         Inspect table schema (fields & views)
  table query [--filter <json>] [--limit N] <id>  Query table records
  table propose-upsert --json '<payload>' <id>    Stage AI/bulk upsert batch
  table commit --json '<payload>' <id>            Commit a staged batch
  table undo <table_id> <batch_id>                Undo a committed batch atomically
  approve|approval list [--status <st>] [--space <slug>]  List HITL approval requests
  approve|approval status <approval_id>                   Check an approval request status
  approve|approval request --action <k> --summary <text>  Create L3 HITL approval (HTTP 202 -> exit 10)
  approve|approval decide --decision <d> <approval_id>    Approve or reject a pending request

Platform, Extension & Module Commands (M4-M8):
  ext list                                                List registered FDBase extensions and health
  fitout <init|keygen|pack|verify|list|plan|install|releases|rollback|uninstall>  Layer 4 Fit-Out toolchain & lifecycle
  ontology <validate|plan|apply|codegen>                  Open Enterprise Ontology validation, diff, apply & OSDK codegen
  eval run <suite.yaml|dir> [--ontology <file>]           Sandboxed AI Ontology evaluation runner (fdbase.eval/v1)
  cluster status                                          Inspect HA node ID, control bus, and peers
  update check [--cached] [--json|--table]                Check for signed FDBase updates (/api/v1/system/update)
  update plan [--target <ver>] [--json|--table]           Show multi-hop upgrade plan, risk, and commands
  update import <bundle.fdbpkg> [--json]                  Upload and verify an air-gapped .fdbpkg bundle
  backup create [--label <t>] [--require-full-dump]       Create a PG17 backup archive (/api/v1/ops/backups)
  backup list [--json|--table]                            List PG17 backup archives
  backup verify <id> [--json]                             Verify SHA-256 and archive integrity of a backup
  node list                                               List heterogeneous compute pool nodes
  mcp [--endpoint <url>] [--server <url>] [--token <tok>] Run stdio-to-Streamable-HTTP MCP bridge (/api/v1/mcp)
  workflow list --space <slug>                            List space workflows
  workflow trigger <id> [--input '{}']                    Trigger a workflow run
  project list --space <slug>                             List projects in a space
  project context <id> [--query <q>] [--budget <n>]       Assemble deterministic Context Pack IR
  git list --space <slug>                                 List bound Git KB repositories
  git sync <repoId> [--ref <ref>] [--force-full]          Trigger Git mirror & index sync
  meeting list --space <slug> [--limit N]                 List space meetings
  collab backlinks --space <slug> [--uri <fdb://...>]     Inspect fdb:// backlink graph
  collab comment --space <slug> --uri <fdb://...> --body <text>  Create anchored comment
  cloud stores --space <slug>                             List mounted cloud asset stores
  cloud conflicts --space <slug>                          List cloud asset conflict copies
  app list [--space <slug>]                               List Dev Studio applications
  app publish <appId> --version <v> [--payload '{}']      Publish immutable application release
  app rollback <appId> [--version <v>]                    Roll back application release (1s)
  erp query <connectorId> --sql <SELECT ...>              Execute read-only whitelisted ERP query
  sqpkg export --space <slug> --out <file.sqpkg.zip>      Export declarative SQPKG archive
  sqpkg import --space <slug> --file <file.sqpkg.zip>     Security-scan and import SQPKG archive

Global Flags:
  --url, --gateway <url>  Override FDBase gateway base URL
  --token <token>         Override bearer API/run token
  --json                  Output formatted JSON
  --table                 Output human-friendly aligned table
  --format <json|table>   Explicit output format

Environment:
  FDBASE_GATEWAY_URL       Gateway base URL (default: http://127.0.0.1:8080)
  FDBASE_URL               Alias for FDBASE_GATEWAY_URL
  FDBASE_RUN_TOKEN_FILE    Path to short-lived run token (highest env priority)
  FDBASE_RUN_TOKEN         Short-lived run token
  FDBASE_API_TOKEN         Long-lived API token (fdb_...)
  FDBASE_TOKEN             Alias for FDBASE_API_TOKEN

Exit Codes:
  0  Success                 4  Not found
  1  Server/network error    5  Optimistic lock conflict
  2  Bad arguments/schema   10  L3 HITL approval pending (HTTP 202)
  3  Unauthorized/forbidden`)
}

func resolveGatewayURL(override string, getenv func(string) string) string {
	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	for _, v := range []string{
		override,
		getenv("FDBASE_GATEWAY_URL"),
		getenv("FDBASE_URL"),
		getenv("FDBASE_PUBLIC_URL"),
	} {
		if s := strings.TrimSpace(v); s != "" {
			return strings.TrimRight(s, "/")
		}
	}
	if activeURL := readDesktopActiveServerURL(getenv); activeURL != "" {
		return activeURL
	}
	if savedURL := readDefaultCredentialURL(getenv); savedURL != "" {
		return savedURL
	}
	return "http://127.0.0.1:8080"
}

// readDesktopActiveServerURL reads only `server_url` from `~/.fdbase/desktop-active.json`
// as a zero-credential fallback when neither CLI flags nor environment variables specify a gateway.
// It deliberately never reads or parses any plaintext token fields.
func readDesktopActiveServerURL(getenv func(string) string) string {
	var home string
	if getenv != nil {
		home = strings.TrimSpace(getenv("HOME"))
		if home == "" {
			home = strings.TrimSpace(getenv("USERPROFILE"))
		}
	}
	if home == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".fdbase", "desktop-active.json"))
	if err != nil || len(raw) == 0 {
		return ""
	}
	var active struct {
		ServerURL string `json:"server_url"`
	}
	if err := json.Unmarshal(raw, &active); err != nil {
		return ""
	}
	candidate := strings.TrimSpace(active.ServerURL)
	if candidate == "" {
		return ""
	}
	parsed, err := url.Parse(candidate)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return ""
	}
	return strings.TrimRight(candidate, "/")
}

func readBoundedRegularFile(path string, linfo os.FileInfo, maxBytes int64) ([]byte, error) {
	if linfo.Size() > maxBytes {
		return nil, fmt.Errorf("file %q exceeds maximum allowed size (%d bytes)", path, maxBytes)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !finfo.Mode().IsRegular() || !os.SameFile(linfo, finfo) {
		return nil, fmt.Errorf("file %q changed or is not a regular file", path)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("file %q exceeds maximum allowed size (%d bytes)", path, maxBytes)
	}
	return data, nil
}

func readRunTokenFile(path string) (string, error) {
	linfo, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("read FDBASE_RUN_TOKEN_FILE %q: %w", path, err)
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("FDBASE_RUN_TOKEN_FILE %q must not be a symlink", path)
	}
	if !linfo.Mode().IsRegular() {
		return "", fmt.Errorf("FDBASE_RUN_TOKEN_FILE %q must be a regular file", path)
	}
	if runtime.GOOS != "windows" {
		perm := linfo.Mode().Perm()
		// Allow 0600/0400 (owner) and 0640/0440 (dual-UID shared group read); reject
		// group-write/exec and any world permissions.
		if perm&0o037 != 0 {
			return "", fmt.Errorf("FDBASE_RUN_TOKEN_FILE %q has unsafe mode %04o; expected 0600 or 0640", path, perm)
		}
	}
	b, readErr := readBoundedRegularFile(path, linfo, maxRunTokenFileBytes)
	if readErr != nil {
		return "", fmt.Errorf("read FDBASE_RUN_TOKEN_FILE %q: %w", path, readErr)
	}
	return strings.TrimSpace(string(b)), nil
}

func resolveToken(getenv func(string) string) (token string, source string, err error) {
	if getenv == nil {
		return "", "none", nil
	}
	if path := strings.TrimSpace(getenv("FDBASE_RUN_TOKEN_FILE")); path != "" {
		tok, readErr := readRunTokenFile(path)
		if readErr != nil {
			return "", "run_token_file", readErr
		}
		return tok, "run_token_file", nil
	}
	if v := strings.TrimSpace(getenv("FDBASE_RUN_TOKEN")); v != "" {
		return v, "run_token", nil
	}
	if v := strings.TrimSpace(getenv("FDBASE_API_TOKEN")); v != "" {
		return v, "api_token", nil
	}
	if v := strings.TrimSpace(getenv("FDBASE_TOKEN")); v != "" {
		return v, "api_token", nil
	}
	return "", "none", nil
}

func resolveTokenWithOverride(override string, getenv func(string) string) (string, string, error) {
	if tok := strings.TrimSpace(override); tok != "" {
		return tok, "cli_flag", nil
	}
	return resolveToken(getenv)
}

func mapHTTPStatusToExitCode(status int) int {
	switch status {
	case http.StatusOK, http.StatusCreated, http.StatusNoContent:
		return ExitOK
	case http.StatusAccepted:
		return ExitApprovalPending
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return ExitBadArgs
	case http.StatusUnauthorized, http.StatusForbidden:
		return ExitForbidden
	case http.StatusNotFound:
		return ExitNotFound
	case http.StatusConflict:
		return ExitConflict
	default:
		return ExitServerError
	}
}

func cmdVersion(env cliEnv) int {
	payload := map[string]string{
		"name":          "fdbase",
		"version":       config.Version,
		"commit":        config.Commit,
		"build_time":    config.BuildTime,
		"image_variant": config.ImageVariant,
		"deploy_mode":   config.DetectDeployMode(),
		"go_version":    runtime.Version(),
		"os":            runtime.GOOS,
		"arch":          runtime.GOARCH,
	}
	return emitJSON(env, payload, ExitOK)
}

func cmdHealth(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("health", flag.ContinueOnError)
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
	return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/health", nil)
}

func cmdDoctor(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	localOnly := fs.Bool("local-only", false, "Skip remote gateway checks")
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	gatewayURL := opts.gatewayURL
	tok, tokSrc, tokErr := resolveTokenForOrigin(opts.token, gatewayURL, env.getenv)
	report := doctorReport{
		Status:     "ok",
		GatewayURL: gatewayURL,
		TokenSrc:   tokSrc,
		Timestamp:  time.Now().UTC().Format(time.RFC3339),
		Checks:     make([]doctorCheck, 0, 8),
	}

	hasFail := false
	hasWarn := false

	// 1. Auth token check
	if tokErr != nil {
		report.Checks = append(report.Checks, doctorCheck{
			Name:   "auth_token",
			Status: "fail",
			Detail: tokErr.Error(),
		})
		hasFail = true
	} else {
		detail := "no token configured (anonymous/local)"
		if tok != "" {
			detail = fmt.Sprintf("resolved from %s (len=%d)", tokSrc, len(tok))
		}
		report.Checks = append(report.Checks, doctorCheck{
			Name:   "auth_token",
			Status: "ok",
			Detail: detail,
		})
	}

	// 2. Gateway health + system info
	if *localOnly {
		report.Checks = append(report.Checks, doctorCheck{
			Name:   "gateway_health",
			Status: "skipped",
			Detail: "--local-only specified",
		})
	} else {
		start := time.Now()
		status, body, err := performRequest(ctx, env, http.MethodGet, gatewayURL+"/api/v1/health", tok, nil)
		lat := time.Since(start).Round(time.Millisecond).String()
		if err != nil {
			report.Checks = append(report.Checks, doctorCheck{
				Name:    "gateway_health",
				Status:  "fail",
				Detail:  err.Error(),
				Latency: lat,
			})
			hasFail = true
		} else if status != http.StatusOK {
			report.Checks = append(report.Checks, doctorCheck{
				Name:    "gateway_health",
				Status:  "fail",
				Detail:  fmt.Sprintf("HTTP %d: %s", status, truncateString(strings.TrimSpace(string(body)), 160)),
				Latency: lat,
			})
			hasFail = true
		} else {
			report.Checks = append(report.Checks, doctorCheck{
				Name:    "gateway_health",
				Status:  "ok",
				Detail:  fmt.Sprintf("HTTP 200 %s", truncateString(strings.TrimSpace(string(body)), 160)),
				Latency: lat,
			})

			// Probe system info as supplementary diagnostic
			infoStatus, infoBody, infoErr := performRequest(ctx, env, http.MethodGet, gatewayURL+"/api/v1/system/info", tok, nil)
			if infoErr == nil && infoStatus == http.StatusOK {
				var info struct {
					StorageBackend string `json:"storage_backend"`
					DatabaseSet    bool   `json:"database_configured"`
					Version        string `json:"version"`
				}
				if json.Unmarshal(infoBody, &info) == nil {
					report.Checks = append(report.Checks, doctorCheck{
						Name:   "control_plane_info",
						Status: "ok",
						Detail: fmt.Sprintf("version=%s storage=%s db_configured=%t", info.Version, info.StorageBackend, info.DatabaseSet),
					})
					if strings.TrimSpace(info.Version) != "" {
						cliVer := strings.TrimPrefix(strings.TrimSpace(config.Version), "v")
						srvVer := strings.TrimPrefix(strings.TrimSpace(info.Version), "v")
						if cliVer == srvVer {
							report.Checks = append(report.Checks, doctorCheck{
								Name:   "cli_version_drift",
								Status: "ok",
								Detail: fmt.Sprintf("cli=%s matches server=%s", cliVer, srvVer),
							})
						} else {
							report.Checks = append(report.Checks, doctorCheck{
								Name:   "cli_version_drift",
								Status: "warn",
								Detail: fmt.Sprintf("version drift detected: cli=%s server=%s", cliVer, srvVer),
							})
							hasWarn = true
						}
					}
				}
			}

			// Probe system update status (best-effort; skipped if unauthorized or unavailable).
			updStatus, updBody, updErr := performRequest(ctx, env, http.MethodGet, gatewayURL+"/api/v1/system/update", tok, nil)
			if updErr == nil && updStatus == http.StatusOK {
				var upd struct {
					CurrentVersion  string `json:"current_version"`
					LatestVersion   string `json:"latest_version"`
					UpdateAvailable bool   `json:"update_available"`
					CurrentYanked   bool   `json:"current_yanked"`
					OfflineMode     bool   `json:"offline_mode"`
					Urgency         string `json:"urgency"`
					DeployMode      string `json:"deploy_mode"`
				}
				if json.Unmarshal(updBody, &upd) == nil {
					switch {
					case upd.CurrentYanked:
						report.Checks = append(report.Checks, doctorCheck{
							Name:   "update_status",
							Status: "warn",
							Detail: fmt.Sprintf("current version %s is YANKED (upgrade to %s)", upd.CurrentVersion, upd.LatestVersion),
						})
						hasWarn = true
					case upd.Urgency == "immediate":
						report.Checks = append(report.Checks, doctorCheck{
							Name:   "update_status",
							Status: "warn",
							Detail: fmt.Sprintf("immediate security update available: %s -> %s", upd.CurrentVersion, upd.LatestVersion),
						})
						hasWarn = true
					case upd.OfflineMode:
						report.Checks = append(report.Checks, doctorCheck{
							Name:   "update_status",
							Status: "ok",
							Detail: fmt.Sprintf("offline_mode=true deploy_mode=%s version=%s", upd.DeployMode, upd.CurrentVersion),
						})
					case upd.UpdateAvailable:
						report.Checks = append(report.Checks, doctorCheck{
							Name:   "update_status",
							Status: "ok",
							Detail: fmt.Sprintf("update available: %s -> %s (%s)", upd.CurrentVersion, upd.LatestVersion, upd.Urgency),
						})
					default:
						report.Checks = append(report.Checks, doctorCheck{
							Name:   "update_status",
							Status: "ok",
							Detail: fmt.Sprintf("up to date (%s, deploy_mode=%s)", upd.CurrentVersion, upd.DeployMode),
						})
					}
				}
			}
		}
	}

	// 2b. Local OFFLINE_MODE environment check
	rawOffline := strings.ToLower(strings.TrimSpace(env.getenv("FDBASE_OFFLINE_MODE")))
	offlineDetail := "disabled (FDBASE_OFFLINE_MODE not set)"
	if rawOffline == "1" || rawOffline == "true" || rawOffline == "yes" || rawOffline == "on" {
		offlineDetail = "enabled (zero outbound update network traffic)"
	}
	report.Checks = append(report.Checks, doctorCheck{
		Name:   "offline_mode",
		Status: "ok",
		Detail: offlineDetail,
	})

	// 3. $TMPDIR/fdbase-out spill directory writability (nonce probe)
	if err := probeSpillDir(env.tmpDir); err != nil {
		report.Checks = append(report.Checks, doctorCheck{
			Name:   "stdout_spill_dir",
			Status: "fail",
			Detail: err.Error(),
		})
		hasFail = true
	} else {
		report.Checks = append(report.Checks, doctorCheck{
			Name:   "stdout_spill_dir",
			Status: "ok",
			Detail: filepath.Join(env.tmpDir, "fdbase-out"),
		})
	}

	// 4. Master key permissions check when FDBASE_DATA_DIR is set and .master.key exists
	if dataDir := strings.TrimSpace(env.getenv("FDBASE_DATA_DIR")); dataDir != "" {
		keyPath := filepath.Join(dataDir, ".master.key")
		info, err := os.Stat(keyPath)
		if err == nil {
			perm := info.Mode().Perm()
			if runtime.GOOS != "windows" && perm&0o077 != 0 {
				report.Checks = append(report.Checks, doctorCheck{
					Name:   "master_key_perms",
					Status: "fail",
					Detail: fmt.Sprintf("%s has mode %04o; expected 0600", keyPath, perm),
				})
				hasFail = true
			} else {
				report.Checks = append(report.Checks, doctorCheck{
					Name:   "master_key_perms",
					Status: "ok",
					Detail: fmt.Sprintf("%s mode %04o", keyPath, perm),
				})
			}
		} else if errors.Is(err, os.ErrNotExist) {
			report.Checks = append(report.Checks, doctorCheck{
				Name:   "master_key_perms",
				Status: "skipped",
				Detail: ".master.key not present yet",
			})
		} else {
			report.Checks = append(report.Checks, doctorCheck{
				Name:   "master_key_perms",
				Status: "warn",
				Detail: err.Error(),
			})
			hasWarn = true
		}
	}

	// 5. Local CLI tooling checks (git, rg, jq)
	for _, tool := range []struct {
		name string
		bin  string
		arg  string
	}{
		{"tool_git", "git", "--version"},
		{"tool_ripgrep", "rg", "--version"},
		{"tool_jq", "jq", "--version"},
	} {
		out, err := probeCommand(ctx, tool.bin, tool.arg)
		if err != nil {
			report.Checks = append(report.Checks, doctorCheck{
				Name:   tool.name,
				Status: "warn",
				Detail: "not found in PATH",
			})
			hasWarn = true
		} else {
			report.Checks = append(report.Checks, doctorCheck{
				Name:   tool.name,
				Status: "ok",
				Detail: out,
			})
		}
	}

	exitCode := ExitOK
	if hasFail {
		report.Status = "fail"
		exitCode = ExitServerError
	} else if hasWarn {
		report.Status = "degraded"
	}

	return emitJSON(env, report, exitCode)
}

func cmdSpace(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase space <list|ls|read> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("space list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/spaces", nil)
	case "ls":
		fs := flag.NewFlagSet("space ls", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase space ls <slug> [path]")
			return ExitBadArgs
		}
		slug := url.PathEscape(pos[0])
		u := fmt.Sprintf("%s/api/v1/spaces/%s/files", opts.gatewayURL, slug)
		if len(pos) >= 2 && pos[1] != "" {
			u += "?path=" + url.QueryEscape(pos[1])
		}
		return doGatewayJSON(ctx, env, opts, http.MethodGet, u, nil)
	case "read":
		fs := flag.NewFlagSet("space read", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 2 {
			writeErrJSON(env.stderr, "usage: fdbase space read <slug> <path>")
			return ExitBadArgs
		}
		slug := url.PathEscape(pos[0])
		u := fmt.Sprintf("%s/api/v1/spaces/%s/file?path=%s", opts.gatewayURL, slug, url.QueryEscape(pos[1]))
		return doGatewayJSON(ctx, env, opts, http.MethodGet, u, nil)
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown space subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func cmdKB(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase kb <search> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "search":
		fs := flag.NewFlagSet("kb search", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		spaceSlug := fs.String("space", "", "Filter by space slug")
		limit := fs.Int("limit", 10, "Maximum results")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) == 0 {
			writeErrJSON(env.stderr, "usage: fdbase kb search [--space <slug>] [--limit <n>] <query>")
			return ExitBadArgs
		}
		queryText := strings.Join(pos, " ")
		if strings.TrimSpace(*spaceSlug) != "" {
			body, _ := json.Marshal(map[string]any{
				"query": queryText,
				"top_k": *limit,
			})
			u := fmt.Sprintf("%s/api/v1/spaces/%s/kb/search", opts.gatewayURL, url.PathEscape(strings.TrimSpace(*spaceSlug)))
			return doGatewayJSON(ctx, env, opts, http.MethodPost, u, body)
		}
		q := url.Values{}
		q.Set("q", queryText)
		if *limit > 0 {
			q.Set("limit", strconv.Itoa(*limit))
		}
		return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/kb/search?"+q.Encode(), nil)
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown kb subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func cmdSearch(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("search", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	spaceSlug := fs.String("space", "", "Filter by space slug")
	typesCSV := fs.String("types", "", "Comma-separated entity types (documents,tables,records,projects,meetings,conversations,workflows,apps)")
	limit := fs.Int("limit", 20, "Maximum results")
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase search [--space <slug>] [--types <csv>] [--limit <n>] <query>")
		return ExitBadArgs
	}
	q := url.Values{}
	q.Set("q", strings.Join(pos, " "))
	if strings.TrimSpace(*spaceSlug) != "" {
		q.Set("space", strings.TrimSpace(*spaceSlug))
	}
	if strings.TrimSpace(*typesCSV) != "" {
		q.Set("types", strings.TrimSpace(*typesCSV))
	}
	if *limit > 0 {
		q.Set("limit", strconv.Itoa(*limit))
	}
	return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/search?"+q.Encode(), nil)
}

func cmdResolve(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("resolve", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) == 0 || strings.TrimSpace(pos[0]) == "" {
		writeErrJSON(env.stderr, "usage: fdbase resolve <fdb://space/provider/kind/resource-id>")
		return ExitBadArgs
	}
	q := url.Values{}
	q.Set("uri", strings.TrimSpace(pos[0]))
	return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/resources/resolve?"+q.Encode(), nil)
}

func cmdTable(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase table <list|schema|query|propose-upsert|commit|undo> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("table list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		spaceSlug := fs.String("space", "", "Filter by space slug")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if strings.TrimSpace(*spaceSlug) != "" {
			u := fmt.Sprintf("%s/api/v1/spaces/%s/tables", opts.gatewayURL, url.PathEscape(strings.TrimSpace(*spaceSlug)))
			return doGatewayJSON(ctx, env, opts, http.MethodGet, u, nil)
		}
		return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/tables", nil)
	case "schema":
		fs := flag.NewFlagSet("table schema", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase table schema <table_id>")
			return ExitBadArgs
		}
		tableID := url.PathEscape(pos[0])
		return doGatewayJSON(ctx, env, opts, http.MethodGet, fmt.Sprintf("%s/api/v1/tables/%s", opts.gatewayURL, tableID), nil)
	case "query":
		fs := flag.NewFlagSet("table query", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		filter := fs.String("filter", "", "Optional JSON filter object (e.g. '{\"status\":\"pending\"}')")
		limit := fs.Int("limit", 50, "Maximum rows")
		offset := fs.Int("offset", 0, "Row offset")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase table query [--filter <json>] [--limit <n>] [--offset <n>] <table_id>")
			return ExitBadArgs
		}
		tableID := url.PathEscape(pos[0])
		payload := map[string]any{
			"limit":  *limit,
			"offset": *offset,
		}
		if strings.TrimSpace(*filter) != "" {
			var parsedFilter map[string]any
			if err := json.Unmarshal([]byte(*filter), &parsedFilter); err != nil {
				writeErrJSON(env.stderr, "invalid JSON passed to --filter")
				return ExitBadArgs
			}
			payload["filter"] = parsedFilter
		}
		body, _ := json.Marshal(payload)
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/tables/%s/records/query", opts.gatewayURL, tableID), body)
	case "propose-upsert":
		fs := flag.NewFlagSet("table propose-upsert", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, false)
		rawJSON := fs.String("json", "", "JSON payload for staged record upsert")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 || strings.TrimSpace(*rawJSON) == "" {
			writeErrJSON(env.stderr, "usage: fdbase table propose-upsert --json '<payload>' <table_id>")
			return ExitBadArgs
		}
		if !json.Valid([]byte(*rawJSON)) {
			writeErrJSON(env.stderr, "invalid JSON passed to --json")
			return ExitBadArgs
		}
		tableID := url.PathEscape(pos[0])
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/tables/%s/batches/propose", opts.gatewayURL, tableID), []byte(*rawJSON))
	case "commit":
		fs := flag.NewFlagSet("table commit", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, false)
		rawJSON := fs.String("json", "", "JSON payload for batch commit (e.g. '{\"batch_id\":\"...\"}')")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 || strings.TrimSpace(*rawJSON) == "" {
			writeErrJSON(env.stderr, "usage: fdbase table commit --json '<payload>' <table_id>")
			return ExitBadArgs
		}
		if !json.Valid([]byte(*rawJSON)) {
			writeErrJSON(env.stderr, "invalid JSON passed to --json")
			return ExitBadArgs
		}
		tableID := url.PathEscape(pos[0])
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/tables/%s/batches/commit", opts.gatewayURL, tableID), []byte(*rawJSON))
	case "undo":
		fs := flag.NewFlagSet("table undo", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 2 {
			writeErrJSON(env.stderr, "usage: fdbase table undo <table_id> <batch_id>")
			return ExitBadArgs
		}
		tableID := url.PathEscape(pos[0])
		batchID := url.PathEscape(pos[1])
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/tables/%s/batches/%s/undo", opts.gatewayURL, tableID, batchID), []byte(`{}`))
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown table subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func cmdApprove(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase approve <list|status|request|decide> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("approve list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		status := fs.String("status", "", "Filter by approval status")
		space := fs.String("space", "", "Filter by space slug")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		q := url.Values{}
		if strings.TrimSpace(*status) != "" {
			q.Set("status", strings.TrimSpace(*status))
		}
		if strings.TrimSpace(*space) != "" {
			q.Set("space_slug", strings.TrimSpace(*space))
		}
		u := opts.gatewayURL + "/api/v1/approvals"
		if enc := q.Encode(); enc != "" {
			u += "?" + enc
		}
		return doGatewayJSON(ctx, env, opts, http.MethodGet, u, nil)
	case "status":
		fs := flag.NewFlagSet("approve status", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase approve status <approval_id>")
			return ExitBadArgs
		}
		id := url.PathEscape(pos[0])
		return doGatewayJSON(ctx, env, opts, http.MethodGet, fmt.Sprintf("%s/api/v1/approvals/%s", opts.gatewayURL, id), nil)
	case "request":
		fs := flag.NewFlagSet("approve request", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "org-all", "Target space slug")
		kind := fs.String("kind", "tool_l3", "Approval kind (tool_l3|workflow_gate|extract_import|dev_work_publish|git_write)")
		action := fs.String("action", "", "Approval action name")
		summary := fs.String("summary", "", "Human-readable decision summary")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if strings.TrimSpace(*action) == "" || strings.TrimSpace(*summary) == "" {
			writeErrJSON(env.stderr, "usage: fdbase approve request [--space <slug>] [--kind <kind>] --action <name> --summary <text>")
			return ExitBadArgs
		}
		body, _ := json.Marshal(map[string]any{
			"space_slug": strings.TrimSpace(*space),
			"kind":       strings.TrimSpace(*kind),
			"action":     strings.TrimSpace(*action),
			"summary":    strings.TrimSpace(*summary),
		})
		return doGatewayJSON(ctx, env, opts, http.MethodPost, opts.gatewayURL+"/api/v1/approvals", body)
	case "decide":
		fs := flag.NewFlagSet("approve decide", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		decision := fs.String("decision", "", "Decision: approved|rejected (aliases: approve|reject)")
		note := fs.String("note", "", "Optional decision note")
		reason := fs.String("reason", "", "Alias for --note")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		d := strings.ToLower(strings.TrimSpace(*decision))
		switch d {
		case "approve":
			d = "approved"
		case "reject":
			d = "rejected"
		}
		if len(pos) < 1 || (d != "approved" && d != "rejected") {
			writeErrJSON(env.stderr, "usage: fdbase approve decide --decision <approved|rejected> [--note <text>] <approval_id>")
			return ExitBadArgs
		}
		n := strings.TrimSpace(*note)
		if n == "" {
			n = strings.TrimSpace(*reason)
		}
		id := url.PathEscape(pos[0])
		body, _ := json.Marshal(map[string]string{
			"decision": d,
			"note":     n,
		})
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/approvals/%s/decide", opts.gatewayURL, id), body)
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown approve subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

type tableRendererFunc func(body []byte) ([]byte, bool)

func doGatewayJSON(ctx context.Context, env cliEnv, opts cliOptions, method, targetURL string, reqBody []byte) int {
	return doGatewayFormatted(ctx, env, opts, "json", method, targetURL, reqBody, nil)
}

func withRequestTimeout(env cliEnv, override time.Duration) cliEnv {
	if override <= 0 {
		return env
	}
	cloned := env
	if env.httpClient != nil {
		c := *env.httpClient
		c.Timeout = override
		cloned.httpClient = &c
	} else {
		cloned.httpClient = &http.Client{Timeout: override}
	}
	return cloned
}

func effectiveTransferClient(env cliEnv, override time.Duration) *http.Client {
	var c http.Client
	if env.httpClient != nil {
		c = *env.httpClient
	}
	switch {
	case override > 0:
		c.Timeout = override
	case c.Timeout == 0 || c.Timeout == defaultRequestTimeout:
		c.Timeout = defaultTransferTimeout
	}
	return &c
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	if limit <= 0 {
		limit = defaultMaxResponseBodyBytes
	}
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response body exceeds maximum allowed size (%d bytes)", limit)
	}
	return data, nil
}

func isTransientEOFError(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

func isRetryableStatus(status int) bool {
	switch status {
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout, http.StatusTooManyRequests:
		return true
	default:
		return false
	}
}

func doGatewayFormatted(ctx context.Context, env cliEnv, opts cliOptions, defaultFormat, method, targetURL string, reqBody []byte, renderer tableRendererFunc) int {
	tok, _, err := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitForbidden
	}

	reqEnv := withRequestTimeout(env, opts.timeout)
	status, body, err := performRequest(ctx, reqEnv, method, targetURL, tok, reqBody)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	return emitHTTPResult(env, opts, defaultFormat, status, body, renderer)
}

func emitHTTPResult(env cliEnv, opts cliOptions, defaultFormat string, status int, body []byte, renderer tableRendererFunc) int {
	exitCode := mapHTTPStatusToExitCode(status)
	effectiveFmt := opts.format
	if effectiveFmt == "" {
		effectiveFmt = defaultFormat
	}

	var out []byte
	if exitCode == ExitOK && effectiveFmt == "table" && renderer != nil {
		if rendered, ok := renderer(body); ok {
			out = rendered
		}
	}
	if len(out) == 0 {
		out = formatOutputBytes(body)
	}
	if len(out) == 0 {
		out, _ = json.Marshal(map[string]any{
			"status": status,
		})
	}
	if err := writeOutputWithSpill(env.stdout, out, env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return exitCode
}

func performRequest(ctx context.Context, env cliEnv, method, targetURL, token string, reqBody []byte) (int, []byte, error) {
	contentType := ""
	if reqBody != nil {
		contentType = "application/json"
	}
	return performRawRequest(ctx, env, method, targetURL, token, contentType, "application/json", reqBody)
}

func performRawRequest(ctx context.Context, env cliEnv, method, targetURL, token, contentType, accept string, reqBody []byte) (int, []byte, error) {
	client := env.httpClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	maxAttempts := 1
	if method == http.MethodGet || method == http.MethodHead {
		maxAttempts = 2
	}

	var (
		lastStatus int
		lastData   []byte
	)
	for attempt := 0; attempt < maxAttempts; attempt++ {
		var bodyReader io.Reader
		if reqBody != nil {
			bodyReader = bytes.NewReader(reqBody)
		}
		req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
		if err != nil {
			return 0, nil, err
		}
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		req.Header.Set("X-FDBase-Client", "fdbase-cli/"+config.Version)
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		if sessionCookie := strings.TrimSpace(env.getenv("FDBASE_SESSION_COOKIE")); sessionCookie != "" {
			req.AddCookie(&http.Cookie{Name: "fdbase_session", Value: sessionCookie})
			if parsedURL, parseErr := url.Parse(targetURL); parseErr == nil && parsedURL.Scheme != "" && parsedURL.Host != "" {
				req.Header.Set("Origin", parsedURL.Scheme+"://"+parsedURL.Host)
			}
		} else if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}

		resp, err := client.Do(req)
		if err != nil {
			if attempt+1 < maxAttempts && ctx.Err() == nil && isTransientEOFError(err) {
				if waitErr := sleepWithContext(ctx, parseRetryDelay("")); waitErr != nil {
					return 0, nil, waitErr
				}
				continue
			}
			return 0, nil, err
		}
		data, readErr := readBoundedBody(resp.Body, env.maxResponseBytes)
		_ = resp.Body.Close()
		if readErr != nil {
			if attempt+1 < maxAttempts && ctx.Err() == nil && isTransientEOFError(readErr) {
				if waitErr := sleepWithContext(ctx, parseRetryDelay("")); waitErr != nil {
					return 0, nil, waitErr
				}
				continue
			}
			return resp.StatusCode, nil, readErr
		}
		lastStatus = resp.StatusCode
		lastData = data

		if attempt+1 < maxAttempts && isRetryableStatus(resp.StatusCode) {
			delay := parseRetryDelay(resp.Header.Get("Retry-After"))
			if waitErr := sleepWithContext(ctx, delay); waitErr != nil {
				return 0, nil, waitErr
			}
			continue
		}
		return lastStatus, lastData, nil
	}
	return lastStatus, lastData, nil
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func parseRetryDelay(retryAfter string) time.Duration {
	const (
		defaultDelay = 15 * time.Millisecond
		maxDelay     = 250 * time.Millisecond
	)
	s := strings.TrimSpace(retryAfter)
	if s == "" {
		return defaultDelay
	}
	if secs, err := strconv.Atoi(s); err == nil {
		if secs <= 0 {
			return defaultDelay
		}
		d := time.Duration(secs) * time.Second
		if d > maxDelay {
			return maxDelay
		}
		return d
	}
	if ts, err := http.ParseTime(s); err == nil {
		d := time.Until(ts)
		if d <= 0 {
			return defaultDelay
		}
		if d > maxDelay {
			return maxDelay
		}
		return d
	}
	return defaultDelay
}

func renderTable(headers []string, rows [][]string) []byte {
	var buf bytes.Buffer
	tw := tabwriter.NewWriter(&buf, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, strings.Join(headers, "\t"))
	for _, r := range rows {
		cleaned := make([]string, len(r))
		for i, c := range r {
			cleaned[i] = sanitizeTableCell(c)
		}
		_, _ = fmt.Fprintln(tw, strings.Join(cleaned, "\t"))
	}
	_ = tw.Flush()
	return buf.Bytes()
}

func sanitizeTableCell(s string) string {
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\t", " ")
	s = strings.TrimSpace(s)
	if s == "" {
		return "-"
	}
	return s
}

func shortCell(s string, maxBytes int) string {
	s = sanitizeTableCell(s)
	if s == "-" || len(s) <= maxBytes {
		return s
	}
	return truncateString(s, maxBytes)
}

func dashOr(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return "-"
	}
	return s
}

func formatBytesHuman(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%dB", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1fKiB", float64(n)/1024.0)
	default:
		return fmt.Sprintf("%.1fMiB", float64(n)/(1024.0*1024.0))
	}
}

func formatOutputBytes(raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if json.Valid(trimmed) {
		var buf bytes.Buffer
		if err := json.Indent(&buf, trimmed, "", "  "); err == nil {
			return buf.Bytes()
		}
	}
	return trimmed
}

func emitJSON(env cliEnv, v any, exitCode int) int {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	if err := writeOutputWithSpill(env.stdout, b, env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return exitCode
}

// writeOutputWithSpill writes payload to stdout if <= MaxInlineStdoutBytes (12,288 bytes),
// otherwise spills the full payload into $TMPDIR/fdbase-out/*.json and emits a concise JSON envelope.
func writeOutputWithSpill(stdout io.Writer, payload []byte, tmpDir string) error {
	if len(payload) <= MaxInlineStdoutBytes {
		if _, err := stdout.Write(payload); err != nil {
			return err
		}
		if len(payload) == 0 || payload[len(payload)-1] != '\n' {
			if _, err := stdout.Write([]byte("\n")); err != nil {
				return err
			}
		}
		return nil
	}

	outDir := filepath.Join(tmpDir, "fdbase-out")
	if err := os.MkdirAll(outDir, 0o700); err != nil {
		return fmt.Errorf("create spill dir: %w", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	fileName := fmt.Sprintf("out-%s-%s.json", time.Now().UTC().Format("20060102T150405Z"), hex.EncodeToString(rnd[:]))
	outPath := filepath.Join(outDir, fileName)
	if err := os.WriteFile(outPath, payload, 0o600); err != nil {
		return fmt.Errorf("write spill file: %w", err)
	}

	env := spillEnvelope{
		Truncated:  true,
		Bytes:      len(payload),
		LimitBytes: MaxInlineStdoutBytes,
		OutputPath: outPath,
		Preview:    truncateString(string(payload), 512),
		Hint:       fmt.Sprintf("Full output exceeded %d bytes and was saved to output_path.", MaxInlineStdoutBytes),
	}
	summary, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return err
	}
	summary = append(summary, '\n')
	_, err = stdout.Write(summary)
	return err
}

func probeSpillDir(tmpDir string) error {
	outDir := filepath.Join(tmpDir, "fdbase-out")
	if err := os.MkdirAll(outDir, 0o700); err != nil {
		return err
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	nonce := hex.EncodeToString(rnd[:])
	probeFile := filepath.Join(outDir, ".probe-"+nonce)
	if err := os.WriteFile(probeFile, []byte(nonce), 0o600); err != nil {
		return err
	}
	defer os.Remove(probeFile)
	got, err := os.ReadFile(probeFile)
	if err != nil {
		return err
	}
	if string(got) != nonce {
		return errors.New("spill dir nonce mismatch")
	}
	return nil
}

func probeCommand(ctx context.Context, bin string, args ...string) (string, error) {
	path, err := exec.LookPath(bin)
	if err != nil {
		return "", err
	}
	cmdCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cmdCtx, path, args...).Output()
	if err != nil {
		return "", err
	}
	firstLine := strings.SplitN(strings.TrimSpace(string(out)), "\n", 2)[0]
	return firstLine, nil
}

func truncateString(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "..."
}

func writeErrJSON(w io.Writer, msg string) {
	b, _ := json.Marshal(map[string]string{"error": msg})
	_, _ = fmt.Fprintln(w, string(b))
}
