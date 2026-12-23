package main

import (
	"context"
	"flag"
	"fmt"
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

func main() {
	var (
		transport string
		socket    string
		endpoint  string
		token     string
		slug      string
		heartbeat time.Duration
	)

	flag.StringVar(&transport, "transport", envDefault("FDBASE_WIRE_TRANSPORT", "unix_socket"), "Wire v2 transport: unix_socket | reverse_ws")
	flag.StringVar(&socket, "socket", envDefault("FDBASE_WIRE_UDS_SOCKET", ""), "Unix Domain Socket path (when transport=unix_socket)")
	flag.StringVar(&endpoint, "endpoint", envDefault("FDBASE_WIRE_WS_ENDPOINT", "ws://127.0.0.1:8080/api/v1/ext/wire/ws"), "Reverse WS URL (when transport=reverse_ws)")
	flag.StringVar(&token, "token", envDefault("FDBASE_PLUGIN_TOKEN", ""), "Bearer token sent in X-FDBase-Plugin-Token header")
	flag.StringVar(&slug, "slug", envDefault("FDBASE_PLUGIN_SLUG", "ext-reference"), "Plugin slug")
	flag.DurationVar(&heartbeat, "heartbeat", 15*time.Second, "plugin.health heartbeat interval")
	flag.Parse()

	plug := NewReferencePlugin(Config{
		Slug:              slug,
		Transport:         transport,
		SocketPath:        socket,
		Endpoint:          endpoint,
		Token:             token,
		HeartbeatInterval: heartbeat,
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := plug.Run(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "ext-reference: %v\n", err)
		os.Exit(1)
	}
}
