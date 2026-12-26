package kbconnectors

import (
	"context"
	"fmt"
	"strings"
)

// FilterReferencedBlobKeys returns the subset of keys actively referenced by kb_connector_documents.blob_key,
// keeping SQL table ownership strictly inside internal/modules/kbconnectors.
func (s *Service) FilterReferencedBlobKeys(ctx context.Context, keys []string) (map[string]struct{}, error) {
	out := make(map[string]struct{})
	if s == nil || s.pool == nil || len(keys) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT blob_key
		FROM kb_connector_documents
		WHERE blob_key = ANY($1::text[])
	`, keys)
	if err != nil {
		return nil, fmt.Errorf("kbconnectors: filter referenced blob_keys: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var k string
		if scanErr := rows.Scan(&k); scanErr != nil {
			return nil, scanErr
		}
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			out[trimmed] = struct{}{}
		}
	}
	return out, rows.Err()
}
