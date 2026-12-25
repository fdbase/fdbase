package ontology

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// MaxBatchQueryItems bounds a single POST /api/v1/ontology/batch-query call to protect 512MB RAM.
	MaxBatchQueryItems      = 32
	defaultBatchConcurrency = 8
)

// ResolvedBatchQuery pairs one authorized space scope with a QueryObjectsInput inside a batch.
type ResolvedBatchQuery struct {
	Key       string
	SpaceID   string
	SpaceSlug string
	Input     QueryObjectsInput
	PreError  error // Non-nil when space resolution/ACL failed closed before execution
}

// BatchQueryItemResult returns either the OSP/PSP-enforced query result or a structured per-item error.
type BatchQueryItemResult struct {
	Key    string              `json:"key,omitempty"`
	Index  int                 `json:"index"`
	Result *QueryObjectsResult `json:"result,omitempty"`
	Error  string              `json:"error,omitempty"`
	Code   string              `json:"code,omitempty"`
}

// BatchQueryResult aggregates all ordered results for a single batch-query HTTP RTT.
type BatchQueryResult struct {
	Results []BatchQueryItemResult `json:"results"`
}

// BatchQueryObjects executes multiple QueryObjectsInput queries concurrently with bounded
// concurrency, strict per-query fail-closed OSP/PSP enforcement, and deterministic result ordering.
func (s *Service) BatchQueryObjects(
	ctx context.Context,
	principal extsdk.Principal,
	items []ResolvedBatchQuery,
) (*BatchQueryResult, error) {
	if len(items) == 0 {
		return nil, fmt.Errorf("%w: batch query requires at least one item", ErrInvalidInput)
	}
	if len(items) > MaxBatchQueryItems {
		return nil, fmt.Errorf("%w: batch query count %d exceeds max %d", ErrInvalidInput, len(items), MaxBatchQueryItems)
	}

	results := make([]BatchQueryItemResult, len(items))
	workers := defaultBatchConcurrency
	if len(items) < workers {
		workers = len(items)
	}
	sem := make(chan struct{}, workers)

	var wg sync.WaitGroup
	for i, item := range items {
		idx := i
		q := item
		if q.PreError != nil {
			results[idx] = BatchQueryItemResult{
				Key:   q.Key,
				Index: idx,
				Error: q.PreError.Error(),
				Code:  classifyBatchErrorCode(q.PreError),
			}
			continue
		}

		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()

			res, err := s.QueryObjects(ctx, q.SpaceID, q.SpaceSlug, principal, q.Input)
			if err != nil {
				results[idx] = BatchQueryItemResult{
					Key:   q.Key,
					Index: idx,
					Error: err.Error(),
					Code:  classifyBatchErrorCode(err),
				}
				return
			}
			results[idx] = BatchQueryItemResult{
				Key:    q.Key,
				Index:  idx,
				Result: res,
			}
		}()
	}
	wg.Wait()

	return &BatchQueryResult{Results: results}, nil
}

func classifyBatchErrorCode(err error) string {
	switch {
	case errors.Is(err, ErrForbidden):
		return "FORBIDDEN"
	case errors.Is(err, ErrNotFound):
		return "NOT_FOUND"
	case errors.Is(err, ErrPolicyViolation):
		return "ONTOLOGY_POLICY_VIOLATION"
	case errors.Is(err, ErrInvalidInput):
		return "INVALID_INPUT"
	case errors.Is(err, ErrBackingUnavailable), errors.Is(err, ErrDatabaseRequired):
		return "SERVICE_UNAVAILABLE"
	default:
		return "INTERNAL_ERROR"
	}
}
