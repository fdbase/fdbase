package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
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
