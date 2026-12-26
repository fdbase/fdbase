package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
)

func cmdUpdate(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase update <check|plan|import> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "check":
		fs := flag.NewFlagSet("update check", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		cached := fs.Bool("cached", false, "Read cached update status (GET /api/v1/system/update) instead of triggering a live check")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if *cached {
			return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, opts.gatewayURL+"/api/v1/system/update", nil, renderUpdateStatusTable)
		}
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, opts.gatewayURL+"/api/v1/system/update/check", []byte(`{}`), renderUpdateStatusTable)

	case "plan":
		fs := flag.NewFlagSet("update plan", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		target := fs.String("target", "", "Target version to plan an upgrade path for")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		u := opts.gatewayURL + "/api/v1/system/update/plan"
		if t := strings.TrimSpace(*target); t != "" {
			q := url.Values{}
			q.Set("target", t)
			u += "?" + q.Encode()
		}
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderUpdatePlanTable)

	case "import":
		fs := flag.NewFlagSet("update import", flag.ContinueOnError)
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
			writeErrJSON(env.stderr, "usage: fdbase update import <bundle.fdbpkg>")
			return ExitBadArgs
		}
		return cmdUpdateImportFile(ctx, env, opts, pos[0])

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown update subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func performStreamingMultipartUpload(
	ctx context.Context,
	env cliEnv,
	timeout time.Duration,
	targetURL, token, fieldName, filePath string,
) (int, []byte, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return 0, nil, err
	}
	info, statErr := f.Stat()
	if statErr != nil {
		_ = f.Close()
		return 0, nil, statErr
	}
	if info.IsDir() {
		_ = f.Close()
		return 0, nil, fmt.Errorf("%q is a directory", filePath)
	}

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	contentType := mw.FormDataContentType()

	pipeDone := make(chan struct{})
	go func() {
		defer close(pipeDone)
		defer f.Close()
		part, pErr := mw.CreateFormFile(fieldName, filepath.Base(filePath))
		if pErr != nil {
			_ = pw.CloseWithError(pErr)
			return
		}
		if _, cErr := io.Copy(part, f); cErr != nil {
			_ = pw.CloseWithError(cErr)
			return
		}
		if cErr := mw.Close(); cErr != nil {
			_ = pw.CloseWithError(cErr)
			return
		}
		_ = pw.Close()
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, pr)
	if err != nil {
		_ = pr.Close()
		<-pipeDone
		return 0, nil, err
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-FDBase-Client", "fdbase-cli/"+config.Version)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	client := effectiveTransferClient(env, timeout)
	resp, doErr := client.Do(req)
	_ = pr.Close()
	<-pipeDone
	if doErr != nil {
		return 0, nil, doErr
	}
	defer resp.Body.Close()

	respBody, readErr := readBoundedBody(resp.Body, env.maxResponseBytes)
	if readErr != nil {
		return resp.StatusCode, nil, readErr
	}
	return resp.StatusCode, respBody, nil
}

func cmdUpdateImportFile(ctx context.Context, env cliEnv, opts cliOptions, bundlePath string) int {
	tok, _, err := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitForbidden
	}
	if _, statErr := os.Stat(bundlePath); statErr != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("open bundle %q: %v", bundlePath, statErr))
		return ExitBadArgs
	}

	targetURL := opts.gatewayURL + "/api/v1/system/update/import"
	status, respBody, err := performStreamingMultipartUpload(ctx, env, opts.timeout, targetURL, tok, "bundle", bundlePath)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return emitHTTPResult(env, opts, "json", status, respBody, nil)
}

func renderUpdateStatusTable(body []byte) ([]byte, bool) {
	var st struct {
		CurrentVersion  string `json:"current_version"`
		LatestVersion   string `json:"latest_version"`
		Channel         string `json:"channel"`
		DeployMode      string `json:"deploy_mode"`
		OfflineMode     bool   `json:"offline_mode"`
		UpdateAvailable bool   `json:"update_available"`
		CurrentYanked   bool   `json:"current_yanked"`
		Urgency         string `json:"urgency"`
		MigrationRisk   string `json:"migration_risk"`
	}
	if err := json.Unmarshal(body, &st); err != nil {
		return nil, false
	}
	return renderTable(
		[]string{"CURRENT", "LATEST", "CHANNEL", "DEPLOY_MODE", "OFFLINE", "AVAILABLE", "YANKED", "URGENCY", "RISK"},
		[][]string{{
			dashOr(st.CurrentVersion),
			dashOr(st.LatestVersion),
			dashOr(st.Channel),
			dashOr(st.DeployMode),
			strconv.FormatBool(st.OfflineMode),
			strconv.FormatBool(st.UpdateAvailable),
			strconv.FormatBool(st.CurrentYanked),
			dashOr(st.Urgency),
			dashOr(st.MigrationRisk),
		}},
	), true
}

