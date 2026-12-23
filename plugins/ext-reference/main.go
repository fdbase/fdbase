package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func envDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func runCLI(ctx context.Context, args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("ext-reference", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		transport string
		socket    string
		endpoint  string
		token     string
		slug      string
		heartbeat time.Duration
	)

	fs.StringVar(&transport, "transport", envDefault("FDBASE_WIRE_TRANSPORT", "unix_socket"), "Wire v2 transport: unix_socket | reverse_ws | streamable_http")
	fs.StringVar(&socket, "socket", envDefault("FDBASE_WIRE_UDS_SOCKET", ""), "Unix Domain Socket path (when transport=unix_socket)")
	fs.StringVar(&endpoint, "endpoint", envDefault("FDBASE_WIRE_WS_ENDPOINT", "ws://127.0.0.1:8080/api/v1/ext/wire/ws"), "Reverse WS or Streamable HTTP URL (when transport=reverse_ws|streamable_http)")
	fs.StringVar(&token, "token", envDefault("FDBASE_PLUGIN_TOKEN", ""), "Bearer token sent in X-FDBase-Plugin-Token header")
	fs.StringVar(&slug, "slug", envDefault("FDBASE_PLUGIN_SLUG", "ext-reference"), "Plugin slug")
	fs.DurationVar(&heartbeat, "heartbeat", 15*time.Second, "plugin.health heartbeat interval")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	plug := NewReferencePlugin(Config{
		Slug:              slug,
		Transport:         transport,
		SocketPath:        socket,
		Endpoint:          endpoint,
		Token:             token,
		HeartbeatInterval: heartbeat,
	})

	if err := plug.Run(ctx); err != nil {
		fmt.Fprintf(stderr, "ext-reference: %v\n", err)
		return 1
	}
	return 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if code := runCLI(ctx, os.Args[1:], os.Stderr); code != 0 {
		os.Exit(code)
	}
}
