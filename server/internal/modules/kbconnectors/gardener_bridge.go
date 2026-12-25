package kbconnectors

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var _ contracts.ConnectorDocReader = (*Service)(nil)

// ListConnectorDocsForGardener lists active mirrored connector documents in spaceID matching
// either explicit relPathsOrURIs (relative paths or fdb://<space>/ext:<slug>/doc/<id> URIs)
// or folderPath (with optional dirtySince window). Strictly tenant/space scoped.
func (s *Service) ListConnectorDocsForGardener(
	ctx context.Context,
	spaceID, folderPath string,
	relPathsOrURIs []string,
	dirtySince *time.Time,
	limit int,
) ([]contracts.ConnectorDocRecord, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	if limit <= 0 || limit > 64 {
		limit = 16
	}

	var (
		rows pgx.Rows
		err  error
	)

	if len(relPathsOrURIs) > 0 {
		relPaths := make([]string, 0, len(relPathsOrURIs))
		extIDs := make([]string, 0, len(relPathsOrURIs))
		for _, raw := range relPathsOrURIs {
			trimmed := strings.TrimSpace(raw)
			if trimmed == "" {
				continue
			}
			if parsed, pErr := extsdk.ParseURI(trimmed); pErr == nil && strings.HasPrefix(strings.ToLower(parsed.Provider), "ext:") && parsed.Kind == "doc" {
				if id := strings.TrimSpace(parsed.ResourceID); id != "" {
					extIDs = append(extIDs, id)
				}
				continue
			}
			relPaths = append(relPaths, strings.TrimPrefix(trimmed, "/"))
		}
		if len(relPaths) == 0 && len(extIDs) == 0 {
			return nil, nil
		}
		rows, err = s.pool.Query(ctx, `
			SELECT d.id::text, d.org_id::text, d.space_id::text, sp.slug, b.plugin_slug,
			       d.external_id, d.external_rev, d.title, d.rel_path, d.external_url,
			       d.blob_key, d.mime_type, d.allowed_principals, d.synced_at
			FROM kb_connector_documents d
			JOIN kb_connector_bindings b ON b.id = d.binding_id
			JOIN spaces sp ON sp.id = d.space_id
			WHERE d.deleted_at IS NULL
			  AND d.space_id = $1::uuid
			  AND (
			      (cardinality($2::text[]) > 0 AND d.rel_path = ANY($2::text[]))
			      OR (cardinality($3::text[]) > 0 AND d.external_id = ANY($3::text[]))
			  )
			ORDER BY d.synced_at DESC
			LIMIT $4
		`, spaceID, relPaths, extIDs, limit)
	} else {
		normFolder := strings.Trim(strings.TrimSpace(folderPath), "/")
		var prefixLike string
		if normFolder != "" {
			esc := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(normFolder)
			prefixLike = esc + "/%"
		}
		var cutoff *time.Time
		if dirtySince != nil && !dirtySince.IsZero() {
			t := dirtySince.Add(-5 * time.Second).UTC()
			cutoff = &t
		}
		rows, err = s.pool.Query(ctx, `
			SELECT d.id::text, d.org_id::text, d.space_id::text, sp.slug, b.plugin_slug,
			       d.external_id, d.external_rev, d.title, d.rel_path, d.external_url,
			       d.blob_key, d.mime_type, d.allowed_principals, d.synced_at
			FROM kb_connector_documents d
			JOIN kb_connector_bindings b ON b.id = d.binding_id
			JOIN spaces sp ON sp.id = d.space_id
			WHERE d.deleted_at IS NULL
			  AND d.space_id = $1::uuid
			  AND ($2 = '' OR d.rel_path = $2 OR d.rel_path LIKE $3 ESCAPE '\')
			  AND ($4::timestamptz IS NULL OR d.synced_at >= $4::timestamptz)
			ORDER BY d.synced_at DESC
			LIMIT $5
		`, spaceID, normFolder, prefixLike, cutoff, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]contracts.ConnectorDocRecord, 0)
	for rows.Next() {
		var rec contracts.ConnectorDocRecord
		if scanErr := rows.Scan(
			&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.SpaceSlug, &rec.PluginSlug,
			&rec.ExternalID, &rec.ExternalRev, &rec.Title, &rec.RelPath, &rec.ExternalURL,
			&rec.BlobKey, &rec.MimeType, &rec.AllowedPrincipals, &rec.UpdatedAt,
		); scanErr != nil {
			return nil, scanErr
		}
		if uri, uErr := extsdk.FormatConnectorDocURI(rec.SpaceSlug, rec.PluginSlug, rec.ExternalID); uErr == nil {
			rec.URI = uri
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// LookupConnectorDocByURI resolves one active mirrored document in spaceID by pluginSlug + externalID.
func (s *Service) LookupConnectorDocByURI(ctx context.Context, spaceID, pluginSlug, externalID string) (*contracts.ConnectorDocRecord, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	spaceID = strings.TrimSpace(spaceID)
	pluginSlug = strings.TrimPrefix(strings.TrimSpace(pluginSlug), "ext:")
	externalID = strings.TrimSpace(externalID)
	if _, err := uuid.Parse(spaceID); err != nil || pluginSlug == "" || externalID == "" {
		return nil, nil
	}
	var rec contracts.ConnectorDocRecord
	err := s.pool.QueryRow(ctx, `
		SELECT d.id::text, d.org_id::text, d.space_id::text, sp.slug, b.plugin_slug,
		       d.external_id, d.external_rev, d.title, d.rel_path, d.external_url,
		       d.blob_key, d.mime_type, d.allowed_principals, d.synced_at
		FROM kb_connector_documents d
		JOIN kb_connector_bindings b ON b.id = d.binding_id
		JOIN spaces sp ON sp.id = d.space_id
		WHERE d.deleted_at IS NULL
		  AND d.space_id = $1::uuid
		  AND b.plugin_slug = $2
		  AND d.external_id = $3
		LIMIT 1
	`, spaceID, pluginSlug, externalID).Scan(
		&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.SpaceSlug, &rec.PluginSlug,
		&rec.ExternalID, &rec.ExternalRev, &rec.Title, &rec.RelPath, &rec.ExternalURL,
		&rec.BlobKey, &rec.MimeType, &rec.AllowedPrincipals, &rec.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if uri, uErr := extsdk.FormatConnectorDocURI(rec.SpaceSlug, rec.PluginSlug, rec.ExternalID); uErr == nil {
		rec.URI = uri
	}
	return &rec, nil
}

// ReadConnectorDocContent validates tenant/space ownership of blobKey in kb_connector_documents
// before reading bounded normalized content bytes from BlobStore.
func (s *Service) ReadConnectorDocContent(ctx context.Context, orgID, spaceID, blobKey string, maxBytes int64) ([]byte, error) {
	if s == nil || s.pool == nil || s.blobStore == nil {
		return nil, ErrNotFound
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	blobKey = strings.TrimSpace(blobKey)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	if blobKey == "" {
		return nil, ErrNotFound
	}
	var owned bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM kb_connector_documents
			WHERE org_id = $1::uuid
			  AND space_id = $2::uuid
			  AND blob_key = $3
			  AND deleted_at IS NULL
		)
	`, orgID, spaceID, blobKey).Scan(&owned); err != nil {
		return nil, err
	}
	if !owned {
		return nil, ErrAccessDenied
	}

	rc, _, err := s.blobStore.Get(ctx, blobKey)
	if err != nil {
		return nil, err
	}
	defer rc.Close()

	if maxBytes <= 0 {
		maxBytes = 2 << 20 // 2 MiB default ceiling
	}
	data, err := io.ReadAll(io.LimitReader(rc, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: connector document exceeds %d byte limit", ErrInvalidInput, maxBytes)
	}
	return data, nil
}
