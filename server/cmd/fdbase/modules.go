package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

func cmdWorkflow(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase workflow <list|trigger> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("workflow list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" && len(pos) > 0 {
			slug = strings.TrimSpace(pos[0])
		}
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase workflow list --space <slug>")
			return ExitBadArgs
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/workflows", opts.gatewayURL, url.PathEscape(slug))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderWorkflowsTable)

	case "trigger":
		fs := flag.NewFlagSet("workflow trigger", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		rawInput := fs.String("input", "", "Optional JSON event input payload (e.g. '{\"order_id\":\"123\"}')")
		dedupeKey := fs.String("dedupe-key", "", "Optional deduplication key")
		force := fs.Bool("force", false, "Force execution even if workflow is disabled")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase workflow trigger <id> [--input '{}'] [--force] [--dedupe-key <key>]")
			return ExitBadArgs
		}

		payload := map[string]any{}
		if raw := strings.TrimSpace(*rawInput); raw != "" {
			if !json.Valid([]byte(raw)) {
				writeErrJSON(env.stderr, "invalid JSON passed to --input")
				return ExitBadArgs
			}
			var obj map[string]json.RawMessage
			if json.Unmarshal([]byte(raw), &obj) == nil && hasWorkflowEnvelopeKey(obj) {
				for k, v := range obj {
					payload[k] = v
				}
			} else {
				payload["trigger_event"] = json.RawMessage(raw)
			}
		}
		if k := strings.TrimSpace(*dedupeKey); k != "" {
			payload["dedupe_key"] = k
		}
		if *force {
			payload["force"] = true
		}

		body, _ := json.Marshal(payload)
		u := fmt.Sprintf("%s/api/v1/workflows/%s/trigger", opts.gatewayURL, url.PathEscape(pos[0]))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderWorkflowRunTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown workflow subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func hasWorkflowEnvelopeKey(obj map[string]json.RawMessage) bool {
	for _, k := range []string{"trigger_event", "dedupe_key", "dedupe_window_seconds", "depth", "force"} {
		if _, ok := obj[k]; ok {
			return true
		}
	}
	return false
}

func renderWorkflowsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			TriggerType string `json:"trigger_type"`
			Enabled     bool   `json:"enabled"`
			Version     int    `json:"version"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, w := range resp.Items {
		rows = append(rows, []string{
			dashOr(w.ID),
			shortCell(w.Name, 36),
			dashOr(w.TriggerType),
			strconv.FormatBool(w.Enabled),
			strconv.Itoa(w.Version),
		})
	}
	return renderTable([]string{"ID", "NAME", "TRIGGER", "ENABLED", "VERSION"}, rows), true
}

func renderWorkflowRunTable(body []byte) ([]byte, bool) {
	var run struct {
		ID         string            `json:"id"`
		WorkflowID string            `json:"workflow_id"`
		Status     string            `json:"status"`
		Error      string            `json:"error"`
		Nodes      []json.RawMessage `json:"nodes"`
	}
	if err := json.Unmarshal(body, &run); err != nil || run.ID == "" {
		return nil, false
	}
	return renderTable(
		[]string{"RUN_ID", "WORKFLOW_ID", "STATUS", "NODES", "ERROR"},
		[][]string{{
			dashOr(run.ID),
			dashOr(run.WorkflowID),
			dashOr(run.Status),
			strconv.Itoa(len(run.Nodes)),
			shortCell(run.Error, 48),
		}},
	), true
}

func cmdProject(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase project <list|context> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("project list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" && len(pos) > 0 {
			slug = strings.TrimSpace(pos[0])
		}
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase project list --space <slug>")
			return ExitBadArgs
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/projects", opts.gatewayURL, url.PathEscape(slug))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderProjectsTable)

	case "context":
		fs := flag.NewFlagSet("project context", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		query := fs.String("query", "", "Optional context retrieval query")
		budget := fs.Int("budget", 0, "Optional token budget override")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase project context <id> [--query <text>] [--budget <tokens>]")
			return ExitBadArgs
		}
		payload := map[string]any{}
		if q := strings.TrimSpace(*query); q != "" {
			payload["query"] = q
		}
		if *budget > 0 {
			payload["budget_tokens"] = *budget
		}
		body, _ := json.Marshal(payload)
		u := fmt.Sprintf("%s/api/v1/projects/%s/context/pack", opts.gatewayURL, url.PathEscape(pos[0]))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderContextPackTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown project subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderProjectsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID            string `json:"id"`
			Slug          string `json:"slug"`
			Name          string `json:"name"`
			Status        string `json:"status"`
			Visibility    string `json:"visibility"`
			MemoryVersion int    `json:"memory_version"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, p := range resp.Items {
		rows = append(rows, []string{
			dashOr(p.ID),
			dashOr(p.Slug),
			shortCell(p.Name, 32),
			dashOr(p.Status),
			dashOr(p.Visibility),
			strconv.Itoa(p.MemoryVersion),
		})
	}
	return renderTable([]string{"ID", "SLUG", "NAME", "STATUS", "VISIBILITY", "MEM_VER"}, rows), true
}

func renderContextPackTable(body []byte) ([]byte, bool) {
	var pack struct {
		Manifest struct {
			ProjectID     string `json:"project_id"`
			PackHash      string `json:"pack_hash"`
			MemoryVersion int    `json:"memory_version"`
			BudgetTokens  int    `json:"budget_tokens"`
			UsedTokens    int    `json:"used_tokens"`
			L1Tokens      int    `json:"l1_tokens"`
		} `json:"manifest"`
		Sections []struct {
			Key             string            `json:"key"`
			Title           string            `json:"title"`
			Tokens          int               `json:"tokens"`
			AllocatedTokens int               `json:"allocated_tokens"`
			DroppedCount    int               `json:"dropped_count"`
			Items           []json.RawMessage `json:"items"`
		} `json:"sections"`
		TotalTokens int `json:"total_tokens"`
	}
	if err := json.Unmarshal(body, &pack); err != nil || (pack.Manifest.ProjectID == "" && len(pack.Sections) == 0) {
		return nil, false
	}

	var buf bytes.Buffer
	buf.Write(renderTable(
		[]string{"PROJECT_ID", "PACK_HASH", "MEM_VER", "USED_TOKENS", "BUDGET_TOKENS", "L1_TOKENS"},
		[][]string{{
			dashOr(pack.Manifest.ProjectID),
			shortCell(pack.Manifest.PackHash, 16),
			strconv.Itoa(pack.Manifest.MemoryVersion),
			strconv.Itoa(pack.Manifest.UsedTokens),
			strconv.Itoa(pack.Manifest.BudgetTokens),
			strconv.Itoa(pack.Manifest.L1Tokens),
		}},
	))
	if len(pack.Sections) > 0 {
		buf.WriteString("\n")
		secRows := make([][]string, 0, len(pack.Sections))
		for _, s := range pack.Sections {
			secRows = append(secRows, []string{
				dashOr(s.Key),
				shortCell(s.Title, 32),
				strconv.Itoa(len(s.Items)),
				strconv.Itoa(s.Tokens),
				strconv.Itoa(s.AllocatedTokens),
				strconv.Itoa(s.DroppedCount),
			})
		}
		buf.Write(renderTable([]string{"SECTION", "TITLE", "ITEMS", "TOKENS", "ALLOCATED", "DROPPED"}, secRows))
	}
	return buf.Bytes(), true
}

func cmdGit(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase git <list|sync> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("git list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" && len(pos) > 0 {
			slug = strings.TrimSpace(pos[0])
		}
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase git list --space <slug>")
			return ExitBadArgs
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/git/repositories", opts.gatewayURL, url.PathEscape(slug))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderGitReposTable)

	case "sync":
		fs := flag.NewFlagSet("git sync", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		ref := fs.String("ref", "", "Optional Git ref to sync (e.g. main)")
		forceFull := fs.Bool("force-full", false, "Force full re-index")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		if len(pos) < 1 {
			writeErrJSON(env.stderr, "usage: fdbase git sync <repoId> [--ref <ref>] [--force-full]")
			return ExitBadArgs
		}
		payload := map[string]any{
			"trigger": "manual",
		}
		if r := strings.TrimSpace(*ref); r != "" {
			payload["ref"] = r
		}
		if *forceFull {
			payload["force_full"] = true
		}
		body, _ := json.Marshal(payload)
		u := fmt.Sprintf("%s/api/v1/git/repositories/%s/sync", opts.gatewayURL, url.PathEscape(pos[0]))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderGitSyncTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown git subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderGitReposTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID               string `json:"id"`
			Slug             string `json:"slug"`
			Provider         string `json:"provider"`
			Status           string `json:"status"`
			LastSyncedCommit string `json:"last_synced_commit"`
			RemoteURL        string `json:"remote_url"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, r := range resp.Items {
		rows = append(rows, []string{
			dashOr(r.ID),
			dashOr(r.Slug),
			dashOr(r.Provider),
			dashOr(r.Status),
			shortCell(r.LastSyncedCommit, 12),
			shortCell(r.RemoteURL, 48),
		})
	}
	return renderTable([]string{"ID", "SLUG", "PROVIDER", "STATUS", "LAST_COMMIT", "REMOTE_URL"}, rows), true
}

func renderGitSyncTable(body []byte) ([]byte, bool) {
	var run struct {
		ID            string `json:"id"`
		RepoID        string `json:"repo_id"`
		RepositoryID  string `json:"repository_id"`
		Status        string `json:"status"`
		Ref           string `json:"ref"`
		AfterSHA      string `json:"after_sha"`
		CommitSHA     string `json:"commit_sha"`
		FilesIndexed  int    `json:"files_indexed"`
		ChunksWritten int    `json:"chunks_written"`
	}
	if err := json.Unmarshal(body, &run); err != nil || run.ID == "" {
		return nil, false
	}
	repoID := run.RepoID
	if repoID == "" {
		repoID = run.RepositoryID
	}
	sha := run.AfterSHA
	if sha == "" {
		sha = run.CommitSHA
	}
	return renderTable(
		[]string{"RUN_ID", "REPO_ID", "STATUS", "REF", "COMMIT", "FILES", "CHUNKS"},
		[][]string{{
			dashOr(run.ID),
			dashOr(repoID),
			dashOr(run.Status),
			dashOr(run.Ref),
			shortCell(sha, 12),
			strconv.Itoa(run.FilesIndexed),
			strconv.Itoa(run.ChunksWritten),
		}},
	), true
}

func cmdMeeting(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase meeting <list> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("meeting list", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		limit := fs.Int("limit", 0, "Maximum meetings to return")
		offset := fs.Int("offset", 0, "Offset for pagination")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" && len(pos) > 0 {
			slug = strings.TrimSpace(pos[0])
		}
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase meeting list --space <slug> [--limit <n>] [--offset <n>]")
			return ExitBadArgs
		}
		q := url.Values{}
		if *limit > 0 {
			q.Set("limit", strconv.Itoa(*limit))
		}
		if *offset > 0 {
			q.Set("offset", strconv.Itoa(*offset))
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/meetings", opts.gatewayURL, url.PathEscape(slug))
		if enc := q.Encode(); enc != "" {
			u += "?" + enc
		}
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderMeetingsTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown meeting subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderMeetingsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID          string `json:"id"`
			Title       string `json:"title"`
			Source      string `json:"source"`
			ConsentMode string `json:"consent_mode"`
			DurationSec int    `json:"duration_sec"`
			CreatedAt   string `json:"created_at"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, m := range resp.Items {
		rows = append(rows, []string{
			dashOr(m.ID),
			shortCell(m.Title, 36),
			dashOr(m.Source),
			dashOr(m.ConsentMode),
			strconv.Itoa(m.DurationSec),
			dashOr(m.CreatedAt),
		})
	}
	return renderTable([]string{"ID", "TITLE", "SOURCE", "CONSENT", "DURATION_S", "CREATED_AT"}, rows), true
}

func cmdCollab(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase collab <backlinks|comment> ...")
		return ExitBadArgs
	}
	switch args[0] {
	case "backlinks":
		fs := flag.NewFlagSet("collab backlinks", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		uri := fs.String("uri", "", "Optional fdb:// URI filter")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase collab backlinks --space <slug> [--uri <fdb://...>]")
			return ExitBadArgs
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/backlinks", opts.gatewayURL, url.PathEscape(slug))
		if trimmedURI := strings.TrimSpace(*uri); trimmedURI != "" {
			u += "?uri=" + url.QueryEscape(trimmedURI)
		}
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderBacklinksTable)

	case "comment":
		fs := flag.NewFlagSet("collab comment", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		uri := fs.String("uri", "", "Target fdb:// URI")
		commentBody := fs.String("body", "", "Comment body text")
		mentions := fs.String("mentions", "", "Optional comma-separated @mentions")
		if _, err := parseInterspersedFlags(fs, args[1:]); err != nil {
			return ExitBadArgs
		}
		var err error
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		targetURI := strings.TrimSpace(*uri)
		text := strings.TrimSpace(*commentBody)
		if slug == "" || targetURI == "" || text == "" {
			writeErrJSON(env.stderr, "usage: fdbase collab comment --space <slug> --uri <fdb://...> --body <text>")
			return ExitBadArgs
		}
		payload := map[string]any{
			"target_uri": targetURI,
			"body":       text,
		}
		if mRaw := strings.TrimSpace(*mentions); mRaw != "" {
			parts := strings.Split(mRaw, ",")
			list := make([]string, 0, len(parts))
			for _, p := range parts {
				if trimmed := strings.TrimSpace(p); trimmed != "" {
					list = append(list, trimmed)
				}
			}
			if len(list) > 0 {
				payload["mentions"] = list
			}
		}
		body, _ := json.Marshal(payload)
		u := fmt.Sprintf("%s/api/v1/spaces/%s/comments", opts.gatewayURL, url.PathEscape(slug))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodPost, u, body, renderCommentTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown collab subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderBacklinksTable(body []byte) ([]byte, bool) {
	type linkItem struct {
		ID       string  `json:"id"`
		FromURI  string  `json:"from_uri"`
		ToURI    string  `json:"to_uri"`
		Relation string  `json:"relation"`
		Weight   float32 `json:"weight"`
	}
	var resp struct {
		URI      string     `json:"uri"`
		Inbound  []linkItem `json:"inbound"`
		Outbound []linkItem `json:"outbound"`
		Edges    []struct {
			ID       string  `json:"id"`
			From     string  `json:"from"`
			To       string  `json:"to"`
			Relation string  `json:"relation"`
			Weight   float32 `json:"weight"`
		} `json:"edges"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Inbound)+len(resp.Outbound))
	for _, b := range resp.Inbound {
		rows = append(rows, []string{
			"inbound",
			dashOr(b.ID),
			shortCell(b.FromURI, 44),
			shortCell(b.ToURI, 44),
			dashOr(b.Relation),
			fmt.Sprintf("%.2f", b.Weight),
		})
	}
	for _, b := range resp.Outbound {
		rows = append(rows, []string{
			"outbound",
			dashOr(b.ID),
			shortCell(b.FromURI, 44),
			shortCell(b.ToURI, 44),
			dashOr(b.Relation),
			fmt.Sprintf("%.2f", b.Weight),
		})
	}
	if len(rows) == 0 && len(resp.Edges) > 0 {
		for _, e := range resp.Edges {
			rows = append(rows, []string{
				"edge",
				dashOr(e.ID),
				shortCell(e.From, 44),
				shortCell(e.To, 44),
				dashOr(e.Relation),
				fmt.Sprintf("%.2f", e.Weight),
			})
		}
	}
	return renderTable([]string{"DIRECTION", "ID", "FROM_URI", "TO_URI", "RELATION", "WEIGHT"}, rows), true
}

func renderCommentTable(body []byte) ([]byte, bool) {
	var c struct {
		ID        string `json:"id"`
		TargetURI string `json:"target_uri"`
		AuthorID  string `json:"author_id"`
		Body      string `json:"body"`
		CreatedAt string `json:"created_at"`
	}
	if err := json.Unmarshal(body, &c); err != nil || c.ID == "" {
		return nil, false
	}
	return renderTable(
		[]string{"ID", "TARGET_URI", "AUTHOR", "BODY", "CREATED_AT"},
		[][]string{{
			dashOr(c.ID),
			shortCell(c.TargetURI, 44),
			dashOr(c.AuthorID),
			shortCell(c.Body, 48),
			dashOr(c.CreatedAt),
		}},
	), true
}

func cmdCloud(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase cloud <stores|conflicts> --space <slug>")
		return ExitBadArgs
	}
	switch args[0] {
	case "stores":
		fs := flag.NewFlagSet("cloud stores", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" && len(pos) > 0 {
			slug = strings.TrimSpace(pos[0])
		}
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase cloud stores --space <slug>")
			return ExitBadArgs
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/asset-stores", opts.gatewayURL, url.PathEscape(slug))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderCloudStoresTable)

	case "conflicts":
		fs := flag.NewFlagSet("cloud conflicts", flag.ContinueOnError)
		fs.SetOutput(env.stderr)
		cf := bindCommonFlags(fs, true)
		space := fs.String("space", "", "Space slug")
		pos, err := parseInterspersedFlags(fs, args[1:])
		if err != nil {
			return ExitBadArgs
		}
		if opts, err = cf.apply(opts, env.getenv); err != nil {
			writeErrJSON(env.stderr, err.Error())
			return ExitBadArgs
		}
		slug := strings.TrimSpace(*space)
		if slug == "" && len(pos) > 0 {
			slug = strings.TrimSpace(pos[0])
		}
		if slug == "" {
			writeErrJSON(env.stderr, "usage: fdbase cloud conflicts --space <slug>")
			return ExitBadArgs
		}
		u := fmt.Sprintf("%s/api/v1/spaces/%s/asset-conflicts", opts.gatewayURL, url.PathEscape(slug))
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, u, nil, renderCloudConflictsTable)

	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown cloud subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderCloudStoresTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID       string `json:"id"`
			Slug     string `json:"slug"`
			Provider string `json:"provider"`
			Role     string `json:"role"`
			SyncMode string `json:"sync_mode"`
			Status   string `json:"status"`
			RootRef  string `json:"root_ref"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, s := range resp.Items {
		rows = append(rows, []string{
			dashOr(s.ID),
			dashOr(s.Slug),
			dashOr(s.Provider),
			dashOr(s.Role),
			dashOr(s.SyncMode),
			dashOr(s.Status),
			shortCell(s.RootRef, 40),
		})
	}
	return renderTable([]string{"ID", "SLUG", "PROVIDER", "ROLE", "SYNC_MODE", "STATUS", "ROOT_REF"}, rows), true
}

func renderCloudConflictsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID               string `json:"id"`
			StoreSlug        string `json:"store_slug"`
			RelPath          string `json:"rel_path"`
			SyncState        string `json:"sync_state"`
			ConflictCopyPath string `json:"conflict_copy_path"`
			SizeBytes        int64  `json:"size_bytes"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, c := range resp.Items {
		rows = append(rows, []string{
			dashOr(c.ID),
			dashOr(c.StoreSlug),
			shortCell(c.RelPath, 36),
			dashOr(c.SyncState),
			shortCell(c.ConflictCopyPath, 40),
			formatBytesHuman(c.SizeBytes),
		})
	}
	return renderTable([]string{"ID", "STORE", "REL_PATH", "SYNC_STATE", "CONFLICT_COPY", "SIZE"}, rows), true
}
