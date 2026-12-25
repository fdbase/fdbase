package contracts

import (
	"context"
	"time"
)

// PushdownAggregateSpec defines one SQL-pushable metric aggregation (COUNT/SUM/AVG/MIN/MAX).
type PushdownAggregateSpec struct {
	Alias    string `json:"alias"`
	Op       string `json:"op"` // count, sum, avg, min, max
	Property string `json:"property,omitempty"`
}

// PushdownAggregateRequest carries parameterized OSP/Filter WHERE predicates and aggregate
// specifications for single-RTT SQL aggregation inside an owning storage module.
type PushdownAggregateRequest struct {
	SpaceSlug       string
	OSPWhereSQL     string
	OSPWhereArgs    []any
	FilterWhereSQL  string
	FilterWhereArgs []any
	Aggregates      []PushdownAggregateSpec
}

// PushdownAggregateResult carries exact SQL-computed metric aggregations and total matching row count.
type PushdownAggregateResult struct {
	Aggregations map[string]any
	Total        int
	Pushed       bool
}

// PushdownKeysRequest configures a set-based semi-join lookup (`WHERE id = ANY($1)` or
// `WHERE fdbase_jsonb_text(col -> key) = ANY($1)`) with parameterized OSP/Filter predicates.
type PushdownKeysRequest struct {
	SpaceSlug       string
	KeyProperty     string   // Empty => match primary record ID (plus optional PrimaryKeyProp fallback)
	PrimaryKeyProp  string   // Semantic primary key property when KeyProperty is empty or equals PrimaryKeyProp
	Keys            []string // Lookup key values
	OSPWhereSQL     string
	OSPWhereArgs    []any
	FilterWhereSQL  string
	FilterWhereArgs []any
	Limit           int
}

// BackingRow is the L2 transport representation of a backing record returned by key-lookup pushdown.
type BackingRow struct {
	ID         string
	BackingURI string
	Properties map[string]any
	UpdatedAt  *time.Time
}

// RowAggregator is an optional L2 pushdown SPI implemented by backing stores supporting
// single-RTT SQL aggregations (eliminating multi-RTT OFFSET scans and 50k caps).
type RowAggregator interface {
	AggregateRows(ctx context.Context, spaceID, targetSlug string, req PushdownAggregateRequest) (*PushdownAggregateResult, error)
}

// KeyLookupBackend is an optional L2 pushdown SPI implemented by backing stores supporting
// indexed `WHERE key = ANY($1)` semi-join lookups for multi-hop graph traversal.
type KeyLookupBackend interface {
	QueryByKeys(ctx context.Context, spaceID, targetSlug string, req PushdownKeysRequest) ([]BackingRow, error)
}

// IndexEnsurer is an optional L2 SPI allowing ontology schema deployments to best-effort
// provision partial expression B-Tree indexes on hot OSP/Join/PK properties in owning bricks.
type IndexEnsurer interface {
	EnsurePropertyIndexes(ctx context.Context, spaceID, targetSlug string, propertyKeys []string) error
}
