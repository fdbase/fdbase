package overlay

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/storage"
)

const (
	adoptLockKeyPrefix = "fdbase_adopt_external_v1_"
	adoptLockTimeout   = "5s"
	adoptStmtTimeout   = "5min"
)

var (
	// ErrUnknownExternalPlugin is returned when a requested plugin slug is not in the
	// strictly controlled ADR-0006 §4.2 external adoption whitelist.
	ErrUnknownExternalPlugin = fmt.Errorf("%w: unknown external plugin slug", ErrInvalidInput)

	// ErrProtectedCoreTable is returned if any operation attempts to move or alter a
	// core/retained host table (e.g. users, spaces, organizations, agent_runs, im_channels, kb_connector_*).
	ErrProtectedCoreTable = errors.New("overlay: refusing to touch protected core or retained table")

	// ErrAdoptConflict is returned when the same table exists simultaneously in both
	// public and target app_<slug> schemas; FDBase never drops tables to resolve conflicts.
	ErrAdoptConflict = errors.New("overlay: table exists in both public and target schema")
)

// ExternalPluginTableSpec defines the strictly allowlisted legacy public tables and
// module_schema_migrations slugs owned by an extracted external plugin (ADR-0006 §4.2).
type ExternalPluginTableSpec struct {
	PluginSlug  string   `json:"plugin_slug"`
	ModuleSlugs []string `json:"module_slugs"`
	Tables      []string `json:"tables"`
}

// AdoptExternalOptions configures AdoptExternalPluginTables / RollbackExternalPluginTables.
type AdoptExternalOptions struct {
	PluginSlug string `json:"plugin_slug"`
	DryRun     bool   `json:"dry_run"`
}

// CrossSchemaFKInfo describes a cross-schema foreign key (either outgoing from an adopted
// table to a table remaining in `public`, or incoming from a retained `public` table such as
// `public.agent_runs` into an adopted table).
type CrossSchemaFKInfo struct {
	ConstraintName string   `json:"constraint_name"`
	Direction      string   `json:"direction,omitempty"`     // "outgoing" or "incoming"
	SourceSchema   string   `json:"source_schema,omitempty"` // schema owning the FK constraint
	SourceTable    string   `json:"source_table,omitempty"`  // table owning the FK constraint
	Columns        []string `json:"columns"`
	RefSchema      string   `json:"ref_schema"`
	RefTable       string   `json:"ref_table"`
	RefColumns     []string `json:"ref_columns,omitempty"`
	UpdateAction   string   `json:"update_action,omitempty"`
	DeleteAction   string   `json:"delete_action,omitempty"`
	HasIndex       bool     `json:"has_index"`
	CreatedIndex   string   `json:"created_index,omitempty"`
	Dropped        bool     `json:"dropped"`
}

// AdoptTableReport captures per-table inspection and execution details for an adopt or rollback run.
type AdoptTableReport struct {
	TableName        string              `json:"table_name"`
	InitialLocation  string              `json:"initial_location"` // "public", "target", "missing"
	FinalLocation    string              `json:"final_location"`   // "public", "target", "missing"
	RowCount         int64               `json:"row_count"`
	Action           string              `json:"action"` // "adopted", "would_adopt", "already_in_target", "rolled_back", "would_rollback", "already_in_public", "missing"
	CrossSchemaFKs   []CrossSchemaFKInfo `json:"cross_schema_fks,omitempty"`
	PreservedIndexes []string            `json:"preserved_indexes,omitempty"`
	SpaceSlugAdded   bool                `json:"space_slug_added,omitempty"`
	SpaceSlugUpdated int64               `json:"space_slug_updated,omitempty"`
}

// AdoptExternalResult summarizes a dry-run plan or applied execution of zero-downtime
// PostgreSQL `ALTER TABLE ... SET SCHEMA` external table adoption or rollback.
type AdoptExternalResult struct {
	PluginSlug          string             `json:"plugin_slug"`
	ModuleSlugs         []string           `json:"module_slugs"`
	TargetSchema        string             `json:"target_schema"`
	RoleName            string             `json:"role_name"`
	Mode                string             `json:"mode"` // "adopt" or "rollback"
	DryRun              bool               `json:"dry_run"`
	Applied             bool               `json:"applied"`
	ExternalOwnedMarked bool               `json:"external_owned_marked"`
	Tables              []AdoptTableReport `json:"tables"`
	PlannedActions      []string           `json:"planned_actions,omitempty"`
	ExecutedAt          time.Time          `json:"executed_at"`
}

// externalPluginTableWhitelist is the immutable, controlled ADR-0006 §4.2 mapping from
// extracted workspace-suite plugin slugs to their exact legacy public tables.
var externalPluginTableWhitelist = map[string]ExternalPluginTableSpec{
	"workspace-calendar": {
		PluginSlug:  "workspace-calendar",
		ModuleSlugs: []string{"mod-calendar"},
		Tables: []string{
			"calendars",
			"calendar_events",
			"event_occurrences",
			"calendar_sync_outbox",
			"calendar_reminder_dispatches",
		},
	},
	"workspace-meetings": {
		PluginSlug:  "workspace-meetings",
		ModuleSlugs: []string{"meetings"},
		Tables: []string{
			"meetings",
			"meeting_rules",
			"meeting_attachments",
			"org_voiceprint_policies",
			"speaker_voiceprints",
			"voiceprint_prototypes",
			"asr_glossary_terms",
			"asr_evolution_candidates",
			"capture_sessions",
			"audio_segments",
			"meeting_action_proposals",
			"meeting_evidence_links",
		},
	},
	"workspace-projects": {
		PluginSlug:  "workspace-projects",
		ModuleSlugs: []string{"projects"},
		Tables: []string{
			"projects",
			"project_members",
			"project_links",
			"project_memory",
		},
	},
	"workspace-hub-chat": {
		PluginSlug:  "workspace-hub-chat",
		ModuleSlugs: []string{"conversations", "agent-rooms"},
		Tables: []string{
			"conversations",
			"conversation_participants",
			"conversation_messages",
			"conversation_groups",
			"conversation_thread_reads",
			"agent_profiles",
		},
	},
}

// spaceSlugBackfillTables enumerates the legacy public tables that lack `space_slug`,
// whereas external workspace-suite plugin PGStore queries unconditionally reference
// `space_slug TEXT NOT NULL DEFAULT ”`.
var spaceSlugBackfillTables = map[string]struct{}{
	"calendars":                {},
	"calendar_events":          {},
	"meetings":                 {},
	"meeting_rules":            {},
	"asr_glossary_terms":       {},
	"asr_evolution_candidates": {},
	"capture_sessions":         {},
	"meeting_action_proposals": {},
	"meeting_evidence_links":   {},
	"projects":                 {},
	"conversations":            {},
	"conversation_groups":      {},
	"agent_profiles":           {},
}

