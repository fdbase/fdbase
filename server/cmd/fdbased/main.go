package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/fdbase/fdbase/server/internal/bootstrap"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		os.Exit(runAdminCLI(context.Background(), os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}

	dumpOpenAPI := flag.Bool("dump-openapi", false, "Print OpenAPI 3.1 JSON schema and exit")
	showVersion := flag.Bool("version", false, "Print fdbased version and exit")
	initDirs := flag.Bool("init-dirs", false, "Initialize standard data directories and permissions, then exit")
	migrateCheck := flag.Bool("migrate-check", false, "Run read-only PostgreSQL 17 migration preflight checks, print JSON report, and exit")
	migrateOnly := flag.Bool("migrate-only", false, "Run core, auth/jobs, and all 8 module migrations under global advisory lock, then exit")
	reconcileAppSchemas := flag.Bool("reconcile-app-schemas", false, "Reconcile app_% PostgreSQL schemas and role_app_<slug> grants after backup restore, then exit")
	agentSupervisor := flag.Bool("agent-supervisor", false, "Run dedicated UID 10002 agent process supervisor over Unix domain socket")
	supervisorSocket := flag.String("supervisor-socket", "", "Unix domain socket path for --agent-supervisor (defaults to FDBASE_AGENT_SUPERVISOR_SOCKET)")
	dataDirFlag := flag.String("data-dir", "", "Override FDBASE_DATA_DIR")
	flag.Parse()

	if *showVersion {
		fmt.Printf("fdbased %s\n", config.Version)
		return
	}

	cfg := config.Load()
	if strings.TrimSpace(*dataDirFlag) != "" {
		cfg.DataDir = strings.TrimSpace(*dataDirFlag)
	}

	if *agentSupervisor {
		sockPath := strings.TrimSpace(*supervisorSocket)
		if sockPath == "" {
			sockPath = strings.TrimSpace(cfg.AgentSupervisorSocket)
		}
		if sockPath == "" {
			sockPath = filepath.Join(cfg.DataDir, "runtime", "supervisor", "agent-supervisor.sock")
		}
		var allowedPeerUID *int
		if cfg.AgentUID > 0 && os.Geteuid() == cfg.AgentUID && cfg.ControlPlaneUID > 0 && cfg.ControlPlaneUID != cfg.AgentUID {
			// Production Dual-UID topology: agent supervisor only accepts commands from configured ControlPlaneUID.
			controlPlaneUID := cfg.ControlPlaneUID
			allowedPeerUID = &controlPlaneUID
		}
		srv, err := drivers.NewAgentSupervisorServer(drivers.AgentSupervisorConfig{
			SocketPath:     sockPath,
			ExpectedUID:    cfg.AgentUID,
			AllowedPeerUID: allowedPeerUID,
		})
		if err != nil {
			slog.Error("failed to start agent supervisor", "socket", sockPath, "error", err)
			os.Exit(1)
		}
		sCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		slog.Info("fdbased agent supervisor listening", "socket", sockPath, "euid", os.Geteuid())
		if err := srv.Serve(sCtx); err != nil {
			slog.Error("agent supervisor exited with error", "error", err)
			os.Exit(1)
		}
		return
	}

	if *migrateCheck {
		os.Exit(bootstrap.RunMigrateCheckCLI(context.Background(), cfg, os.Stdout, os.Stderr))
	}
	if *migrateOnly {
		os.Exit(bootstrap.RunMigrateOnlyCLI(context.Background(), cfg, os.Stdout, os.Stderr))
	}
	if *reconcileAppSchemas {
		os.Exit(runAdminReconcileAppSchemasWithConfig(context.Background(), cfg, os.Stdout, os.Stderr))
	}

	if *initDirs {
		if err := cfg.EnsureDataDirs(); err != nil {
			slog.Error("failed to initialize data directories", "data_dir", cfg.DataDir, "error", err)
			os.Exit(1)
		}
		return
	}

	if *dumpOpenAPI {
		_, api := bootstrap.BuildControlPlaneRouter(bootstrap.ControlPlaneRuntime{
			Cfg:                  cfg,
			BrandMgr:             brand.NewManager(""),
			IncludeAllForOpenAPI: true,
		})
		b, err := json.MarshalIndent(api.OpenAPI(), "", "  ")
		if err != nil {
			slog.Error("failed to serialize openapi schema", "error", err)
			os.Exit(1)
		}
		fmt.Println(string(b))
		return
	}

	if limitBytes, applied := memory.ApplyProcessMemoryLimit(); applied {
		slog.Info("configured process memory limit", "gomemlimit_bytes", limitBytes, "gomemlimit_mib", limitBytes/(1024*1024))
	}

	bootstrap.RunDaemon(cfg)
}
