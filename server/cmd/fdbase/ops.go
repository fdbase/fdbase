package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

func cmdExt(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	return dispatchExtSubcommand(ctx, env, opts, args)
}

func cmdExtInstall(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext install", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	noAutoStart := fs.Bool("no-auto-start", false, "Verify and stage code plugin without starting its process immediately")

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
	if len(pos) < 1 || strings.TrimSpace(pos[0]) == "" {
		writeErrJSON(env.stderr, "usage: fdbase ext install <slug> [--no-auto-start] [--json|--table]")
		return ExitBadArgs
	}
	slug := strings.TrimSpace(pos[0])
	autoStart := !*noAutoStart
	reqBody, err := json.Marshal(map[string]any{
		"slug":       slug,
		"auto_start": autoStart,
	})
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return doGatewayFormatted(ctx, env, opts, "table", http.MethodPost, opts.gatewayURL+"/api/v1/extensions/registry/install", reqBody, renderExtInstallTable)
}

func cmdExtUninstall(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext uninstall", flag.ContinueOnError)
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
	if len(pos) < 1 || strings.TrimSpace(pos[0]) == "" {
		writeErrJSON(env.stderr, "usage: fdbase ext uninstall <slug> [--json|--table]")
		return ExitBadArgs
	}
	slug := strings.TrimSpace(pos[0])
	reqBody, err := json.Marshal(map[string]any{
		"slug": slug,
	})
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return doGatewayFormatted(ctx, env, opts, "table", http.MethodPost, opts.gatewayURL+"/api/v1/extensions/registry/uninstall", reqBody, renderExtUninstallTable)
}

