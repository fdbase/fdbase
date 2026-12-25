package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func cmdMigrateAdoptExternal(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("migrate-adopt-external", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	pluginSlug := fs.String("plugin", "", "Allowlisted extracted plugin slug (workspace-calendar, workspace-meetings, workspace-projects, workspace-hub-chat)")
	dryRun := fs.Bool("dry-run", false, "Inspect table existence, row counts, and cross-schema FKs without modifying PostgreSQL")
	rollback := fs.Bool("rollback", false, "Move adopted tables back from app_<slug> to public and clear external_owned")
	sessionCookie := fs.String("session-cookie", "", "Optional interactive fdbase_session cookie value (overrides FDBASE_SESSION_COOKIE)")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	slug := strings.TrimSpace(*pluginSlug)
	if slug == "" && len(pos) > 0 {
		slug = strings.TrimSpace(pos[0])
	}
	if slug == "" {
		writeErrJSON(env.stderr, "usage: fdbase migrate-adopt-external --plugin <slug> [--dry-run] [--rollback] [--session-cookie <val>] [--json|--table]")
		return ExitBadArgs
	}

	reqEnv := env
	if rawCookie := strings.TrimSpace(*sessionCookie); rawCookie != "" {
		baseGetenv := env.getenv
		if baseGetenv == nil {
			baseGetenv = func(string) string { return "" }
		}
		reqEnv.getenv = func(k string) string {
			if k == "FDBASE_SESSION_COOKIE" {
				return rawCookie
			}
			return baseGetenv(k)
		}
	}

	payload := map[string]any{
		"plugin_slug": slug,
		"dry_run":     *dryRun,
		"rollback":    *rollback,
	}
	rawBody, err := json.Marshal(payload)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	return doGatewayFormatted(
		ctx,
		reqEnv,
		opts,
		"json",
		http.MethodPost,
		opts.gatewayURL+"/api/v1/ops/migrations/adopt-external",
		rawBody,
		renderAdoptExternalTable,
	)
}

func renderAdoptExternalTable(body []byte) ([]byte, bool) {
	var resp struct {
		PluginSlug          string `json:"plugin_slug"`
		TargetSchema        string `json:"target_schema"`
		RoleName            string `json:"role_name"`
		Mode                string `json:"mode"`
		DryRun              bool   `json:"dry_run"`
		Applied             bool   `json:"applied"`
		ExternalOwnedMarked bool   `json:"external_owned_marked"`
		Tables              []struct {
			TableName       string `json:"table_name"`
			InitialLocation string `json:"initial_location"`
			FinalLocation   string `json:"final_location"`
			RowCount        int64  `json:"row_count"`
			Action          string `json:"action"`
			CrossSchemaFKs  []struct {
				ConstraintName string `json:"constraint_name"`
			} `json:"cross_schema_fks"`
		} `json:"tables"`
		PlannedActions []string `json:"planned_actions"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}

	var buf bytes.Buffer
	buf.Write(renderTable(
		[]string{"PLUGIN", "TARGET_SCHEMA", "ROLE", "MODE", "DRY_RUN", "APPLIED", "EXTERNAL_OWNED"},
		[][]string{{
			dashOr(resp.PluginSlug),
			dashOr(resp.TargetSchema),
			dashOr(resp.RoleName),
			dashOr(resp.Mode),
			strconv.FormatBool(resp.DryRun),
			strconv.FormatBool(resp.Applied),
			strconv.FormatBool(resp.ExternalOwnedMarked),
		}},
	))
	if len(resp.Tables) > 0 {
		buf.WriteString("\n")
		rows := make([][]string, 0, len(resp.Tables))
		for _, t := range resp.Tables {
			rows = append(rows, []string{
				dashOr(t.TableName),
				dashOr(t.InitialLocation),
				dashOr(t.FinalLocation),
				strconv.FormatInt(t.RowCount, 10),
				dashOr(t.Action),
				strconv.Itoa(len(t.CrossSchemaFKs)),
			})
		}
		buf.Write(renderTable([]string{"TABLE", "INITIAL", "FINAL", "ROWS", "ACTION", "CROSS_FKS"}, rows))
	}
	return buf.Bytes(), true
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
