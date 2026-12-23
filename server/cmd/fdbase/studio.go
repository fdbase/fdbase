package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/config"
)

func cmdApp(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase app <list|publish|rollback> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("app list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Optional space slug filter")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		u := opts.gatewayURL + "/api/v1/apps"
		if s := strings.TrimSpace(*space); s != "" {
			u += "?space=" + url.QueryEscape(s)
		}
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderAppsTable)

	case "publish":
		fs := flag.NewFlagSet("app publish", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		version := fs.String("version", "", "Release version to publish (e.g. v1.2.0)")
		payloadStr := fs.String("payload", "", "Optional JSON artifact payload object")
		notes := fs.String("notes", "", "Optional release notes")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 || strings.TrimSpace(*version) == "" {
			writeErrJSON(env.stderr, "usage: fdbase app publish <appId> --version <v> [--payload '{}'] [--notes <text>]")
			return ExitBadArgs
		}
		reqPayload := map[string]any{
			"version": strings.TrimSpace(*version),
		}
		if n := strings.TrimSpace(*notes); n != "" {
			reqPayload["notes"] = n
		}
		if raw := strings.TrimSpace(*payloadStr); raw != "" {
			var parsed map[string]any
			if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
				writeErrJSON(env.stderr, "invalid JSON object passed to --payload")
				return ExitBadArgs
			}
			reqPayload["artifact_payload"] = parsed
		}
		body, _ := json.Marshal(reqPayload)
		u := fmt.Sprintf("%s/api/v1/apps/%s/publish", opts.gatewayURL, url.PathEscape(pos[0]))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderSingleAppTable)

	case "rollback":
		fs := flag.NewFlagSet("app rollback", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		version := fs.String("version", "", "Optional target release version to roll back to")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase app rollback <appId> [--version <v>]")
			return ExitBadArgs
		}
		reqPayload := map[string]any{}
		if v := strings.TrimSpace(*version); v != "" {
			reqPayload["target_version"] = v
		}
		body, _ := json.Marshal(reqPayload)
		u := fmt.Sprintf("%s/api/v1/apps/%s/rollback", opts.gatewayURL, url.PathEscape(pos[0]))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderSingleAppTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown app subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderAppsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID                   string `json:"id"`
			Slug                 string `json:"slug"`
			Name                 string `json:"name"`
			Kind                 string `json:"kind"`
			ActiveReleaseVersion string `json:"active_release_version"`
			Version              string `json:"version"`
			Enabled              bool   `json:"enabled"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, a := range resp.Items {
		ver := a.ActiveReleaseVersion
		if ver == "" {
			ver = a.Version
		}
		rows = append(rows, []string{
			dashOr(a.ID),
			dashOr(a.Slug),
			shortCell(a.Name, 32),
			dashOr(a.Kind),
			dashOr(ver),
			strconv.FormatBool(a.Enabled),
		})
	}
	return renderTable([]string{"ID", "SLUG", "NAME", "KIND", "VERSION", "ENABLED"}, rows), true
}

func renderSingleAppTable(body []byte) ([]byte, bool) {
	var a struct {
		ID                   string `json:"id"`
		Slug                 string `json:"slug"`
		Kind                 string `json:"kind"`
		ActiveReleaseVersion string `json:"active_release_version"`
		Version              string `json:"version"`
		PreviousVersion      string `json:"previous_version"`
		Enabled              bool   `json:"enabled"`
	}
	if err := json.Unmarshal(body, &a); err != nil || (a.ID == "" && a.Slug == "") {
		return nil, false
	}
	ver := a.ActiveReleaseVersion
	if ver == "" {
		ver = a.Version
	}
	return renderTable(
		[]string{"ID", "SLUG", "KIND", "VERSION", "PREV_VERSION", "ENABLED"},
		[][]string{{
			dashOr(a.ID),
			dashOr(a.Slug),
			dashOr(a.Kind),
			dashOr(ver),
			dashOr(a.PreviousVersion),
			strconv.FormatBool(a.Enabled),
		}},
	), true
}

func cmdERP(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase erp <query> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "query":
		fs := flag.NewFlagSet("erp query", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		sqlQuery := fs.String("sql", "", "Read-only SELECT SQL query")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 || strings.TrimSpace(*sqlQuery) == "" {
			writeErrJSON(env.stderr, "usage: fdbase erp query <connectorId> --sql <SELECT ...>")
			return ExitBadArgs
		}
		body, _ := json.Marshal(map[string]string{
			"sql": strings.TrimSpace(*sqlQuery),
		})
		u := fmt.Sprintf("%s/api/v1/erp-connectors/%s/query", opts.gatewayURL, url.PathEscape(pos[0]))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderERPQueryTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown erp subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderERPQueryTable(body []byte) ([]byte, bool) {
	var res struct {
		ConnectorID string           `json:"connector_id"`
		Columns     []string         `json:"columns"`
		Rows        []map[string]any `json:"rows"`
		RowCount    int              `json:"row_count"`
		DurationMS  int64            `json:"duration_ms"`
	}
	if err := json.Unmarshal(body, &res); err != nil || len(res.Columns) == 0 {
		return nil, false
	}
	rows := make([][]string, 0, len(res.Rows))
	for _, r := range res.Rows {
		row := make([]string, len(res.Columns))
		for i, col := range res.Columns {
			v, ok := r[col]
			if !ok || v == nil {
				row[i] = "-"
			} else {
				row[i] = shortCell(fmt.Sprint(v), 64)
			}
		}
		rows = append(rows, row)
	}
	var buf bytes.Buffer
	buf.Write(renderTable(res.Columns, rows))
	fmt.Fprintf(&buf, "(%d rows, %dms)\n", res.RowCount, res.DurationMS)
	return buf.Bytes(), true
}

func cmdSQPKG(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase sqpkg <export|import> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "export":
		fs := flag.NewFlagSet("sqpkg export", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Source space slug")
		outPath := fs.String("out", "", "Output .sqpkg.zip file path")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		dest := strings.TrimSpace(*outPath)
		if slug == "" || dest == "" {
			writeErrJSON(env.stderr, "usage: fdbase sqpkg export --space <slug> --out <file.sqpkg.zip>")
			return ExitBadArgs
		}

		tok, _, tokErr := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
		if tokErr != nil {
			writeErrJSON(env.stderr, tokErr.Error())
			return ExitForbidden
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/sqpkg/export", opts.gatewayURL, url.PathEscape(slug))
		req, reqBuildErr := http.NewRequestWithContext(ctx, http.MethodPost, u, nil)
		if reqBuildErr != nil {
			writeErrJSON(env.stderr, reqBuildErr.Error())
			return ExitServerError
		}
		req.Header.Set("Accept", "application/zip, application/json")
		req.Header.Set("X-FDBase-Client", "fdbase-cli/"+config.Version)
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		client := effectiveTransferClient(env, opts.timeout)
		resp, reqErr := client.Do(req)
		if reqErr != nil {
			writeErrJSON(env.stderr, reqErr.Error())
			return ExitServerError
		}
		defer resp.Body.Close()

		exitCode := mapHTTPStatusToExitCode(resp.StatusCode)
		if exitCode != ExitOK {
			errData, readErr := readBoundedBody(resp.Body, env.maxResponseBytes)
			if readErr != nil {
				writeErrJSON(env.stderr, readErr.Error())
				return ExitServerError
			}
			return emitHTTPResult(env, opts, "json", resp.StatusCode, errData, nil)
		}
		dir := filepath.Dir(dest)
		if dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				writeErrJSON(env.stderr, fmt.Sprintf("create output directory: %v", err))
				return ExitServerError
			}
		} else {
			dir = "."
		}
		tmpFile, tmpErr := os.CreateTemp(dir, ".sqpkg-*.tmp")
		if tmpErr != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write sqpkg archive: %v", tmpErr))
			return ExitServerError
		}
		tmpPath := tmpFile.Name()
		cleanupTmp := true
		defer func() {
			if cleanupTmp {
				_ = os.Remove(tmpPath)
			}
		}()

		maxDownload := defaultMaxDownloadBytes
		if env.maxResponseBytes > 0 {
			maxDownload = env.maxResponseBytes
		}
		hasher := sha256.New()
		written, copyErr := io.Copy(io.MultiWriter(tmpFile, hasher), io.LimitReader(resp.Body, maxDownload+1))
		if copyErr != nil {
			_ = tmpFile.Close()
			writeErrJSON(env.stderr, fmt.Sprintf("write sqpkg archive: %v", copyErr))
			return ExitServerError
		}
		if written > maxDownload {
			_ = tmpFile.Close()
			writeErrJSON(env.stderr, fmt.Sprintf("sqpkg export exceeds maximum allowed size (%d bytes)", maxDownload))
			return ExitServerError
		}
		if closeErr := tmpFile.Close(); closeErr != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write sqpkg archive: %v", closeErr))
			return ExitServerError
		}
		if chmodErr := os.Chmod(tmpPath, 0o644); chmodErr != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write sqpkg archive: %v", chmodErr))
			return ExitServerError
		}
		if renErr := os.Rename(tmpPath, dest); renErr != nil {
			writeErrJSON(env.stderr, fmt.Sprintf("write sqpkg archive: %v", renErr))
			return ExitServerError
		}
		cleanupTmp = false

		summaryObj := map[string]any{
			"exported":    true,
			"space":       slug,
			"output_path": dest,
			"bytes":       written,
			"sha256":      hex.EncodeToString(hasher.Sum(nil)),
		}
		summaryBytes, _ := json.Marshal(summaryObj)
		return emitHTTPResult(env, opts, "json", http.StatusOK, summaryBytes, renderSQPKGExportTable)

	case "import":
		fs := flag.NewFlagSet("sqpkg import", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Target space slug")
		filePath := fs.String("file", "", "Path to .sqpkg.zip archive")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		src := strings.TrimSpace(*filePath)
		if slug == "" || src == "" {
			writeErrJSON(env.stderr, "usage: fdbase sqpkg import --space <slug> --file <file.sqpkg.zip>")
			return ExitBadArgs
		}
		if info, statErr := os.Stat(src); statErr != nil || info.IsDir() {
			writeErrJSON(env.stderr, fmt.Sprintf("read sqpkg file %q: %v", src, statErr))
			return ExitBadArgs
		}
		tok, _, tokErr := resolveTokenForOrigin(opts.token, opts.gatewayURL, env.getenv)
		if tokErr != nil {
			writeErrJSON(env.stderr, tokErr.Error())
			return ExitForbidden
		}

		u := fmt.Sprintf("%s/api/v1/spaces/%s/sqpkg/import", opts.gatewayURL, url.PathEscape(slug))
		status, respBody, reqErr := performStreamingMultipartUpload(ctx, env, opts.timeout, u, tok, "file", src)
		if reqErr != nil {
			writeErrJSON(env.stderr, reqErr.Error())
			return ExitServerError
		}
		return emitHTTPResult(env, opts, "json", status, respBody, renderSQPKGImportTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown sqpkg subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderSQPKGExportTable(body []byte) ([]byte, bool) {
	var r struct {
		Space      string `json:"space"`
		OutputPath string `json:"output_path"`
		Bytes      int64  `json:"bytes"`
		SHA256     string `json:"sha256"`
	}
	if err := json.Unmarshal(body, &r); err != nil || r.OutputPath == "" {
		return nil, false
	}
	return renderTable(
		[]string{"SPACE", "OUTPUT_PATH", "SIZE", "SHA256"},
		[][]string{{
			dashOr(r.Space),
			dashOr(r.OutputPath),
			formatBytesHuman(r.Bytes),
			shortCell(r.SHA256, 16),
		}},
	), true
}

func renderSQPKGImportTable(body []byte) ([]byte, bool) {
	var r struct {
		Imported       bool   `json:"imported"`
		Safe           bool   `json:"safe"`
		PackageName    string `json:"package_name"`
		Slug           string `json:"slug"`
		Version        string `json:"version"`
		FilesChecked   int    `json:"files_checked"`
		TablesImported int    `json:"tables_imported"`
		SkillsImported int    `json:"skills_imported"`
		AppsImported   int    `json:"apps_imported"`
	}
	if err := json.Unmarshal(body, &r); err != nil || (r.Slug == "" && r.PackageName == "") {
		return nil, false
	}
	return renderTable(
		[]string{"PACKAGE", "SLUG", "VERSION", "SAFE", "FILES", "TABLES", "SKILLS", "APPS"},
		[][]string{{
			shortCell(r.PackageName, 28),
			dashOr(r.Slug),
			dashOr(r.Version),
			strconv.FormatBool(r.Safe),
			strconv.Itoa(r.FilesChecked),
			strconv.Itoa(r.TablesImported),
			strconv.Itoa(r.SkillsImported),
			strconv.Itoa(r.AppsImported),
		}},
	), true
}