func renderExtInstallTable(body []byte) ([]byte, bool) {
	var resp struct {
		Slug         string   `json:"slug"`
		InstallOrder []string `json:"install_order"`
		Steps        []struct {
			Slug              string `json:"slug"`
			Species           string `json:"species"`
			Tier              string `json:"tier"`
			Version           string `json:"version"`
			Action            string `json:"action"`
			SignatureVerified bool   `json:"signature_verified"`
			Running           bool   `json:"running"`
		} `json:"steps"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || resp.Slug == "" {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Steps))
	for _, st := range resp.Steps {
		rows = append(rows, []string{
			dashOr(st.Slug),
			dashOr(st.Version),
			dashOr(st.Species),
			dashOr(st.Tier),
			dashOr(st.Action),
			strconv.FormatBool(st.SignatureVerified),
			strconv.FormatBool(st.Running),
		})
	}
	return renderTable([]string{"SLUG", "VERSION", "SPECIES", "TIER", "ACTION", "VERIFIED", "RUNNING"}, rows), true
}

func renderExtUninstallTable(body []byte) ([]byte, bool) {
	var resp struct {
		Slug            string `json:"slug"`
		Uninstalled     bool   `json:"uninstalled"`
		Kind            string `json:"kind"`
		SchemaPreserved bool   `json:"schema_preserved"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || resp.Slug == "" {
		return nil, false
	}
	return renderTable(
		[]string{"SLUG", "UNINSTALLED", "KIND", "SCHEMA_PRESERVED"},
		[][]string{{
			dashOr(resp.Slug),
			strconv.FormatBool(resp.Uninstalled),
			dashOr(resp.Kind),
			strconv.FormatBool(resp.SchemaPreserved),
		}},
	), true
}

func renderExtensionsTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			Slug    string   `json:"slug"`
			ID      string   `json:"id"`
			Version string   `json:"version"`
			Tier    string   `json:"tier"`
			Slots   []string `json:"slots"`
			Health  struct {
				Healthy bool   `json:"healthy"`
				State   string `json:"state"`
				Message string `json:"message"`
			} `json:"health"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, it := range resp.Items {
		slug := it.Slug
		if slug == "" {
			slug = it.ID
		}
		health := it.Health.State
		if health == "" {
			if it.Health.Healthy {
				health = "healthy"
			} else {
				health = "unhealthy"
			}
		}
		slots := strings.Join(it.Slots, ",")
		rows = append(rows, []string{
			dashOr(slug),
			dashOr(it.Version),
			dashOr(it.Tier),
			dashOr(health),
			dashOr(slots),
			shortCell(it.Health.Message, 48),
		})
	}
	return renderTable([]string{"SLUG", "VERSION", "TIER", "HEALTH", "SLOTS", "MESSAGE"}, rows), true
}

func cmdCluster(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase cluster <status> [--json|--table]")
		return ExitBadArgs
	}
	switch args[0] {
	case "status":
		fs := flag.NewFlagSet("cluster status", flag.ContinueOnError)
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
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, opts.gatewayURL+"/api/v1/system/cluster", nil, renderClusterStatusTable)
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown cluster subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderClusterStatusTable(body []byte) ([]byte, bool) {
	var resp struct {
		HAEnabled    bool   `json:"ha_enabled"`
		NodeID       string `json:"node_id"`
		Channel      string `json:"channel"`
		BusConnected bool   `json:"bus_connected"`
		PeerURL      string `json:"peer_url"`
		Nodes        []struct {
			NodeID   string `json:"node_id"`
			PeerURL  string `json:"peer_url"`
			Status   string `json:"status"`
			Self     bool   `json:"self"`
			LastSeen string `json:"last_seen"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}

	var buf bytes.Buffer
	buf.Write(renderTable(
		[]string{"NODE_ID", "HA_ENABLED", "BUS_CONNECTED", "CHANNEL", "PEER_URL"},
		[][]string{{
			dashOr(resp.NodeID),
			strconv.FormatBool(resp.HAEnabled),
			strconv.FormatBool(resp.BusConnected),
			dashOr(resp.Channel),
			dashOr(resp.PeerURL),
		}},
	))
	if len(resp.Nodes) > 0 {
		buf.WriteString("\n")
		peerRows := make([][]string, 0, len(resp.Nodes))
		for _, n := range resp.Nodes {
			peerRows = append(peerRows, []string{
				dashOr(n.NodeID),
				dashOr(n.Status),
				strconv.FormatBool(n.Self),
				dashOr(n.PeerURL),
				dashOr(n.LastSeen),
			})
		}
		buf.Write(renderTable([]string{"PEER_NODE_ID", "STATUS", "SELF", "PEER_URL", "LAST_SEEN"}, peerRows))
	}
	return buf.Bytes(), true
}

func cmdNode(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase node <list> [--json|--table]")
		return ExitBadArgs
	}
	switch args[0] {
	case "list":
		fs := flag.NewFlagSet("node list", flag.ContinueOnError)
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
		return doGatewayFormatted(ctx, env, opts, "json", http.MethodGet, opts.gatewayURL+"/api/v1/compute-nodes", nil, renderComputeNodesTable)
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown node subcommand: %s", args[0]))
		return ExitBadArgs
	}
}

func renderComputeNodesTable(body []byte) ([]byte, bool) {
	var resp struct {
		Items []struct {
			ID            string `json:"id"`
			Slug          string `json:"slug"`
			Name          string `json:"name"`
			Kind          string `json:"kind"`
			RuntimeDriver string `json:"runtime_driver"`
			MaxSlots      int    `json:"max_slots"`
			ActiveSlots   int    `json:"active_slots"`
			Status        string `json:"status"`
			EndpointURL   string `json:"endpoint_url"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, false
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, n := range resp.Items {
		slots := fmt.Sprintf("%d/%d", n.ActiveSlots, n.MaxSlots)
		rows = append(rows, []string{
			dashOr(n.ID),
			dashOr(n.Slug),
			dashOr(n.Kind),
			dashOr(n.RuntimeDriver),
			slots,
			dashOr(n.Status),
			shortCell(n.EndpointURL, 48),
		})
	}
	return renderTable([]string{"ID", "SLUG", "KIND", "DRIVER", "SLOTS", "STATUS", "ENDPOINT"}, rows), true
}
