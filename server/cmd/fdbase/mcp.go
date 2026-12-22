package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

const (
	maxMCPStdioLineBytes = 8 << 20 // 8 MiB
	mcpSessionHeader     = "Mcp-Session-Id"
)

// cmdMCP runs a pure-HTTP stdio-to-Streamable-HTTP bridge forwarding newline-delimited
// JSON-RPC 2.0 MCP frames between stdin/stdout and POST <server>/api/v1/mcp.
// Zero database or internal package imports are permitted in cmd/fdbase.
func cmdMCP(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	endpointOverride := fs.String("endpoint", "", "Full MCP endpoint URL (defaults to <url>/api/v1/mcp)")
	serverFlag := fs.String("server", "", "Alias for --url")
	tokenFlag := fs.String("token", "", "Override bearer API/run token")
	if err := fs.Parse(args); err != nil {
		return ExitBadArgs
	}

	baseURLOverride := opts.gatewayURL
	if strings.TrimSpace(*serverFlag) != "" {
		baseURLOverride = *serverFlag
	}
	baseURL := resolveGatewayURL(baseURLOverride, env.getenv)
	endpoint := strings.TrimSpace(*endpointOverride)
	if endpoint == "" {
		endpoint = baseURL + "/api/v1/mcp"
	}

	tokOverride := opts.token
	if strings.TrimSpace(*tokenFlag) != "" {
		tokOverride = *tokenFlag
	}
	token, _, err := resolveTokenForOrigin(tokOverride, baseURL, env.getenv)
	if err != nil {
		fmt.Fprintf(env.stderr, "fdbase mcp: %v\n", err)
		return ExitBadArgs
	}

	client := env.httpClient
	if client == nil {
		client = &http.Client{Timeout: 6 * time.Minute}
	}

	return runMCPStdioBridge(ctx, os.Stdin, env.stdout, env.stderr, client, endpoint, token)
}

func runMCPStdioBridge(
	ctx context.Context,
	in io.Reader,
	out io.Writer,
	errOut io.Writer,
	client *http.Client,
	endpoint string,
	token string,
) int {
	reader := bufio.NewReaderSize(in, 64*1024)
	sessionID := ""

	for {
		line, err := readBoundedMCPLine(reader, maxMCPStdioLineBytes)
		if err != nil {
			if err == io.EOF {
				return ExitOK
			}
			fmt.Fprintf(errOut, "fdbase mcp: read stdin: %v\n", err)
			return ExitBadArgs
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}

		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(trimmed))
		if reqErr != nil {
			writeMCPBridgeError(out, trimmed, -32603, reqErr.Error())
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if sessionID != "" {
			req.Header.Set(mcpSessionHeader, sessionID)
		}

		resp, doErr := client.Do(req)
		if doErr != nil {
			if ctx.Err() != nil {
				return ExitOK
			}
			writeMCPBridgeError(out, trimmed, -32000, fmt.Sprintf("mcp upstream error: %v", doErr))
			continue
		}
		if sid := strings.TrimSpace(resp.Header.Get(mcpSessionHeader)); sid != "" {
			sessionID = sid
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxMCPStdioLineBytes))
		_ = resp.Body.Close()
		if readErr != nil {
			writeMCPBridgeError(out, trimmed, -32000, fmt.Sprintf("read mcp response: %v", readErr))
			continue
		}

		if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			msg := strings.TrimSpace(string(body))
			if msg == "" {
				msg = resp.Status
			}
			writeMCPBridgeError(out, trimmed, -32000, fmt.Sprintf("HTTP %d: %s", resp.StatusCode, msg))
			continue
		}

		clean := bytes.TrimSpace(body)
		if len(clean) == 0 {
			continue
		}
		// Ensure single-line JSON-RPC NDJSON framing on stdout.
		var compacted bytes.Buffer
		if json.Compact(&compacted, clean) == nil {
			clean = compacted.Bytes()
		}
		if _, wErr := out.Write(append(clean, '\n')); wErr != nil {
			fmt.Fprintf(errOut, "fdbase mcp: write stdout: %v\n", wErr)
			return ExitServerError
		}
	}
}

func readBoundedMCPLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		frag, err := r.ReadSlice('\n')
		buf = append(buf, frag...)
		if len(buf) > maxBytes {
			return nil, fmt.Errorf("frame exceeds %d bytes", maxBytes)
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err == io.EOF {
			if len(buf) == 0 {
				return nil, io.EOF
			}
			return buf, nil
		}
		if err != nil {
			return nil, err
		}
		return buf, nil
	}
}

func writeMCPBridgeError(out io.Writer, reqRaw []byte, code int, msg string) {
	var probe struct {
		ID json.RawMessage `json:"id"`
	}
	_ = json.Unmarshal(reqRaw, &probe)
	if len(probe.ID) == 0 || string(bytes.TrimSpace(probe.ID)) == "null" {
		return
	}
	env := map[string]any{
		"jsonrpc": "2.0",
		"id":      probe.ID,
		"error": map[string]any{
			"code":    code,
			"message": msg,
		},
	}
	b, _ := json.Marshal(env)
	_, _ = out.Write(append(b, '\n'))
}