// protectedCoreTables explicitly blocks any attempt to move or alter core kernel or
// host-retained tables (ADR-0006 §3 & §4.2 hard safety rail).
var protectedCoreTables = map[string]struct{}{
	// Core L1 identity, tenancy, security & governance tables
	"users":                    {},
	"spaces":                   {},
	"organizations":            {},
	"departments":              {},
	"auth_sessions":            {},
	"auth_challenges":          {},
	"api_tokens":               {},
	"user_identities":          {},
	"oidc_providers":           {},
	"run_token_revocations":    {},
	"space_grants":             {},
	"space_files":              {},
	"space_file_versions":      {},
	"space_folders":            {},
	"share_links":              {},
	"model_providers":          {},
	"model_aliases":            {},
	"llm_usage_logs":           {},
	"approval_requests":        {},
	"audit_logs":               {},
	"webhook_endpoints":        {},
	"webhook_deliveries":       {},
	"fdbase_jobs":              {},
	"schema_migrations":        {},
	"module_schema_migrations": {},
	"schema_metadata":          {},
	"fitout_bundles":           {},
	"fitout_tenant_overlays":   {},
	"fitout_releases":          {},
	// Explicitly retained host tables under ADR-0006 Option B
	"agent_runs":             {},
	"im_channels":            {},
	"kb_connector_bindings":  {},
	"kb_connector_documents": {},
	"kb_connector_sync_runs": {},
}

// IsProtectedCoreTable reports whether tableName is a core kernel or host-retained table
// that must never be moved or altered by external plugin adoption.
func IsProtectedCoreTable(tableName string) bool {
	t := strings.ToLower(strings.TrimSpace(tableName))
	if t == "" {
		return true
	}
	if strings.HasPrefix(t, "kb_connector_") {
		return true
	}
	_, protected := protectedCoreTables[t]
	return protected
}

// ListAdoptableExternalPlugins returns all allowlisted external plugin table specifications
// sorted by plugin slug (returning defensive copies).
func ListAdoptableExternalPlugins() []ExternalPluginTableSpec {
	slugs := make([]string, 0, len(externalPluginTableWhitelist))
	for slug := range externalPluginTableWhitelist {
		slugs = append(slugs, slug)
	}
	sort.Strings(slugs)
	out := make([]ExternalPluginTableSpec, 0, len(slugs))
	for _, slug := range slugs {
		spec := externalPluginTableWhitelist[slug]
		out = append(out, ExternalPluginTableSpec{
			PluginSlug:  spec.PluginSlug,
			ModuleSlugs: append([]string(nil), spec.ModuleSlugs...),
			Tables:      append([]string(nil), spec.Tables...),
		})
	}
	return out
}

// LookupExternalPluginTables resolves an allowlisted plugin slug to its exact table spec
// and enforces the protected core/retained table invariant on every table entry.
func LookupExternalPluginTables(pluginSlug string) (ExternalPluginTableSpec, error) {
	slug := strings.ToLower(strings.TrimSpace(pluginSlug))
	spec, ok := externalPluginTableWhitelist[slug]
	if !ok {
		return ExternalPluginTableSpec{}, fmt.Errorf("%w: %q is not an allowlisted workspace plugin", ErrUnknownExternalPlugin, pluginSlug)
	}
	for _, tbl := range spec.Tables {
		if IsProtectedCoreTable(tbl) {
			return ExternalPluginTableSpec{}, fmt.Errorf("%w: table %q is protected", ErrProtectedCoreTable, tbl)
		}
	}
	return ExternalPluginTableSpec{
		PluginSlug:  spec.PluginSlug,
		ModuleSlugs: append([]string(nil), spec.ModuleSlugs...),
		Tables:      append([]string(nil), spec.Tables...),
	}, nil
}

