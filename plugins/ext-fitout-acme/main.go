package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"
)

func main() {
	var cfg Config
	flag.StringVar(&cfg.Slug, "slug", "acme-fitout", "Plugin slug")
	flag.StringVar(&cfg.Version, "version", "1.1.0", "Plugin version")
	flag.StringVar(&cfg.SchemaName, "schema", "app_acme_fitout", "Isolated PostgreSQL app_<slug> schema name")
	flag.StringVar(&cfg.Transport, "transport", "reverse_ws", "Wire v2 transport: reverse_ws | unix_socket")
	flag.StringVar(&cfg.Endpoint, "endpoint", "ws://127.0.0.1:8080/api/v1/ext/wire/ws", "Host wire v2 WebSocket endpoint")
	flag.StringVar(&cfg.SocketPath, "socket", "", "Host wire v2 Unix Domain Socket path")
	flag.StringVar(&cfg.Token, "token", os.Getenv("FDBASE_PLUGIN_TOKEN"), "Plugin API token")
	flag.StringVar(&cfg.DatabaseURL, "database-url", os.Getenv("DATABASE_URL"), "Optional PostgreSQL URL for isolated app_<slug> schema CRUD")
	flag.Parse()

	plugin, err := NewAcmeFitoutPlugin(cfg)
	if err != nil {
		log.Fatalf("init ext-fitout-acme: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := plugin.Run(ctx); err != nil {
		log.Fatalf("ext-fitout-acme exited with error: %v", err)
	}
}
