package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/connectors"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kbconnectors"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// OpenDirectDBForCLI initializes a dual-DSN PostgreSQL manager for CLI migration commands.
func OpenDirectDBForCLI(ctx context.Context, cfg config.Config) (*platformdb.Manager, error) {
	pooledURL := strings.TrimSpace(cfg.DatabaseURL)
	directURL := strings.TrimSpace(cfg.DatabaseDirectURL)
	if pooledURL == "" && directURL == "" {
		return nil, errors.New("FDBASE_DATABASE_URL or FDBASE_DATABASE_DIRECT_URL (PostgreSQL 17) is required")
	}
	if pooledURL == "" {
		pooledURL = directURL
	}
	poolCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	dbMgr, err := platformdb.NewManager(poolCtx, platformdb.Config{
		PooledURL: pooledURL,
		DirectURL: directURL,
	})
	if err != nil {
		return nil, fmt.Errorf("postgres dual-dsn manager init failed: %w", err)
	}
	if err := dbMgr.Ping(poolCtx); err != nil {
		dbMgr.Close()
		return nil, fmt.Errorf("postgres ping failed: %w", err)
	}
	return dbMgr, nil
}

// RunAllMigrationsLocked enforces the Startup Schema Version Guard and executes Layer 1 core
// migrations plus ONLY the enabled Layer 3 module migrations under a single global advisory lock.
func RunAllMigrationsLocked(ctx context.Context, directPool *pgxpool.Pool, enabledModules map[string]bool) error {
	if directPool == nil {
		return errors.New("direct database pool is required")
	}

	return storage.WithGlobalMigrateLock(ctx, directPool, func(mCtx context.Context) error {
		if _, err := storage.CheckSchemaCompatibility(mCtx, directPool, config.Version, storage.CheckSchemaCompatibilityOptions{
			KnownModuleMigrations: KnownBuiltinModuleMigrations(),
		}); err != nil {
			return err
		}

		if err := storage.Migrate(mCtx, directPool); err != nil {
			return fmt.Errorf("core storage migration failed: %w", err)
		}
		if err := auth.EnsureAuthChallengesSchema(mCtx, directPool); err != nil {
			return fmt.Errorf("auth_challenges schema migration failed: %w", err)
		}
		if err := auth.EnsureOIDCSchema(mCtx, directPool); err != nil {
			return fmt.Errorf("oidc schema migration failed: %w", err)
		}
		if err := platformjobs.EnsureSchema(mCtx, directPool); err != nil {
			return fmt.Errorf("pg17 jobs schema migration failed: %w", err)
		}

		moduleMigrators := []struct {
			slug string
			fn   func(context.Context, *pgxpool.Pool) error
		}{
			{kb.ModuleSlug, kb.Migrate},
			{tables.ModuleSlug, tables.Migrate},
			{channels.ModuleSlug, channels.Migrate},
			{conversations.ModuleSlug, conversations.Migrate},
			{ragpgvector.ModuleSlug, ragpgvector.Migrate},
			{agentrooms.ModuleSlug, agentrooms.Migrate},
			{workflows.ModuleSlug, workflows.Migrate},
			{projects.ModuleSlug, projects.Migrate},
			{gitkb.ModuleSlug, gitkb.Migrate},
			{meetings.ModuleSlug, meetings.Migrate},
			{calendar.ModuleSlug, calendar.Migrate},
			{collab.ModuleSlug, collab.Migrate},
			{cloudassets.ModuleSlug, cloudassets.Migrate},
			{kbconnectors.ModuleSlug, kbconnectors.Migrate},
			{connectors.ModuleSlug, connectors.Migrate},
			{devstudio.ModuleSlug, devstudio.Migrate},
			{ontology.ModuleSlug, ontology.Migrate},
		}
		for _, mod := range moduleMigrators {
			if !enabledModules[mod.slug] {
				continue
			}
			if err := mod.fn(mCtx, directPool); err != nil {
				return fmt.Errorf("module %s migration failed: %w", mod.slug, err)
			}
		}

		if err := storage.RecordServerSchemaMetadata(mCtx, directPool, config.Version, ""); err != nil {
			return fmt.Errorf("record server schema metadata failed: %w", err)
		}
		return nil
	})
}

// RunMigrateCheckCLI executes --migrate-check and writes the JSON preflight report.
func RunMigrateCheckCLI(ctx context.Context, cfg config.Config, stdout, stderr io.Writer) int {
	dbMgr, err := OpenDirectDBForCLI(ctx, cfg)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer dbMgr.Close()

	opCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	pgCaps := storage.DetectCapabilities(opCtx, dbMgr.Direct())
	ragEnabled, _ := ResolveRAGPluginEnabled(cfg, pgCaps.PGVector)

	report, err := storage.MigrateCheck(opCtx, dbMgr.Direct(), storage.MigrateCheckOptions{
		CurrentVersion:        config.Version,
		KnownModuleMigrations: KnownBuiltinModuleMigrations(),
		CheckPGVector:         ragEnabled,
	})
	if err != nil {
		fmt.Fprintf(stderr, "error: migrate-check failed: %v\n", err)
		return 1
	}
	b, _ := json.MarshalIndent(report, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	if !report.OK {
		return 1
	}
	return 0
}

// RunMigrateOnlyCLI executes --migrate-only and prints the post-migration schema status JSON.
func RunMigrateOnlyCLI(ctx context.Context, cfg config.Config, stdout, stderr io.Writer) int {
	dbMgr, err := OpenDirectDBForCLI(ctx, cfg)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer dbMgr.Close()

	opCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()

	enabledModules, err := ResolveEnabledBuiltinModules(cfg)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	pgCaps := storage.DetectCapabilities(opCtx, dbMgr.Direct())
	ragEnabled, err := ResolveRAGPluginEnabled(cfg, pgCaps.PGVector)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	if ragEnabled {
		enabledModules[ragpgvector.ModuleSlug] = true
	}

	if err := RunAllMigrationsLocked(opCtx, dbMgr.Direct(), enabledModules); err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	status, err := storage.SchemaStatus(opCtx, dbMgr.Direct())
	if err != nil {
		fmt.Fprintf(stderr, "error: inspect schema status after migration: %v\n", err)
		return 1
	}

	b, _ := json.MarshalIndent(map[string]any{
		"ok":                            true,
		"version":                       config.Version,
		"database_name":                 status.DatabaseName,
		"core_head":                     status.CoreHead,
		"core_applied_count":            status.CoreAppliedCount,
		"module_heads":                  status.ModuleHeads,
		"min_compatible_server_version": status.MinCompatibleServerVersion,
		"last_migrated_server_version":  status.LastMigratedServerVersion,
	}, "", "  ")
	_, _ = fmt.Fprintln(stdout, string(b))
	return 0
}
