// Package appkit provides pure Apache-2.0, zero-pgx primitives for FDBase L2 Business App plugins:
//   - Typed `host.db.{query,exec,tx_batch}` client routing through the host AppPlanePool
//   - Declarative `ontology.yaml` loader and Wire v2 provider adapter
//   - SQL migration static linter enforcing org_id/space_id, ENABLE+FORCE RLS, and schema hygiene
package appkit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// DBClient executes tenant-scoped SQL against the host's managed AppPlanePool over Wire v2
// (`host.db.query`, `host.db.exec`, `host.db.tx_batch`). Plugins using DBClient carry zero pgx
// dependencies and never receive raw DATABASE_URL credentials.
type DBClient struct {
	wire     *wireclient.Client
	runToken string
}

// TenantScope identifies the mandatory tenant & space context bound into PG session settings
// (`fdbase.org_id`, `fdbase.space_id`) by the host microkernel.
type TenantScope struct {
	OrgID   string
	SpaceID string
}

// ScopeFromPrincipal extracts a TenantScope from an authenticated extsdk.Principal.
func ScopeFromPrincipal(p extsdk.Principal, spaceID string) TenantScope {
	return TenantScope{
		OrgID:   strings.TrimSpace(p.OrgID),
		SpaceID: strings.TrimSpace(spaceID),
	}
}

// Validate ensures OrgID is always non-empty (fail-closed multi-tenant guard).
func (s TenantScope) Validate() error {
	if strings.TrimSpace(s.OrgID) == "" {
		return errors.New("appkit: tenant scope requires non-empty org_id")
	}
	return nil
}

// NewDBClient wraps a wireclient.Client for host.db.* data-plane RPCs.
func NewDBClient(wire *wireclient.Client, runToken string) *DBClient {
	return &DBClient{
		wire:     wire,
		runToken: strings.TrimSpace(runToken),
	}
}

// Query executes a read query via `host.db.query` under the kernel-enforced role_app_<slug> & FORCE RLS.
func (c *DBClient) Query(ctx context.Context, scope TenantScope, sqlText string, args ...any) (*extsdk.WireHostDBQueryResult, error) {
	if c == nil || c.wire == nil {
		return nil, errors.New("appkit: wireclient is nil")
	}
	if err := scope.Validate(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(sqlText) == "" {
		return nil, errors.New("appkit: sql statement is empty")
	}
	return c.wire.HostDBQuery(ctx, extsdk.WireHostDBQueryParams{
		RunToken: c.runToken,
		OrgID:    scope.OrgID,
		SpaceID:  scope.SpaceID,
		SQL:      sqlText,
		Args:     args,
	})
}

// QueryInto executes Query and decodes each returned row map into a slice of typed structs T.
func QueryInto[T any](ctx context.Context, c *DBClient, scope TenantScope, sqlText string, args ...any) ([]T, error) {
	res, err := c.Query(ctx, scope, sqlText, args...)
	if err != nil {
		return nil, err
	}
	if res == nil || len(res.Rows) == 0 {
		return nil, nil
	}
	raw, err := json.Marshal(res.Rows)
	if err != nil {
		return nil, fmt.Errorf("appkit: encode rows: %w", err)
	}
	var out []T
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("appkit: decode rows into %T: %w", out, err)
	}
	return out, nil
}

// Exec executes a parameterized DML statement via `host.db.exec`.
func (c *DBClient) Exec(ctx context.Context, scope TenantScope, sqlText string, args ...any) (int64, error) {
	if c == nil || c.wire == nil {
		return 0, errors.New("appkit: wireclient is nil")
	}
	if err := scope.Validate(); err != nil {
		return 0, err
	}
	if strings.TrimSpace(sqlText) == "" {
		return 0, errors.New("appkit: sql statement is empty")
	}
	res, err := c.wire.HostDBExec(ctx, extsdk.WireHostDBExecParams{
		RunToken: c.runToken,
		OrgID:    scope.OrgID,
		SpaceID:  scope.SpaceID,
		SQL:      sqlText,
		Args:     args,
	})
	if err != nil {
		return 0, err
	}
	if res == nil {
		return 0, nil
	}
	return res.RowsAffected, nil
}

// TxBatch executes multiple statements atomically in a single kernel-isolated PG transaction.
func (c *DBClient) TxBatch(ctx context.Context, scope TenantScope, stmts []extsdk.WireHostDBTxStatement) (*extsdk.WireHostDBTxBatchResult, error) {
	if c == nil || c.wire == nil {
		return nil, errors.New("appkit: wireclient is nil")
	}
	if err := scope.Validate(); err != nil {
		return nil, err
	}
	if len(stmts) == 0 {
		return nil, errors.New("appkit: tx_batch requires at least one statement")
	}
	return c.wire.HostDBTxBatch(ctx, extsdk.WireHostDBTxBatchParams{
		RunToken:   c.runToken,
		OrgID:      scope.OrgID,
		SpaceID:    scope.SpaceID,
		Statements: stmts,
	})
}