func renderUpdatePlanTable(body []byte) ([]byte, bool) {
	var plan struct {
		CurrentVersion string `json:"current_version"`
		TargetVersion  string `json:"target_version"`
		OverallRisk    string `json:"overall_risk"`
		BackupRequired bool   `json:"backup_required"`
		Urgency        string `json:"urgency"`
		Hops           []struct {
			From          string `json:"from"`
			To            string `json:"to"`
			MigrationRisk string `json:"migration_risk"`
			Mandatory     bool   `json:"mandatory"`
		} `json:"hops"`
	}
	if err := json.Unmarshal(body, &plan); err != nil {
		return nil, false
	}
	var buf bytes.Buffer
	buf.Write(renderTable(
		[]string{"CURRENT", "TARGET", "OVERALL_RISK", "BACKUP_REQUIRED", "URGENCY"},
		[][]string{{
			dashOr(plan.CurrentVersion),
			dashOr(plan.TargetVersion),
			dashOr(plan.OverallRisk),
			strconv.FormatBool(plan.BackupRequired),
			dashOr(plan.Urgency),
		}},
	))
	if len(plan.Hops) > 0 {
		buf.WriteString("\n")
		rows := make([][]string, 0, len(plan.Hops))
		for i, h := range plan.Hops {
			rows = append(rows, []string{
				strconv.Itoa(i + 1),
				dashOr(h.From),
				dashOr(h.To),
				dashOr(h.MigrationRisk),
				strconv.FormatBool(h.Mandatory),
			})
		}
		buf.Write(renderTable([]string{"STEP", "FROM", "TO", "RISK", "MANDATORY"}, rows))
	}
	return buf.Bytes(), true
}

func cmdBackup(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase backup <create|list|verify|restore|drill|resume-outbound|restore-fence> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "create":
		fs := flag.NewFlagSet("backup create", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		label := fs.String("label", "", "Optional human-readable backup label")
		keepLast := fs.Int("keep-last", 0, "Retention count (0 keeps default policy)")
		requireFullDump := fs.Bool("require-full-dump", false, "Fail hard if real pg_dump is unavailable (refuse metadata-only logical_snapshot)")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		payload := map[string]any{
			"label":             strings.TrimSpace(*label),
			"keep_last_n":       *keepLast,
			"require_full_dump": *requireFullDump,
		}
		raw, _ := json.Marshal(payload)
		return doGatewayJSON(ctx, env, opts, http.MethodPost, opts.gatewayURL+"/api/v1/ops/backups", raw)

	case "list":
		fs := flag.NewFlagSet("backup list", flag.ContinueOnError)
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
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, opts.gatewayURL+"/api/v1/ops/backups", nil, renderBackupsTable)

	case "verify":
		fs := flag.NewFlagSet("backup verify", flag.ContinueOnError)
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
			writeErrJSON(env.stderr, "usage: fdbase backup verify <backup_id>")
			return ExitBadArgs
		}
		id := url.PathEscape(strings.TrimSpace(pos[0]))
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/ops/backups/%s/verify", opts.gatewayURL, id), []byte(`{}`))

	case "drill":
		fs := flag.NewFlagSet("backup drill", flag.ContinueOnError)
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
			writeErrJSON(env.stderr, "usage: fdbase backup drill <backup_id>")
			return ExitBadArgs
		}
		id := url.PathEscape(strings.TrimSpace(pos[0]))
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/ops/backups/%s/drill", opts.gatewayURL, id), []byte(`{}`))

	case "restore":
		fs := flag.NewFlagSet("backup restore", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		pauseOutbound := fs.Bool("pause-outbound-on-restore", false, "Engage persistent outbound safety fence before and after restore")
		reconcileAppSchemas := fs.Bool("reconcile-app-schemas", false, "Reconcile app_% PostgreSQL schemas and role_app_<slug> privileges after restore")
		restoreDataDir := fs.Bool("restore-datadir-state", true, "Restore archived non-secret <DataDir> state alongside database SQL")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase backup restore <backup_id> [--pause-outbound-on-restore] [--reconcile-app-schemas]")
			return ExitBadArgs
		}
		id := url.PathEscape(strings.TrimSpace(pos[0]))
		payload, _ := json.Marshal(map[string]any{
			"pause_outbound_on_restore": *pauseOutbound,
			"reconcile_app_schemas":     *reconcileAppSchemas,
			"restore_datadir_state":     *restoreDataDir,
		})
		return doGatewayJSON(ctx, env, opts, http.MethodPost, fmt.Sprintf("%s/api/v1/ops/backups/%s/restore", opts.gatewayURL, id), payload)

	case "resume-outbound":
		fs := flag.NewFlagSet("backup resume-outbound", flag.ContinueOnError)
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
		return doGatewayJSON(ctx, env, opts, http.MethodPost, opts.gatewayURL+"/api/v1/ops/restore-fence/resume", []byte(`{}`))

	case "restore-fence":
		fs := flag.NewFlagSet("backup restore-fence", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		resume := fs.Bool("resume", false, "Clear the persistent post-restore outbound safety fence")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if *resume {
			return doGatewayJSON(ctx, env, opts, http.MethodPost, opts.gatewayURL+"/api/v1/ops/restore-fence/resume", []byte(`{}`))
		}
		return doGatewayJSON(ctx, env, opts, http.MethodGet, opts.gatewayURL+"/api/v1/ops/restore-fence", nil)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown backup subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderBackupsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID         string `json:"id"`
			Mode       string `json:"mode"`
			Label      string `json:"label"`
			SizeBytes  int64  `json:"size_bytes"`
			TableCount int    `json:"table_count"`
			CreatedAt  string `json:"created_at"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, it := range resp.Items {
		rows = append(rows, []string{
			dashOr(it.ID),
			dashOr(it.Mode),
			dashOr(it.Label),
			formatBytesHuman(it.SizeBytes),
			strconv.Itoa(it.TableCount),
			dashOr(it.CreatedAt),
		})
	}
	return renderTable([]string{"ID", "MODE", "LABEL", "SIZE", "TABLES", "CREATED_AT"}, rows), true
}
