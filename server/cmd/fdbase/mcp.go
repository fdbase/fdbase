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

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	maxMCPStdioLineBytes = 8 << 20 // 8 MiB
	mcpSessionHeader     = "Mcp-Session-Id"
)

// cmdMCP runs a pure-HTTP stdio-to-Streamable-HTTP bridge powered by the official
// Model Context Protocol Go SDK (`github.com/modelcontextprotocol/go-sdk/mcp`),
// forwarding JSON-RPC 2.0 MCP frames between stdin/stdout and `<server>/api/v1/mcp`.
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

type nopWriteCloser struct {
	io.Writer
}

func (nopWriteCloser) Close() error { return nil }

type mcpBearerTransport struct {
	base  http.RoundTripper
	token string
}

func (t *mcpBearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	if t.token != "" {
		clone.Header.Set("Authorization", "Bearer "+t.token)
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(clone)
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
	if client == nil {
		client = &http.Client{Timeout: 6 * time.Minute}
	}
	authedClient := *client
	if token != "" {
		authedClient.Transport = &mcpBearerTransport{
			base:  client.Transport,
			token: token,
		}
	}

	stdioTransport := &mcp.IOTransport{
		Reader:        io.NopCloser(in),
		Writer:        nopWriteCloser{Writer: out},
		MaxLineLength: maxMCPStdioLineBytes,
	}
	localConn, err := stdioTransport.Connect(ctx)
	if err != nil {
		fmt.Fprintf(errOut, "fdbase mcp: stdio connect: %v\n", err)
		return ExitServerError
	}
	defer func() { _ = localConn.Close() }()

	remoteTransport := &mcp.StreamableClientTransport{
		Endpoint:             endpoint,
		HTTPClient:           &authedClient,
		DisableStandaloneSSE: true,
		MaxRetries:           -1,
	}
	remoteConn, err := remoteTransport.Connect(ctx)
	if err != nil {
		fmt.Fprintf(errOut, "fdbase mcp: remote connect: %v\n", err)
		return ExitServerError
	}
	defer func() { _ = remoteConn.Close() }()

	bridgeCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Forward upstream responses/notifications back to stdout.
	remoteDone := make(chan error, 1)
	go func() {
		for {
			msg, rErr := remoteConn.Read(bridgeCtx)
			if rErr != nil {
				remoteDone <- rErr
				return
			}
			if wErr := localConn.Write(bridgeCtx, msg); wErr != nil {
				remoteDone <- wErr
				return
			}
		}
	}()

	// Forward stdin JSON-RPC messages to upstream Streamable HTTP endpoint.
	for {
		msg, rErr := localConn.Read(bridgeCtx)
		if rErr != nil {
			if errors.Is(rErr, io.EOF) || errors.Is(rErr, context.Canceled) {
				break
			}
			fmt.Fprintf(errOut, "fdbase mcp: read stdin: %v\n", rErr)
			return ExitBadArgs
		}
		if wErr := remoteConn.Write(bridgeCtx, msg); wErr != nil {
			if ctx.Err() != nil {
				break
			}
			if req, ok := msg.(*jsonrpc.Request); ok && req.ID.IsValid() {
				_ = localConn.Write(bridgeCtx, &jsonrpc.Response{
					ID: req.ID,
					Error: &jsonrpc.Error{
						Code:    -32000,
						Message: fmt.Sprintf("mcp upstream error: %v", wErr),
					},
				})
				continue
			}
			fmt.Fprintf(errOut, "fdbase mcp: upstream write: %v\n", wErr)
		}
	}

	// Drain any remaining in-flight responses already queued in remoteConn before closing.
	_ = remoteConn.Close()
	select {
	case <-remoteDone:
	case <-time.After(2 * time.Second):
	}
	return ExitOK
}