// AdoptExternalPluginTables executes (or dry-runs) zero-downtime metadata-only PostgreSQL table
// adoption from `public` into `app_<slug>` for an allowlisted extracted plugin:
//  1. Validates plugin slug against the controlled whitelist & protected core table guard.
//  2. In DryRun mode: inspects table existence, exact row counts, and cross-schema FKs without
//     writing to PostgreSQL, returning an actionable execution plan.
//  3. In live mode (single PostgreSQL transaction + advisory lock):
//     - Provisions isolated schema `app_<slug>` and least-privilege role `role_app_<slug>` via
//     schema_isolation.go.
//     - Softens both outgoing physical FKs targeting tables remaining in `public` (organizations, spaces,
//     users, agent_runs, etc.) and incoming physical FKs from retained `public` tables (such as
//     `public.agent_runs`) while preserving or creating covering B-Tree indexes.
//     - Moves each table via zero-copy `ALTER TABLE public.<tbl> SET SCHEMA app_<slug>` (NEVER drops tables).
//     - Idempotently adds and backfills `space_slug` from `public.spaces.slug` on legacy workspace tables.
//     - Grants least-privilege DML/sequence permissions on adopted tables to `role_app_<slug>`.
//     - Marks associated module_schema_migrations rows as `external_owned`.
func AdoptExternalPluginTables(ctx context.Context, pool *pgxpool.Pool, opts AdoptExternalOptions) (*AdoptExternalResult, error) {
	if pool == nil {
		return nil, fmt.Errorf("%w: pgx pool is nil", ErrInvalidInput)
	}
	spec, err := LookupExternalPluginTables(opts.PluginSlug)
	if err != nil {
		return nil, err
	}
	targetSchema, err := AppSchemaNameForSlug(spec.PluginSlug)
	if err != nil {
		return nil, err
	}
	roleName := "role_" + targetSchema
	if !pgRoleNamePattern.MatchString(roleName) {
		return nil, fmt.Errorf("%w: derived role name %q is invalid", ErrInvalidSchemaName, roleName)
	}

	if opts.DryRun {
		return inspectAdoptExternalPlan(ctx, pool, spec, targetSchema, roleName)
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("overlay: begin adopt transaction for %s: %w", spec.PluginSlug, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := configureAdoptTxLock(ctx, tx, spec.PluginSlug); err != nil {
		return nil, err
	}

	// Ensure target schema app_<slug> and isolated role_app_<slug> exist inside this transaction.
	iso, err := ensureAppSchemaIsolationExec(ctx, tx, spec.PluginSlug)
	if err != nil {
		return nil, err
	}

	pluginTableSet := toStringSet(spec.Tables)
	schemaIdent := pgx.Identifier{iso.SchemaName}.Sanitize()
	roleIdent := pgx.Identifier{iso.RoleName}.Sanitize()

	res := &AdoptExternalResult{
		PluginSlug:   spec.PluginSlug,
		ModuleSlugs:  append([]string(nil), spec.ModuleSlugs...),
		TargetSchema: iso.SchemaName,
		RoleName:     iso.RoleName,
		Mode:         "adopt",
		DryRun:       false,
		Tables:       make([]AdoptTableReport, 0, len(spec.Tables)),
		ExecutedAt:   time.Now().UTC(),
	}

	for _, tbl := range spec.Tables {
		if IsProtectedCoreTable(tbl) {
			return nil, fmt.Errorf("%w: %q", ErrProtectedCoreTable, tbl)
		}
		inPublic, err := relationExistsInSchema(ctx, tx, "public", tbl)
		if err != nil {
			return nil, err
		}
		inTarget, err := relationExistsInSchema(ctx, tx, iso.SchemaName, tbl)
		if err != nil {
			return nil, err
		}
		if inPublic && inTarget {
			return nil, fmt.Errorf("%w: table %q exists in both public and %s", ErrAdoptConflict, tbl, iso.SchemaName)
		}

		tblReport := AdoptTableReport{TableName: tbl}
		switch {
		case !inPublic && !inTarget:
			tblReport.InitialLocation = "missing"
			tblReport.FinalLocation = "missing"
			tblReport.Action = "missing"
			res.Tables = append(res.Tables, tblReport)
			continue

		case inTarget:
			tblReport.InitialLocation = "target"
			tblReport.FinalLocation = "target"
			tblReport.Action = "already_in_target"
			cnt, err := countTableRows(ctx, tx, iso.SchemaName, tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt

			// Idempotently soften any residual outgoing/incoming cross-schema FKs, ensure space_slug
			// column + backfill, and ensure least-privilege grants on the target table.
			fks, indexes, err := softenCrossSchemaFKsTx(ctx, tx, iso.SchemaName, tbl, iso.SchemaName, spec.PluginSlug, pluginTableSet)
			if err != nil {
				return nil, err
			}
			tblReport.CrossSchemaFKs = fks
			tblReport.PreservedIndexes = indexes
			slugAdded, slugUpdated, err := ensureSpaceSlugColumnAndBackfillTx(ctx, tx, iso.SchemaName, tbl)
			if err != nil {
				return nil, err
			}
			tblReport.SpaceSlugAdded = slugAdded
			tblReport.SpaceSlugUpdated = slugUpdated
			if err := transferAdoptedTableAndSequencesOwnerTx(ctx, tx, iso.SchemaName, tbl, iso.RoleName); err != nil {
				return nil, err
			}
			if err := grantAdoptedTableLeastPrivilegeTx(ctx, tx, iso.SchemaName, tbl, roleIdent); err != nil {
				return nil, err
			}
			res.Tables = append(res.Tables, tblReport)

		case inPublic:
			tblReport.InitialLocation = "public"
			cnt, err := countTableRows(ctx, tx, "public", tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt

			// 1. Soften both outgoing and incoming cross-schema FKs while guaranteeing covering indexes
			//    and recording FK metadata in app_<slug>._fdbase_softened_fks for lossless rollback.
			fks, indexes, err := softenCrossSchemaFKsTx(ctx, tx, "public", tbl, iso.SchemaName, spec.PluginSlug, pluginTableSet)
			if err != nil {
				return nil, err
			}
			tblReport.CrossSchemaFKs = fks
			tblReport.PreservedIndexes = indexes

			// 2. Zero-copy metadata-only schema reassignment (NEVER drops or copies rows).
			tblIdent := pgx.Identifier{tbl}.Sanitize()
			moveSQL := fmt.Sprintf(`ALTER TABLE public.%s SET SCHEMA %s`, tblIdent, schemaIdent)
			if _, err := tx.Exec(ctx, moveSQL); err != nil {
				return nil, fmt.Errorf("overlay: move public.%s to %s: %w", tbl, iso.SchemaName, err)
			}

			// 3. Idempotently add and backfill space_slug from public.spaces.slug for legacy tables.
			slugAdded, slugUpdated, err := ensureSpaceSlugColumnAndBackfillTx(ctx, tx, iso.SchemaName, tbl)
			if err != nil {
				return nil, err
			}
			tblReport.SpaceSlugAdded = slugAdded
			tblReport.SpaceSlugUpdated = slugUpdated

			// 4. Transfer table + owned sequence DDL ownership to role_app_<slug> (preserving host SELECT)
			//    and grant least-privilege DML + owned sequence permissions.
			if err := transferAdoptedTableAndSequencesOwnerTx(ctx, tx, iso.SchemaName, tbl, iso.RoleName); err != nil {
				return nil, err
			}
			if err := grantAdoptedTableLeastPrivilegeTx(ctx, tx, iso.SchemaName, tbl, roleIdent); err != nil {
				return nil, err
			}

			tblReport.FinalLocation = "target"
			tblReport.Action = "adopted"
			res.Tables = append(res.Tables, tblReport)
		}
	}

	// Ensure sequences moved into app_<slug> are usable by role_app_<slug> for SERIAL/IDENTITY inserts.
	if _, err := tx.Exec(ctx, fmt.Sprintf(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %s TO %s`, schemaIdent, roleIdent)); err != nil {
		return nil, fmt.Errorf("overlay: grant sequence privileges in %s to %s: %w", iso.SchemaName, iso.RoleName, err)
	}

	// Mark all associated built-in module migration records as external_owned inside the same transaction.
	for _, modSlug := range spec.ModuleSlugs {
		if err := storage.MarkModuleExternalOwnedTx(ctx, tx, modSlug, iso.SchemaName); err != nil {
			return nil, fmt.Errorf("overlay: mark module %s external_owned: %w", modSlug, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("overlay: commit adopt transaction for %s: %w", spec.PluginSlug, err)
	}

	res.Applied = true
	res.ExternalOwnedMarked = true
	return res, nil
}

// RollbackExternalPluginTables atomically moves adopted tables back from `app_<slug>` into
// `public` via `ALTER TABLE app_<slug>.<tbl> SET SCHEMA public`, revokes `role_app_<slug>`
// privileges on the restored tables, and clears the `external_owned` marker in
// `module_schema_migrations`. Supports DryRun and never executes DROP TABLE.
func RollbackExternalPluginTables(ctx context.Context, pool *pgxpool.Pool, opts AdoptExternalOptions) (*AdoptExternalResult, error) {
	if pool == nil {
		return nil, fmt.Errorf("%w: pgx pool is nil", ErrInvalidInput)
	}
	spec, err := LookupExternalPluginTables(opts.PluginSlug)
	if err != nil {
		return nil, err
	}
	targetSchema, err := AppSchemaNameForSlug(spec.PluginSlug)
	if err != nil {
		return nil, err
	}
	roleName := "role_" + targetSchema
	if !pgRoleNamePattern.MatchString(roleName) {
		return nil, fmt.Errorf("%w: derived role name %q is invalid", ErrInvalidSchemaName, roleName)
	}

	if opts.DryRun {
		return inspectRollbackExternalPlan(ctx, pool, spec, targetSchema, roleName)
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("overlay: begin rollback transaction for %s: %w", spec.PluginSlug, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := configureAdoptTxLock(ctx, tx, spec.PluginSlug); err != nil {
		return nil, err
	}

	var roleExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`, roleName).Scan(&roleExists); err != nil {
		return nil, fmt.Errorf("overlay: check role %s: %w", roleName, err)
	}
	schemaIdent := pgx.Identifier{targetSchema}.Sanitize()
	roleIdent := pgx.Identifier{roleName}.Sanitize()

	res := &AdoptExternalResult{
		PluginSlug:   spec.PluginSlug,
		ModuleSlugs:  append([]string(nil), spec.ModuleSlugs...),
		TargetSchema: targetSchema,
		RoleName:     roleName,
		Mode:         "rollback",
		DryRun:       false,
		Tables:       make([]AdoptTableReport, 0, len(spec.Tables)),
		ExecutedAt:   time.Now().UTC(),
	}

	for _, tbl := range spec.Tables {
		if IsProtectedCoreTable(tbl) {
			return nil, fmt.Errorf("%w: %q", ErrProtectedCoreTable, tbl)
		}
		inPublic, err := relationExistsInSchema(ctx, tx, "public", tbl)
		if err != nil {
			return nil, err
		}
		inTarget, err := relationExistsInSchema(ctx, tx, targetSchema, tbl)
		if err != nil {
			return nil, err
		}
		if inPublic && inTarget {
			return nil, fmt.Errorf("%w: table %q exists in both public and %s", ErrAdoptConflict, tbl, targetSchema)
		}

		tblReport := AdoptTableReport{TableName: tbl}
		switch {
		case !inPublic && !inTarget:
			tblReport.InitialLocation = "missing"
			tblReport.FinalLocation = "missing"
			tblReport.Action = "missing"

		case inPublic:
			tblReport.InitialLocation = "public"
			tblReport.FinalLocation = "public"
			tblReport.Action = "already_in_public"
			cnt, err := countTableRows(ctx, tx, "public", tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt
			if err := restoreRolledBackTableOwnerTx(ctx, tx, "public", tbl, roleName, roleExists); err != nil {
				return nil, err
			}
			if roleExists {
				tblIdent := pgx.Identifier{tbl}.Sanitize()
				if _, err := tx.Exec(ctx, fmt.Sprintf(`REVOKE ALL ON TABLE public.%s FROM %s`, tblIdent, roleIdent)); err != nil {
					return nil, fmt.Errorf("overlay: revoke public.%s from %s: %w", tbl, roleName, err)
				}
			}

		case inTarget:
			tblReport.InitialLocation = "target"
			cnt, err := countTableRows(ctx, tx, targetSchema, tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt

			tblIdent := pgx.Identifier{tbl}.Sanitize()
			moveBackSQL := fmt.Sprintf(`ALTER TABLE %s.%s SET SCHEMA public`, schemaIdent, tblIdent)
			if _, err := tx.Exec(ctx, moveBackSQL); err != nil {
				return nil, fmt.Errorf("overlay: move %s.%s back to public: %w", targetSchema, tbl, err)
			}
			if err := restoreRolledBackTableOwnerTx(ctx, tx, "public", tbl, roleName, roleExists); err != nil {
				return nil, err
			}
			if roleExists {
				if _, err := tx.Exec(ctx, fmt.Sprintf(`REVOKE ALL ON TABLE public.%s FROM %s`, tblIdent, roleIdent)); err != nil {
					return nil, fmt.Errorf("overlay: revoke restored public.%s from %s: %w", tbl, roleName, err)
				}
				if err := revokeOwnedSequencesTx(ctx, tx, "public", tbl, roleIdent); err != nil {
					return nil, err
				}
			}
			tblReport.FinalLocation = "public"
			tblReport.Action = "rolled_back"
		}
		res.Tables = append(res.Tables, tblReport)
	}

	if err := restoreSoftenedFKsOnRollbackTx(ctx, tx, targetSchema, spec.PluginSlug); err != nil {
		return nil, err
	}

	for _, modSlug := range spec.ModuleSlugs {
		if err := storage.ClearModuleExternalOwnedTx(ctx, tx, modSlug); err != nil {
			return nil, fmt.Errorf("overlay: clear external_owned for module %s: %w", modSlug, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("overlay: commit rollback transaction for %s: %w", spec.PluginSlug, err)
	}

	res.Applied = true
	res.ExternalOwnedMarked = false
	return res, nil
}

func configureAdoptTxLock(ctx context.Context, tx pgx.Tx, pluginSlug string) error {
	if _, err := tx.Exec(ctx, fmt.Sprintf("SET LOCAL lock_timeout = '%s'; SET LOCAL statement_timeout = '%s';", adoptLockTimeout, adoptStmtTimeout)); err != nil {
		return fmt.Errorf("overlay: set adopt transaction timeouts: %w", err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, adoptLockKeyPrefix+pluginSlug); err != nil {
		return fmt.Errorf("overlay: acquire adopt advisory lock for %s: %w", pluginSlug, err)
	}
	return nil
}

func inspectAdoptExternalPlan(
	ctx context.Context,
	pool *pgxpool.Pool,
	spec ExternalPluginTableSpec,
	targetSchema, roleName string,
) (*AdoptExternalResult, error) {
	pluginTableSet := toStringSet(spec.Tables)
	res := &AdoptExternalResult{
		PluginSlug:     spec.PluginSlug,
		ModuleSlugs:    append([]string(nil), spec.ModuleSlugs...),
		TargetSchema:   targetSchema,
		RoleName:       roleName,
		Mode:           "adopt",
		DryRun:         true,
		Applied:        false,
		Tables:         make([]AdoptTableReport, 0, len(spec.Tables)),
		PlannedActions: make([]string, 0, len(spec.Tables)*2+3),
		ExecutedAt:     time.Now().UTC(),
	}

	res.PlannedActions = append(res.PlannedActions,
		fmt.Sprintf("ENSURE SCHEMA %s AND ISOLATED ROLE %s", targetSchema, roleName),
	)

	for _, tbl := range spec.Tables {
		inPublic, err := relationExistsInSchema(ctx, pool, "public", tbl)
		if err != nil {
			return nil, err
		}
		inTarget, err := relationExistsInSchema(ctx, pool, targetSchema, tbl)
		if err != nil {
			return nil, err
		}
		if inPublic && inTarget {
			return nil, fmt.Errorf("%w: table %q exists in both public and %s", ErrAdoptConflict, tbl, targetSchema)
		}

		tblReport := AdoptTableReport{TableName: tbl}
		switch {
		case !inPublic && !inTarget:
			tblReport.InitialLocation = "missing"
			tblReport.FinalLocation = "missing"
			tblReport.Action = "missing"
		case inTarget:
			tblReport.InitialLocation = "target"
			tblReport.FinalLocation = "target"
			tblReport.Action = "already_in_target"
			cnt, err := countTableRows(ctx, pool, targetSchema, tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt
			fks, indexes, err := inspectCrossSchemaFKs(ctx, pool, targetSchema, tbl, targetSchema, pluginTableSet)
			if err != nil {
				return nil, err
			}
			tblReport.CrossSchemaFKs = fks
			tblReport.PreservedIndexes = indexes
			appendPlannedFKActions(&res.PlannedActions, targetSchema, tbl, fks)
			slugActions, err := planSpaceSlugBackfillActions(ctx, pool, targetSchema, targetSchema, tbl)
			if err != nil {
				return nil, err
			}
			res.PlannedActions = append(res.PlannedActions, slugActions...)
			res.PlannedActions = append(res.PlannedActions, fmt.Sprintf("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s.%s TO %s", targetSchema, tbl, roleName))
		case inPublic:
			tblReport.InitialLocation = "public"
			tblReport.FinalLocation = "target"
			tblReport.Action = "would_adopt"
			cnt, err := countTableRows(ctx, pool, "public", tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt
			fks, indexes, err := inspectCrossSchemaFKs(ctx, pool, "public", tbl, targetSchema, pluginTableSet)
			if err != nil {
				return nil, err
			}
			tblReport.CrossSchemaFKs = fks
			tblReport.PreservedIndexes = indexes
			appendPlannedFKActions(&res.PlannedActions, "public", tbl, fks)
			res.PlannedActions = append(res.PlannedActions,
				fmt.Sprintf("ALTER TABLE public.%s SET SCHEMA %s", tbl, targetSchema),
			)
			slugActions, err := planSpaceSlugBackfillActions(ctx, pool, "public", targetSchema, tbl)
			if err != nil {
				return nil, err
			}
			res.PlannedActions = append(res.PlannedActions, slugActions...)
			res.PlannedActions = append(res.PlannedActions,
				fmt.Sprintf("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s.%s TO %s", targetSchema, tbl, roleName),
			)
		}
		res.Tables = append(res.Tables, tblReport)
	}

	for _, modSlug := range spec.ModuleSlugs {
		res.PlannedActions = append(res.PlannedActions, fmt.Sprintf("MARK module_schema_migrations[%s] ownership='external_owned' target_schema=%s", modSlug, targetSchema))
	}

	// Report current external_owned state read-only without mutating anything.
	allMarked := len(spec.ModuleSlugs) > 0
	for _, modSlug := range spec.ModuleSlugs {
		owned, _, err := storage.IsModuleExternalOwned(ctx, pool, modSlug)
		if err != nil || !owned {
			allMarked = false
			break
		}
	}
	res.ExternalOwnedMarked = allMarked
	return res, nil
}

func inspectRollbackExternalPlan(
	ctx context.Context,
	pool *pgxpool.Pool,
	spec ExternalPluginTableSpec,
	targetSchema, roleName string,
) (*AdoptExternalResult, error) {
	res := &AdoptExternalResult{
		PluginSlug:     spec.PluginSlug,
		ModuleSlugs:    append([]string(nil), spec.ModuleSlugs...),
		TargetSchema:   targetSchema,
		RoleName:       roleName,
		Mode:           "rollback",
		DryRun:         true,
		Applied:        false,
		Tables:         make([]AdoptTableReport, 0, len(spec.Tables)),
		PlannedActions: make([]string, 0, len(spec.Tables)*2+len(spec.ModuleSlugs)),
		ExecutedAt:     time.Now().UTC(),
	}

	for _, tbl := range spec.Tables {
		inPublic, err := relationExistsInSchema(ctx, pool, "public", tbl)
		if err != nil {
			return nil, err
		}
		inTarget, err := relationExistsInSchema(ctx, pool, targetSchema, tbl)
		if err != nil {
			return nil, err
		}
		if inPublic && inTarget {
			return nil, fmt.Errorf("%w: table %q exists in both public and %s", ErrAdoptConflict, tbl, targetSchema)
		}
		tblReport := AdoptTableReport{TableName: tbl}
		switch {
		case !inPublic && !inTarget:
			tblReport.InitialLocation = "missing"
			tblReport.FinalLocation = "missing"
			tblReport.Action = "missing"
		case inPublic:
			tblReport.InitialLocation = "public"
			tblReport.FinalLocation = "public"
			tblReport.Action = "already_in_public"
			cnt, err := countTableRows(ctx, pool, "public", tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt
		case inTarget:
			tblReport.InitialLocation = "target"
			tblReport.FinalLocation = "public"
			tblReport.Action = "would_rollback"
			cnt, err := countTableRows(ctx, pool, targetSchema, tbl)
			if err != nil {
				return nil, err
			}
			tblReport.RowCount = cnt
			res.PlannedActions = append(res.PlannedActions,
				fmt.Sprintf("ALTER TABLE %s.%s SET SCHEMA public", targetSchema, tbl),
				fmt.Sprintf("REVOKE ALL ON TABLE public.%s FROM %s", tbl, roleName),
			)
		}
		res.Tables = append(res.Tables, tblReport)
	}

	for _, modSlug := range spec.ModuleSlugs {
		res.PlannedActions = append(res.PlannedActions, fmt.Sprintf("CLEAR module_schema_migrations[%s] external_owned marker", modSlug))
	}

	allMarked := len(spec.ModuleSlugs) > 0
	for _, modSlug := range spec.ModuleSlugs {
		owned, _, err := storage.IsModuleExternalOwned(ctx, pool, modSlug)
		if err != nil || !owned {
			allMarked = false
			break
		}
	}
	res.ExternalOwnedMarked = allMarked
	return res, nil
}

type tableIndexInfo struct {
	Name    string
	Columns []string
}

type pgQueryer interface {
	pgExecQueryer
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func isIntraPluginTable(schemaName, tableName, targetSchema string, pluginTableSet map[string]struct{}) bool {
	if _, ok := pluginTableSet[strings.ToLower(tableName)]; !ok {
		return false
	}
	return schemaName == "public" || schemaName == targetSchema
}

func appendPlannedFKActions(actions *[]string, defaultSchema, defaultTable string, fks []CrossSchemaFKInfo) {
	for _, fk := range fks {
		ownerSchema := fk.SourceSchema
		ownerTable := fk.SourceTable
		if ownerSchema == "" {
			ownerSchema = defaultSchema
		}
		if ownerTable == "" {
			ownerTable = defaultTable
		}
		if !fk.HasIndex && len(fk.Columns) > 0 {
			idxName := buildSoftenedFKIndexName(ownerTable, fk.Columns)
			*actions = append(*actions, fmt.Sprintf("CREATE INDEX IF NOT EXISTS %s ON %s.%s (%s)", idxName, ownerSchema, ownerTable, strings.Join(fk.Columns, ", ")))
		}
		*actions = append(*actions, fmt.Sprintf("ALTER TABLE %s.%s DROP CONSTRAINT %s", ownerSchema, ownerTable, fk.ConstraintName))
	}
}

func requiresSpaceSlugBackfill(tableName string) bool {
	_, ok := spaceSlugBackfillTables[strings.ToLower(strings.TrimSpace(tableName))]
	return ok
}

func columnExistsInTable(ctx context.Context, exec pgExecQueryer, schemaName, tableName, columnName string) (bool, error) {
	var exists bool
	err := exec.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM pg_attribute a
			JOIN pg_class c ON c.oid = a.attrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1
			  AND c.relname = $2
			  AND a.attname = $3
			  AND a.attnum > 0
			  AND NOT a.attisdropped
		)
	`, schemaName, tableName, columnName).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("overlay: check column %s.%s.%s: %w", schemaName, tableName, columnName, err)
	}
	return exists, nil
}

func planSpaceSlugBackfillActions(ctx context.Context, exec pgExecQueryer, currentSchema, targetSchema, tableName string) ([]string, error) {
	if !requiresSpaceSlugBackfill(tableName) {
		return nil, nil
	}
	hasSpaceSlug, err := columnExistsInTable(ctx, exec, currentSchema, tableName, "space_slug")
	if err != nil {
		return nil, err
	}
	var actions []string
	if !hasSpaceSlug {
		actions = append(actions,
			fmt.Sprintf("ALTER TABLE %s.%s ADD COLUMN IF NOT EXISTS space_slug TEXT NOT NULL DEFAULT ''", targetSchema, tableName),
			fmt.Sprintf("UPDATE %s.%s SET space_slug = public.spaces.slug FROM public.spaces WHERE space_id = public.spaces.id AND space_slug = ''", targetSchema, tableName),
		)
		return actions, nil
	}
	hasSpaceID, err := columnExistsInTable(ctx, exec, currentSchema, tableName, "space_id")
	if err != nil || !hasSpaceID {
		return nil, err
	}
	hasSpaces, err := relationExistsInSchema(ctx, exec, "public", "spaces")
	if err != nil || !hasSpaces {
		return nil, err
	}
	var pending int64
	countSQL := fmt.Sprintf(`
		SELECT COUNT(*)
		FROM %s.%s AS t
		JOIN public.spaces AS s ON t.space_id = s.id
		WHERE (t.space_slug IS NULL OR t.space_slug = '')
		  AND COALESCE(s.slug, '') <> ''
	`, pgx.Identifier{currentSchema}.Sanitize(), pgx.Identifier{tableName}.Sanitize())
	if err := exec.QueryRow(ctx, countSQL).Scan(&pending); err != nil {
		return nil, fmt.Errorf("overlay: count pending space_slug backfill in %s.%s: %w", currentSchema, tableName, err)
	}
	if pending > 0 {
		actions = append(actions,
			fmt.Sprintf("UPDATE %s.%s SET space_slug = public.spaces.slug FROM public.spaces WHERE space_id = public.spaces.id AND space_slug = ''", targetSchema, tableName),
		)
	}
	return actions, nil
}

// ensureSpaceSlugColumnAndBackfillTx idempotently adds `space_slug TEXT NOT NULL DEFAULT ”`
// (metadata-only DDL on PG11+, safe on rollback because legacy built-in queries omit it and
// inherit DEFAULT ”) and backfills empty rows from `public.spaces.slug`.
func ensureSpaceSlugColumnAndBackfillTx(ctx context.Context, tx pgx.Tx, schemaName, tableName string) (bool, int64, error) {
	if !requiresSpaceSlugBackfill(tableName) {
		return false, 0, nil
	}
	hadCol, err := columnExistsInTable(ctx, tx, schemaName, tableName, "space_slug")
	if err != nil {
		return false, 0, err
	}
	schemaIdent := pgx.Identifier{schemaName}.Sanitize()
	tblIdent := pgx.Identifier{tableName}.Sanitize()
	if !hadCol {
		addColSQL := fmt.Sprintf(`ALTER TABLE %s.%s ADD COLUMN IF NOT EXISTS space_slug TEXT NOT NULL DEFAULT ''`, schemaIdent, tblIdent)
		if _, err := tx.Exec(ctx, addColSQL); err != nil {
			return false, 0, fmt.Errorf("overlay: add space_slug column to %s.%s: %w", schemaName, tableName, err)
		}
	}

	hasSpaceID, err := columnExistsInTable(ctx, tx, schemaName, tableName, "space_id")
	if err != nil {
		return !hadCol, 0, err
	}
	if !hasSpaceID {
		return !hadCol, 0, nil
	}
	hasSpaces, err := relationExistsInSchema(ctx, tx, "public", "spaces")
	if err != nil {
		return !hadCol, 0, err
	}
	if !hasSpaces {
		return !hadCol, 0, nil
	}

	backfillSQL := fmt.Sprintf(`
		UPDATE %s.%s AS t
		SET space_slug = COALESCE(s.slug, '')
		FROM public.spaces AS s
		WHERE t.space_id = s.id
		  AND (t.space_slug IS NULL OR t.space_slug = '')
		  AND COALESCE(s.slug, '') <> ''
	`, schemaIdent, tblIdent)
	tag, err := tx.Exec(ctx, backfillSQL)
	if err != nil {
		return !hadCol, 0, fmt.Errorf("overlay: backfill space_slug on %s.%s: %w", schemaName, tableName, err)
	}
	return !hadCol, tag.RowsAffected(), nil
}

func inspectCrossSchemaFKs(
	ctx context.Context,
	q pgQueryer,
	schemaName, tableName, targetSchema string,
	pluginTableSet map[string]struct{},
) ([]CrossSchemaFKInfo, []string, error) {
	indexes, err := listTableIndexes(ctx, q, schemaName, tableName)
	if err != nil {
		return nil, nil, err
	}
	indexNames := make([]string, 0, len(indexes))
	for _, idx := range indexes {
		indexNames = append(indexNames, idx.Name)
	}

	rows, err := q.Query(ctx, `
		SELECT
			c.conname,
			CASE
				WHEN sn.nspname = $1 AND cl.relname = $2 THEN 'outgoing'
				ELSE 'incoming'
			END AS direction,
			sn.nspname AS src_schema,
			cl.relname AS src_table,
			rn.nspname AS ref_schema,
			rc.relname AS ref_table,
			ARRAY(
				SELECT a.attname
				FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
				JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
				ORDER BY k.ord
			) AS cols,
			ARRAY(
				SELECT a.attname
				FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
				JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
				ORDER BY k.ord
			) AS ref_cols,
			c.confupdtype::text AS upd_action,
			c.confdeltype::text AS del_action
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = cl.relnamespace
		JOIN pg_class rc ON rc.oid = c.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE c.contype = 'f'
		  AND (
			(sn.nspname = $1 AND cl.relname = $2)
			OR
			(rn.nspname = $1 AND rc.relname = $2)
		  )
		ORDER BY direction DESC, sn.nspname ASC, cl.relname ASC, c.conname ASC
	`, schemaName, tableName)
	if err != nil {
		return nil, nil, fmt.Errorf("overlay: inspect foreign keys on %s.%s: %w", schemaName, tableName, err)
	}

	var crossFKs []CrossSchemaFKInfo
	for rows.Next() {
		var fk CrossSchemaFKInfo
		if err := rows.Scan(
			&fk.ConstraintName,
			&fk.Direction,
			&fk.SourceSchema,
			&fk.SourceTable,
			&fk.RefSchema,
			&fk.RefTable,
			&fk.Columns,
			&fk.RefColumns,
			&fk.UpdateAction,
			&fk.DeleteAction,
		); err != nil {
			rows.Close()
			return nil, nil, fmt.Errorf("overlay: scan foreign key on %s.%s: %w", schemaName, tableName, err)
		}
		// Keep intra-plugin FKs intact (they move together into app_<slug>).
		// Soften both outgoing FKs targeting non-plugin tables (e.g. public.{organizations,spaces,users,agent_runs})
		// and incoming FKs from non-plugin tables (e.g. public.agent_runs -> conversations/conversation_participants).
		if fk.Direction == "outgoing" {
			if !isIntraPluginTable(fk.RefSchema, fk.RefTable, targetSchema, pluginTableSet) {
				fk.HasIndex = hasCoveringPrefixIndex(indexes, fk.Columns)
				crossFKs = append(crossFKs, fk)
			}
		} else {
			if !isIntraPluginTable(fk.SourceSchema, fk.SourceTable, targetSchema, pluginTableSet) {
				crossFKs = append(crossFKs, fk)
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("overlay: iterate foreign keys on %s.%s: %w", schemaName, tableName, err)
	}

	// Evaluate covering index existence on each incoming FK's owning table (after closing rows).
	incomingIndexCache := make(map[string][]tableIndexInfo)
	for i := range crossFKs {
		if crossFKs[i].Direction != "incoming" {
			continue
		}
		cacheKey := crossFKs[i].SourceSchema + "." + crossFKs[i].SourceTable
		srcIndexes, ok := incomingIndexCache[cacheKey]
		if !ok {
			srcIndexes, err = listTableIndexes(ctx, q, crossFKs[i].SourceSchema, crossFKs[i].SourceTable)
			if err != nil {
				return nil, nil, err
			}
			incomingIndexCache[cacheKey] = srcIndexes
		}
		crossFKs[i].HasIndex = hasCoveringPrefixIndex(srcIndexes, crossFKs[i].Columns)
	}

	return crossFKs, indexNames, nil
}

func softenCrossSchemaFKsTx(
	ctx context.Context,
	tx pgx.Tx,
	schemaName, tableName, targetSchema, pluginSlug string,
	pluginTableSet map[string]struct{},
) ([]CrossSchemaFKInfo, []string, error) {
	fks, indexNames, err := inspectCrossSchemaFKs(ctx, tx, schemaName, tableName, targetSchema, pluginTableSet)
	if err != nil {
		return nil, nil, err
	}
	if len(fks) == 0 {
		return nil, indexNames, nil
	}
	if err := persistSoftenedFKMetadataTx(ctx, tx, targetSchema, pluginSlug, fks); err != nil {
		return nil, nil, err
	}

	indexSeen := toStringSet(indexNames)

	for i := range fks {
		fk := &fks[i]
		ownerSchema := fk.SourceSchema
		ownerTable := fk.SourceTable
		if ownerSchema == "" {
			ownerSchema = schemaName
		}
		if ownerTable == "" {
			ownerTable = tableName
		}
		ownerSchemaIdent := pgx.Identifier{ownerSchema}.Sanitize()
		ownerTblIdent := pgx.Identifier{ownerTable}.Sanitize()

		// Ensure a covering B-Tree index exists on the FK-owning table before dropping the physical cross-schema FK.
		if !fk.HasIndex && len(fk.Columns) > 0 {
			idxName := buildSoftenedFKIndexName(ownerTable, fk.Columns)
			colIdents := make([]string, len(fk.Columns))
			for j, col := range fk.Columns {
				colIdents[j] = pgx.Identifier{col}.Sanitize()
			}
			createIdxSQL := fmt.Sprintf(
				`CREATE INDEX IF NOT EXISTS %s ON %s.%s (%s)`,
				pgx.Identifier{idxName}.Sanitize(),
				ownerSchemaIdent,
				ownerTblIdent,
				strings.Join(colIdents, ", "),
			)
			if _, err := tx.Exec(ctx, createIdxSQL); err != nil {
				return nil, nil, fmt.Errorf("overlay: create covering index %s on %s.%s: %w", idxName, ownerSchema, ownerTable, err)
			}
			fk.HasIndex = true
			fk.CreatedIndex = idxName
			if ownerSchema == schemaName && ownerTable == tableName {
				if _, exists := indexSeen[idxName]; !exists {
					indexSeen[idxName] = struct{}{}
					indexNames = append(indexNames, idxName)
				}
			}
		}

		dropFKSQL := fmt.Sprintf(
			`ALTER TABLE %s.%s DROP CONSTRAINT IF EXISTS %s`,
			ownerSchemaIdent,
			ownerTblIdent,
			pgx.Identifier{fk.ConstraintName}.Sanitize(),
		)
		if _, err := tx.Exec(ctx, dropFKSQL); err != nil {
			return nil, nil, fmt.Errorf("overlay: drop cross-schema FK %s on %s.%s: %w", fk.ConstraintName, ownerSchema, ownerTable, err)
		}
		fk.Dropped = true
	}

	sort.Strings(indexNames)
	return fks, indexNames, nil
}

func listTableIndexes(ctx context.Context, q pgQueryer, schemaName, tableName string) ([]tableIndexInfo, error) {
	rows, err := q.Query(ctx, `
		SELECT
			ic.relname AS index_name,
			ARRAY(
				SELECT COALESCE(a.attname, '')
				FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
				LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
				ORDER BY k.ord
			) AS index_cols
		FROM pg_index i
		JOIN pg_class cl ON cl.oid = i.indrelid
		JOIN pg_namespace n ON n.oid = cl.relnamespace
		JOIN pg_class ic ON ic.oid = i.indexrelid
		WHERE n.nspname = $1
		  AND cl.relname = $2
		  AND i.indisvalid
		  AND i.indpred IS NULL
		ORDER BY ic.relname ASC
	`, schemaName, tableName)
	if err != nil {
		return nil, fmt.Errorf("overlay: list indexes on %s.%s: %w", schemaName, tableName, err)
	}
	defer rows.Close()

	var out []tableIndexInfo
	for rows.Next() {
		var info tableIndexInfo
		if err := rows.Scan(&info.Name, &info.Columns); err != nil {
			return nil, fmt.Errorf("overlay: scan index on %s.%s: %w", schemaName, tableName, err)
		}
		out = append(out, info)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("overlay: iterate indexes on %s.%s: %w", schemaName, tableName, err)
	}
	return out, nil
}

func hasCoveringPrefixIndex(indexes []tableIndexInfo, fkCols []string) bool {
	if len(fkCols) == 0 {
		return true
	}
	for _, idx := range indexes {
		if len(idx.Columns) < len(fkCols) {
			continue
		}
		matched := true
		for i, col := range fkCols {
			if idx.Columns[i] != col {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func buildSoftenedFKIndexName(tableName string, cols []string) string {
	raw := "idx_adopt_" + tableName + "_" + strings.Join(cols, "_")
	if len(raw) <= 63 {
		return raw
	}
	sum := sha256.Sum256([]byte(raw))
	suffix := "_" + hex.EncodeToString(sum[:4])
	return raw[:63-len(suffix)] + suffix
}

func grantAdoptedTableLeastPrivilegeTx(ctx context.Context, tx pgx.Tx, schemaName, tableName, roleIdent string) error {
	schemaIdent := pgx.Identifier{schemaName}.Sanitize()
	tblIdent := pgx.Identifier{tableName}.Sanitize()
	if _, err := tx.Exec(ctx, fmt.Sprintf(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s.%s TO %s`, schemaIdent, tblIdent, roleIdent)); err != nil {
		return fmt.Errorf("overlay: grant table privileges on %s.%s: %w", schemaName, tableName, err)
	}
	return nil
}

func revokeOwnedSequencesTx(ctx context.Context, tx pgx.Tx, schemaName, tableName, roleIdent string) error {
	rows, err := tx.Query(ctx, `
		SELECT sn.nspname, sc.relname
		FROM pg_class sc
		JOIN pg_namespace sn ON sn.oid = sc.relnamespace
		JOIN pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a', 'i')
		JOIN pg_class tc ON tc.oid = d.refobjid
		JOIN pg_namespace tn ON tn.oid = tc.relnamespace
		WHERE sc.relkind = 'S'
		  AND tn.nspname = $1
		  AND tc.relname = $2
	`, schemaName, tableName)
	if err != nil {
		return fmt.Errorf("overlay: list owned sequences for %s.%s: %w", schemaName, tableName, err)
	}
	type seqRef struct {
		schema string
		name   string
	}
	var seqs []seqRef
	for rows.Next() {
		var s seqRef
		if err := rows.Scan(&s.schema, &s.name); err != nil {
			rows.Close()
			return err
		}
		seqs = append(seqs, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, s := range seqs {
		stmt := fmt.Sprintf(
			`REVOKE ALL ON SEQUENCE %s.%s FROM %s`,
			pgx.Identifier{s.schema}.Sanitize(),
			pgx.Identifier{s.name}.Sanitize(),
			roleIdent,
		)
		if _, err := tx.Exec(ctx, stmt); err != nil {
			return fmt.Errorf("overlay: revoke sequence %s.%s: %w", s.schema, s.name, err)
		}
	}
	return nil
}

func relationExistsInSchema(ctx context.Context, exec pgExecQueryer, schemaName, tableName string) (bool, error) {
	var exists bool
	err := exec.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1
			  AND c.relname = $2
			  AND c.relkind IN ('r', 'p')
		)
	`, schemaName, tableName).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("overlay: check relation %s.%s: %w", schemaName, tableName, err)
	}
	return exists, nil
}

func countTableRows(ctx context.Context, exec pgExecQueryer, schemaName, tableName string) (int64, error) {
	var count int64
	sql := fmt.Sprintf(`SELECT COUNT(*) FROM %s.%s`, pgx.Identifier{schemaName}.Sanitize(), pgx.Identifier{tableName}.Sanitize())
	if err := exec.QueryRow(ctx, sql).Scan(&count); err != nil {
		return 0, fmt.Errorf("overlay: count rows in %s.%s: %w", schemaName, tableName, err)
	}
	return count, nil
}

func toStringSet(items []string) map[string]struct{} {
	set := make(map[string]struct{}, len(items))
	for _, s := range items {
		set[strings.ToLower(strings.TrimSpace(s))] = struct{}{}
	}
	return set
}
