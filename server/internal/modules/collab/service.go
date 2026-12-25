package collab

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Service implements mod-collab's fdb:// bidirectional backlinks, anchored @mention comments,
// and user-customizable home dashboard widgets.
type Service struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus
}

// NewService creates a mod-collab Service backed by PG17 and an optional CloudEvents bus.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus) *Service {
	return &Service{
		pool: pool,
		bus:  bus,
	}
}

// AddBacklink validates both fdb:// URIs and idempotently upserts a directed backlink edge.
func (s *Service) AddBacklink(ctx context.Context, in AddBacklinkInput) (Backlink, error) {
	spaceID, err := validateUUID("space_id", in.SpaceID, true)
	if err != nil {
		return Backlink{}, err
	}
	if _, err := ValidateFDBURI(in.FromURI); err != nil {
		return Backlink{}, fmt.Errorf("from_uri: %w", err)
	}
	if _, err := ValidateFDBURI(in.ToURI); err != nil {
		return Backlink{}, fmt.Errorf("to_uri: %w", err)
	}
	if in.FromURI == in.ToURI {
		return Backlink{}, fmt.Errorf("%w: from_uri and to_uri must not be identical", ErrInvalidInput)
	}

	relation := strings.TrimSpace(in.Relation)
	if relation == "" {
		relation = DefaultBacklinkRelation
	}
	if len(relation) > 64 {
		return Backlink{}, fmt.Errorf("%w: relation must be <= 64 characters", ErrInvalidInput)
	}

	weight := float32(1.0)
	if in.Weight != nil {
		if *in.Weight < 0 {
			return Backlink{}, fmt.Errorf("%w: weight must be >= 0", ErrInvalidInput)
		}
		weight = *in.Weight
	}

	var out Backlink
	err = s.pool.QueryRow(ctx, `
		INSERT INTO space_file_links (space_id, from_uri, to_uri, relation, weight)
		VALUES ($1::uuid, $2, $3, $4, $5)
		ON CONFLICT (space_id, from_uri, to_uri, relation)
		DO UPDATE SET weight = EXCLUDED.weight
		RETURNING id::text, space_id::text, from_uri, to_uri, relation, weight, created_at
	`, spaceID, in.FromURI, in.ToURI, relation, weight).Scan(
		&out.ID,
		&out.SpaceID,
		&out.FromURI,
		&out.ToURI,
		&out.Relation,
		&out.Weight,
		&out.CreatedAt,
	)
	if err != nil {
		return Backlink{}, mapPGError(err, "add backlink")
	}

	orgID, _ := s.lookupSpaceOrgID(ctx, spaceID)
	s.publishEvent(ctx, EventBacklinkCreated, orgID, spaceID, out.ToURI, map[string]any{
		"link_id":  out.ID,
		"from_uri": out.FromURI,
		"to_uri":   out.ToURI,
		"relation": out.Relation,
		"weight":   out.Weight,
	})

	return out, nil
}

// ListOutboundBacklinksBatch returns outbound linked URIs grouped by source URI in a single query,
// eliminating N+1 backlink lookups for callers such as Ontology link_table traversal.
func (s *Service) ListOutboundBacklinksBatch(ctx context.Context, spaceID string, fromURIs []string, relation string) (map[string][]string, error) {
	normSpaceID, err := validateUUID("space_id", spaceID, true)
	if err != nil {
		return nil, err
	}
	if len(fromURIs) == 0 {
		return map[string][]string{}, nil
	}

	seen := make(map[string]struct{}, len(fromURIs))
	cleanURIs := make([]string, 0, len(fromURIs))
	wantExact := make(map[string]struct{}, len(fromURIs))
	wantBase := make(map[string]struct{}, len(fromURIs))
	for _, raw := range fromURIs {
		u := strings.TrimSpace(raw)
		if u == "" {
			continue
		}
		if _, err := ValidateFDBURI(u); err != nil {
			return nil, fmt.Errorf("from_uri: %w", err)
		}
		if _, dup := seen[u]; dup {
			continue
		}
		seen[u] = struct{}{}
		cleanURIs = append(cleanURIs, u)
		if strings.ContainsRune(u, '#') {
			wantExact[u] = struct{}{}
		} else {
			wantBase[u] = struct{}{}
		}
	}
	if len(cleanURIs) == 0 {
		return map[string][]string{}, nil
	}

	rel := strings.TrimSpace(relation)
	rows, err := s.pool.Query(ctx, `
		SELECT from_uri, to_uri
		FROM space_file_links
		WHERE space_id = $1::uuid
		  AND (from_uri = ANY($2::text[]) OR split_part(from_uri, '#', 1) = ANY($2::text[]))
		  AND ($3 = '' OR relation = $3)
		ORDER BY created_at ASC, id ASC
	`, normSpaceID, cleanURIs, rel)
	if err != nil {
		return nil, fmt.Errorf("collab: list outbound backlinks batch: %w", err)
	}
	defer rows.Close()

	out := make(map[string][]string, len(cleanURIs))
	for rows.Next() {
		var fromURI, toURI string
		if err := rows.Scan(&fromURI, &toURI); err != nil {
			return nil, fmt.Errorf("collab: scan batch backlink: %w", err)
		}
		if _, ok := wantExact[fromURI]; ok {
			out[fromURI] = append(out[fromURI], toURI)
		}
		base := fromURI
		if idx := strings.IndexByte(fromURI, '#'); idx >= 0 {
			base = fromURI[:idx]
		}
		if _, ok := wantBase[base]; ok {
			out[base] = append(out[base], toURI)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("collab: iterate batch backlinks: %w", err)
	}
	return out, nil
}

// ListBacklinks returns bidirectional (inbound + outbound) backlinks and a lightweight
// node/edge graph for targetURI within spaceID. If targetURI is empty, all links in the
// space are returned as a space-level graph. All slices are guaranteed non-nil ([]).
func (s *Service) ListBacklinks(ctx context.Context, spaceID, targetURI string) (BacklinkGraph, error) {
	normSpaceID, err := validateUUID("space_id", spaceID, true)
	if err != nil {
		return BacklinkGraph{}, err
	}

	trimmedURI := strings.TrimSpace(targetURI)
	var rows pgx.Rows
	if trimmedURI == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, space_id::text, from_uri, to_uri, relation, weight, created_at
			FROM space_file_links
			WHERE space_id = $1::uuid
			ORDER BY created_at ASC, id ASC
		`, normSpaceID)
	} else {
		if _, err := ValidateFDBURI(trimmedURI); err != nil {
			return BacklinkGraph{}, fmt.Errorf("target_uri: %w", err)
		}
		hasAnchor := strings.ContainsRune(trimmedURI, '#')
		if hasAnchor {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, space_id::text, from_uri, to_uri, relation, weight, created_at
				FROM space_file_links
				WHERE space_id = $1::uuid AND (from_uri = $2 OR to_uri = $2)
				ORDER BY created_at ASC, id ASC
			`, normSpaceID, trimmedURI)
		} else {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, space_id::text, from_uri, to_uri, relation, weight, created_at
				FROM space_file_links
				WHERE space_id = $1::uuid
				  AND (
				      from_uri = $2 OR split_part(from_uri, '#', 1) = $2
				      OR to_uri = $2 OR split_part(to_uri, '#', 1) = $2
				  )
				ORDER BY created_at ASC, id ASC
			`, normSpaceID, trimmedURI)
		}
	}
	if err != nil {
		return BacklinkGraph{}, fmt.Errorf("collab: list backlinks: %w", err)
	}
	defer rows.Close()

	graph := BacklinkGraph{
		TargetURI: trimmedURI,
		Inbound:   make([]Backlink, 0),
		Outbound:  make([]Backlink, 0),
		Nodes:     make([]GraphNode, 0),
		Edges:     make([]GraphEdge, 0),
	}

	nodeMap := make(map[string]*GraphNode)
	ensureNode := func(uri string) *GraphNode {
		if n, ok := nodeMap[uri]; ok {
			return n
		}
		node := &GraphNode{URI: uri}
		if parsed, parseErr := extsdk.ParseURI(uri); parseErr == nil {
			node.Space = parsed.Space
			node.Provider = parsed.Provider
			node.Kind = parsed.Kind
			node.ResourceID = parsed.ResourceID
		}
		nodeMap[uri] = node
		return node
	}

	if trimmedURI != "" {
		ensureNode(trimmedURI)
	}

	matchesTarget := func(uri string) bool {
		if trimmedURI == "" {
			return false
		}
		if uri == trimmedURI {
			return true
		}
		if !strings.ContainsRune(trimmedURI, '#') {
			return stripAnchor(uri) == trimmedURI
		}
		return false
	}

	for rows.Next() {
		var link Backlink
		if err := rows.Scan(
			&link.ID,
			&link.SpaceID,
			&link.FromURI,
			&link.ToURI,
			&link.Relation,
			&link.Weight,
			&link.CreatedAt,
		); err != nil {
			return BacklinkGraph{}, fmt.Errorf("collab: scan backlink: %w", err)
		}

		if trimmedURI == "" {
			graph.Outbound = append(graph.Outbound, link)
		} else {
			if matchesTarget(link.ToURI) {
				graph.Inbound = append(graph.Inbound, link)
			}
			if matchesTarget(link.FromURI) {
				graph.Outbound = append(graph.Outbound, link)
			}
		}

		fromNode := ensureNode(link.FromURI)
		toNode := ensureNode(link.ToURI)
		fromNode.OutDegree++
		toNode.InDegree++

		graph.Edges = append(graph.Edges, GraphEdge{
			ID:       link.ID,
			FromURI:  link.FromURI,
			ToURI:    link.ToURI,
			Relation: link.Relation,
			Weight:   link.Weight,
		})
	}
	if err := rows.Err(); err != nil {
		return BacklinkGraph{}, fmt.Errorf("collab: iterate backlinks: %w", err)
	}

	uris := make([]string, 0, len(nodeMap))
	for uri := range nodeMap {
		uris = append(uris, uri)
	}
	sort.Strings(uris)
	for _, uri := range uris {
		graph.Nodes = append(graph.Nodes, *nodeMap[uri])
	}

	return graph, nil
}

// DeleteBacklink removes a backlink by ID (scoped to spaceID when provided).
func (s *Service) DeleteBacklink(ctx context.Context, spaceID, linkID string) error {
	normLinkID, err := validateUUID("link_id", linkID, true)
	if err != nil {
		return err
	}
	normSpaceID, err := validateUUID("space_id", spaceID, false)
	if err != nil {
		return err
	}

	var tag pgconn.CommandTag
	if normSpaceID != "" {
		tag, err = s.pool.Exec(ctx, `
			DELETE FROM space_file_links
			WHERE id = $1::uuid AND space_id = $2::uuid
		`, normLinkID, normSpaceID)
	} else {
		tag, err = s.pool.Exec(ctx, `
			DELETE FROM space_file_links
			WHERE id = $1::uuid
		`, normLinkID)
	}
	if err != nil {
		return fmt.Errorf("collab: delete backlink: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// vfsEntryMovedPayload mirrors the vfs.entry.moved CloudEvent data published by core/kb.
type vfsEntryMovedPayload struct {
	SpaceID   string `json:"space_id"`
	SpaceSlug string `json:"space_slug"`
	FromPath  string `json:"from_path"`
	ToPath    string `json:"to_path"`
	Kind      string `json:"kind"` // "file" | "folder"
}

// RewriteMovedFDBURI rewrites a path-based fdb:// URI (preserving any #anchor fragment)
// when a VFS file or folder is moved/renamed. UUID-based URIs are left untouched.
func RewriteMovedFDBURI(uri, spaceSlug, fromPath, toPath, kind string) (string, bool) {
	if uri == "" || spaceSlug == "" || fromPath == "" || toPath == "" || fromPath == toPath {
		return uri, false
	}
	base, frag, hasFrag := strings.Cut(uri, "#")
	prefixes := []string{
		"fdb://" + spaceSlug + "/vfs/file/",
		"fdb://" + spaceSlug + "/vfs/folder/",
		"fdb://" + spaceSlug + "/files/",
	}
	for _, prefix := range prefixes {
		if !strings.HasPrefix(base, prefix) {
			continue
		}
		rel := strings.TrimPrefix(base, prefix)
		var newRel string
		if rel == fromPath {
			newRel = toPath
		} else if kind == "folder" && strings.HasPrefix(rel, fromPath+"/") {
			newRel = toPath + rel[len(fromPath):]
		} else {
			return uri, false
		}
		rebuilt := prefix + newRel
		if hasFrag {
			rebuilt += "#" + frag
		}
		return rebuilt, true
	}
	return uri, false
}

// HandleVFSEntryMoved processes a `vfs.entry.moved` CloudEvent and rewrites path-based
// URIs in space_file_links and comments.target_uri atomically.
func (s *Service) HandleVFSEntryMoved(ctx context.Context, evt drivers.Event) error {
	if s == nil || len(evt.Data) == 0 {
		return nil
	}
	var payload vfsEntryMovedPayload
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		return fmt.Errorf("collab: decode vfs.entry.moved payload: %w", err)
	}
	spaceID := strings.TrimSpace(payload.SpaceID)
	if spaceID == "" {
		spaceID = strings.TrimSpace(evt.SpaceID)
	}
	return s.RewriteMovedPaths(ctx, spaceID, strings.TrimSpace(payload.SpaceSlug), strings.TrimSpace(payload.FromPath), strings.TrimSpace(payload.ToPath), strings.TrimSpace(payload.Kind))
}

// RewriteMovedPaths rewrites path-based fdb:// backlinks and comment target_uris for a moved file or folder.
func (s *Service) RewriteMovedPaths(ctx context.Context, spaceID, spaceSlug, fromPath, toPath, kind string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	if spaceID == "" || spaceSlug == "" || fromPath == "" || toPath == "" || fromPath == toPath {
		return nil
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil
	}
	if kind == "" {
		kind = "file"
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("collab: begin rewrite moved paths tx: %w", err)
	}
	defer tx.Rollback(ctx)

	uriPrefix := "fdb://" + spaceSlug + "/%"

	// 1. Rewrite space_file_links (from_uri & to_uri).
	linkRows, err := tx.Query(ctx, `
		SELECT id::text, from_uri, to_uri, relation
		FROM space_file_links
		WHERE space_id = $1::uuid
		  AND (from_uri LIKE $2 OR to_uri LIKE $2)
		FOR UPDATE
	`, spaceID, uriPrefix)
	if err != nil {
		return fmt.Errorf("collab: query backlinks for rewrite: %w", err)
	}
	type linkUpdate struct {
		id       string
		newFrom  string
		newTo    string
		relation string
	}
	var linkUpdates []linkUpdate
	for linkRows.Next() {
		var id, fromURI, toURI, rel string
		if err := linkRows.Scan(&id, &fromURI, &toURI, &rel); err != nil {
			linkRows.Close()
			return err
		}
		nf, fChanged := RewriteMovedFDBURI(fromURI, spaceSlug, fromPath, toPath, kind)
		nt, tChanged := RewriteMovedFDBURI(toURI, spaceSlug, fromPath, toPath, kind)
		if fChanged || tChanged {
			linkUpdates = append(linkUpdates, linkUpdate{id: id, newFrom: nf, newTo: nt, relation: rel})
		}
	}
	linkRows.Close()

	for _, lu := range linkUpdates {
		var dupExists bool
		_ = tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM space_file_links
				WHERE space_id = $1::uuid AND from_uri = $2 AND to_uri = $3 AND relation = $4 AND id <> $5::uuid
			)
		`, spaceID, lu.newFrom, lu.newTo, lu.relation, lu.id).Scan(&dupExists)
		if dupExists {
			_, _ = tx.Exec(ctx, `DELETE FROM space_file_links WHERE id = $1::uuid`, lu.id)
		} else {
			if _, err := tx.Exec(ctx, `
				UPDATE space_file_links
				SET from_uri = $2, to_uri = $3
				WHERE id = $1::uuid
			`, lu.id, lu.newFrom, lu.newTo); err != nil {
				return fmt.Errorf("collab: update moved backlink %s: %w", lu.id, err)
			}
		}
	}

	// 2. Rewrite comments.target_uri.
	commentRows, err := tx.Query(ctx, `
		SELECT id::text, target_uri
		FROM comments
		WHERE space_id = $1::uuid AND target_uri LIKE $2
		FOR UPDATE
	`, spaceID, uriPrefix)
	if err != nil {
		return fmt.Errorf("collab: query comments for rewrite: %w", err)
	}
	type commentUpdate struct {
		id     string
		newURI string
	}
	var commentUpdates []commentUpdate
	for commentRows.Next() {
		var id, targetURI string
		if err := commentRows.Scan(&id, &targetURI); err != nil {
			commentRows.Close()
			return err
		}
		if nu, changed := RewriteMovedFDBURI(targetURI, spaceSlug, fromPath, toPath, kind); changed {
			commentUpdates = append(commentUpdates, commentUpdate{id: id, newURI: nu})
		}
	}
	commentRows.Close()

	for _, cu := range commentUpdates {
		if _, err := tx.Exec(ctx, `
			UPDATE comments
			SET target_uri = $2, updated_at = now()
			WHERE id = $1::uuid
		`, cu.id, cu.newURI); err != nil {
			return fmt.Errorf("collab: update moved comment %s: %w", cu.id, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("collab: commit rewrite moved paths tx: %w", err)
	}
	return nil
}

// vfsFileUpsertedPayload mirrors the vfs.file.upserted CloudEvent data published by ext-vfs.
type vfsFileUpsertedPayload struct {
	FileID        string    `json:"file_id"`
	SpaceID       string    `json:"space_id"`
	SpaceSlug     string    `json:"space_slug"`
	RelPath       string    `json:"rel_path"`
	MimeType      string    `json:"mime_type"`
	ExtractedURIs *[]string `json:"extracted_uris"`
}

// HandleVFSFileUpserted processes a `vfs.file.upserted` CloudEvent and diff-syncs
// automatic `mentions` backlinks in space_file_links without cross-module coupling.
func (s *Service) HandleVFSFileUpserted(ctx context.Context, evt drivers.Event) error {
	if s == nil || len(evt.Data) == 0 {
		return nil
	}
	var payload vfsFileUpsertedPayload
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		return fmt.Errorf("collab: decode vfs.file.upserted payload: %w", err)
	}
	if payload.ExtractedURIs == nil {
		return nil
	}

	spaceID := strings.TrimSpace(payload.SpaceID)
	if spaceID == "" {
		spaceID = strings.TrimSpace(evt.SpaceID)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil
	}

	fromURI := strings.TrimSpace(evt.SubjectURI)
	if fromURI == "" && strings.TrimSpace(payload.SpaceSlug) != "" && strings.TrimSpace(payload.FileID) != "" {
		fromURI = "fdb://" + strings.TrimSpace(payload.SpaceSlug) + "/vfs/file/" + strings.TrimSpace(payload.FileID)
	}
	if _, err := ValidateFDBURI(fromURI); err != nil {
		return nil
	}

	return s.SyncAutoBacklinks(ctx, spaceID, fromURI, *payload.ExtractedURIs)
}

// SyncAutoBacklinks atomically reconciles `mentions` backlinks originating from fromURI
// in spaceID so newly added references create links and removed references are cleaned up.
func (s *Service) SyncAutoBacklinks(ctx context.Context, spaceID, fromURI string, targetURIs []string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	normSpaceID, err := validateUUID("space_id", spaceID, true)
	if err != nil {
		return err
	}
	if _, err := ValidateFDBURI(fromURI); err != nil {
		return fmt.Errorf("from_uri: %w", err)
	}

	desiredOrder := make([]string, 0, len(targetURIs))
	desiredSet := make(map[string]struct{}, len(targetURIs))
	for _, raw := range targetURIs {
		toURI := strings.TrimSpace(raw)
		if toURI == "" || toURI == fromURI {
			continue
		}
		if _, err := ValidateFDBURI(toURI); err != nil {
			continue
		}
		if _, dup := desiredSet[toURI]; dup {
			continue
		}
		desiredSet[toURI] = struct{}{}
		desiredOrder = append(desiredOrder, toURI)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("collab: begin sync auto backlinks tx: %w", err)
	}
	defer tx.Rollback(ctx)

	rows, err := tx.Query(ctx, `
		SELECT id::text, to_uri
		FROM space_file_links
		WHERE space_id = $1::uuid AND from_uri = $2 AND relation = $3
		FOR UPDATE
	`, normSpaceID, fromURI, AutoBacklinkRelation)
	if err != nil {
		return fmt.Errorf("collab: query existing auto backlinks: %w", err)
	}
	existingByURI := make(map[string]string)
	var staleIDs []string
	for rows.Next() {
		var id, toURI string
		if err := rows.Scan(&id, &toURI); err != nil {
			rows.Close()
			return err
		}
		existingByURI[toURI] = id
		if _, keep := desiredSet[toURI]; !keep {
			staleIDs = append(staleIDs, id)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return fmt.Errorf("collab: iterate existing auto backlinks: %w", err)
	}
	rows.Close()

	for _, id := range staleIDs {
		if _, err := tx.Exec(ctx, `DELETE FROM space_file_links WHERE id = $1::uuid`, id); err != nil {
			return fmt.Errorf("collab: delete stale auto backlink %s: %w", id, err)
		}
	}

	type createdEdge struct {
		id    string
		toURI string
	}
	var created []createdEdge
	for _, toURI := range desiredOrder {
		if _, exists := existingByURI[toURI]; exists {
			continue
		}
		var insertedID string
		err := tx.QueryRow(ctx, `
			INSERT INTO space_file_links (space_id, from_uri, to_uri, relation, weight)
			VALUES ($1::uuid, $2, $3, $4, 1.0)
			ON CONFLICT (space_id, from_uri, to_uri, relation) DO NOTHING
			RETURNING id::text
		`, normSpaceID, fromURI, toURI, AutoBacklinkRelation).Scan(&insertedID)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return fmt.Errorf("collab: insert auto backlink to %s: %w", toURI, err)
		}
		created = append(created, createdEdge{id: insertedID, toURI: toURI})
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("collab: commit sync auto backlinks tx: %w", err)
	}

	if len(created) > 0 {
		orgID, _ := s.lookupSpaceOrgID(ctx, normSpaceID)
		for _, edge := range created {
			s.publishEvent(ctx, EventBacklinkCreated, orgID, normSpaceID, edge.toURI, map[string]any{
				"link_id":  edge.id,
				"from_uri": fromURI,
				"to_uri":   edge.toURI,
				"relation": AutoBacklinkRelation,
				"weight":   float32(1.0),
			})
		}
	}
	return nil
}

// CreateComment validates target_uri as a strict fdb:// URI, persists the anchored comment,
// and emits the `ext.collab.comment.created` CloudEvent.
func (s *Service) CreateComment(ctx context.Context, in CreateCommentInput) (Comment, error) {
	spaceID, err := validateUUID("space_id", in.SpaceID, true)
	if err != nil {
		return Comment{}, err
	}
	orgID, err := validateUUID("org_id", in.OrgID, false)
	if err != nil {
		return Comment{}, err
	}
	if orgID == "" {
		resolvedOrgID, err := s.lookupSpaceOrgID(ctx, spaceID)
		if err != nil {
			return Comment{}, err
		}
		orgID = resolvedOrgID
	}

	if _, err := ValidateFDBURI(in.TargetURI); err != nil {
		return Comment{}, fmt.Errorf("target_uri: %w", err)
	}

	body := strings.TrimSpace(in.Body)
	if body == "" {
		return Comment{}, fmt.Errorf("%w: comment body is required", ErrInvalidInput)
	}

	authorID, err := validateUUID("author_id", in.AuthorID, false)
	if err != nil {
		return Comment{}, err
	}
	parentID, err := validateUUID("parent_id", in.ParentID, false)
	if err != nil {
		return Comment{}, err
	}
	if parentID != "" {
		parent, pErr := s.GetComment(ctx, parentID)
		if pErr != nil {
			return Comment{}, pErr
		}
		if parent.SpaceID != spaceID {
			return Comment{}, fmt.Errorf("%w: parent comment belongs to another space", ErrInvalidInput)
		}
	}

	mentions := make([]string, 0, len(in.Mentions))
	seenMentions := make(map[string]struct{}, len(in.Mentions))
	for _, rawMention := range in.Mentions {
		uid, err := validateUUID("mentions[]", rawMention, true)
		if err != nil {
			return Comment{}, err
		}
		if _, dup := seenMentions[uid]; !dup {
			seenMentions[uid] = struct{}{}
			mentions = append(mentions, uid)
		}
	}

	anchor := in.AnchorJSON
	if anchor == nil {
		anchor = map[string]any{}
	}
	anchorBytes, err := json.Marshal(anchor)
	if err != nil {
		return Comment{}, fmt.Errorf("%w: marshal anchor_json: %v", ErrInvalidInput, err)
	}

	var authorParam any
	if authorID != "" {
		authorParam = authorID
	}
	var parentParam any
	if parentID != "" {
		parentParam = parentID
	}

	var insertedID string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO comments (org_id, space_id, target_uri, parent_id, anchor_json, author_id, body, mentions)
		VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::jsonb, $6::uuid, $7, $8::uuid[])
		RETURNING id::text
	`, orgID, spaceID, in.TargetURI, parentParam, anchorBytes, authorParam, body, mentions).Scan(&insertedID)
	if err != nil {
		return Comment{}, mapPGError(err, "create comment")
	}

	out, err := s.GetComment(ctx, insertedID)
	if err != nil {
		return Comment{}, err
	}

	s.publishEvent(ctx, EventCommentCreated, out.OrgID, out.SpaceID, out.TargetURI, map[string]any{
		"comment_id":  out.ID,
		"parent_id":   out.ParentID,
		"target_uri":  out.TargetURI,
		"author_id":   out.AuthorID,
		"mentions":    out.Mentions,
		"anchor_json": out.AnchorJSON,
	})

	return out, nil
}

// ListComments lists comments for a space (optionally filtered by fdb:// targetURI).
// Always returns a non-nil slice ([]).
func (s *Service) ListComments(ctx context.Context, spaceID, targetURI string) ([]Comment, error) {
	return s.ListCommentsFiltered(ctx, ListCommentsFilter{
		SpaceID:   spaceID,
		TargetURI: targetURI,
	})
}

// SearchComments searches comments across allowed spaceIDs with a strict SQL LIMIT and
// server-side filtering, avoiding unbounded per-space scans during federated search.
func (s *Service) SearchComments(ctx context.Context, spaceIDs []string, query string, limit int) ([]Comment, error) {
	if s == nil || s.pool == nil || len(spaceIDs) == 0 {
		return []Comment{}, nil
	}
	validSpaces := make([]string, 0, len(spaceIDs))
	for _, sid := range spaceIDs {
		if norm, err := validateUUID("space_id", sid, true); err == nil {
			validSpaces = append(validSpaces, norm)
		}
	}
	if len(validSpaces) == 0 {
		return []Comment{}, nil
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	args := []any{validSpaces}
	conds := []string{"c.space_id = ANY($1::uuid[])"}
	if q := strings.TrimSpace(query); q != "" {
		args = append(args, "%"+q+"%")
		idx := len(args)
		conds = append(conds, fmt.Sprintf(
			"(c.body ILIKE $%d OR c.target_uri ILIKE $%d OR COALESCE(u.display_name, '') ILIKE $%d OR COALESCE(u.username, '') ILIKE $%d)",
			idx, idx, idx, idx,
		))
	}
	args = append(args, limit)
	limitIdx := len(args)

	sqlStr := fmt.Sprintf(`
		SELECT c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
		       c.target_uri, COALESCE(c.parent_id::text, ''), c.anchor_json,
		       c.author_id::text,
		       COALESCE(NULLIF(u.display_name, ''), u.username, ''),
		       COALESCE(u.username, ''),
		       c.body, c.mentions::text[], c.resolved_at, c.created_at, c.updated_at
		FROM comments c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN users u ON u.id = c.author_id
		WHERE %s
		ORDER BY c.created_at DESC, c.id DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), limitIdx)

	rows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, fmt.Errorf("collab: search comments: %w", err)
	}
	defer rows.Close()

	out := make([]Comment, 0, limit)
	for rows.Next() {
		c, err := scanComment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("collab: iterate searched comments: %w", err)
	}
	return out, nil
}

// ListCommentsFiltered lists comments for a space with optional targetURI and resolved status filters.
// Always returns a non-nil slice ([]).
func (s *Service) ListCommentsFiltered(ctx context.Context, filter ListCommentsFilter) ([]Comment, error) {
	normSpaceID, err := validateUUID("space_id", filter.SpaceID, true)
	if err != nil {
		return nil, err
	}

	conds := []string{"c.space_id = $1::uuid"}
	args := []any{normSpaceID}

	trimmedURI := strings.TrimSpace(filter.TargetURI)
	if trimmedURI != "" {
		if _, err := ValidateFDBURI(trimmedURI); err != nil {
			return nil, fmt.Errorf("target_uri: %w", err)
		}
		args = append(args, trimmedURI)
		idx := len(args)
		if strings.ContainsRune(trimmedURI, '#') {
			conds = append(conds, fmt.Sprintf("c.target_uri = $%d", idx))
		} else {
			conds = append(conds, fmt.Sprintf("(c.target_uri = $%d OR split_part(c.target_uri, '#', 1) = $%d)", idx, idx))
		}
	}
	if filter.Resolved != nil {
		if *filter.Resolved {
			conds = append(conds, "c.resolved_at IS NOT NULL")
		} else {
			conds = append(conds, "c.resolved_at IS NULL")
		}
	}

	q := `
		SELECT c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
		       c.target_uri, COALESCE(c.parent_id::text, ''), c.anchor_json,
		       c.author_id::text,
		       COALESCE(NULLIF(u.display_name, ''), u.username, ''),
		       COALESCE(u.username, ''),
		       c.body, c.mentions::text[], c.resolved_at, c.created_at, c.updated_at
		FROM comments c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN users u ON u.id = c.author_id
		WHERE ` + strings.Join(conds, " AND ") + `
		ORDER BY c.created_at ASC, c.id ASC
	`
	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("collab: list comments: %w", err)
	}
	defer rows.Close()

	out := make([]Comment, 0)
	for rows.Next() {
		c, err := scanComment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("collab: iterate comments: %w", err)
	}
	s.hydrateCommentsMeta(ctx, out)
	return out, nil
}

// ListMentionsInbox returns comments in orgID that @mention userID, leveraging idx_comments_org_mentions GIN index.
func (s *Service) ListMentionsInbox(ctx context.Context, orgID, userID string, onlyOpen bool, limit int) ([]Comment, error) {
	normOrgID, err := validateUUID("org_id", orgID, true)
	if err != nil {
		return nil, err
	}
	normUserID, err := validateUUID("user_id", userID, true)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}

	conds := []string{
		"c.org_id = $1::uuid",
		"c.mentions @> ARRAY[$2::uuid]",
	}
	if onlyOpen {
		conds = append(conds, "c.resolved_at IS NULL")
	}
	q := `
		SELECT c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
		       c.target_uri, COALESCE(c.parent_id::text, ''), c.anchor_json,
		       c.author_id::text,
		       COALESCE(NULLIF(u.display_name, ''), u.username, ''),
		       COALESCE(u.username, ''),
		       c.body, c.mentions::text[], c.resolved_at, c.created_at, c.updated_at
		FROM comments c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN users u ON u.id = c.author_id
		WHERE ` + strings.Join(conds, " AND ") + `
		ORDER BY c.created_at DESC, c.id DESC
		LIMIT $3
	`
	rows, err := s.pool.Query(ctx, q, normOrgID, normUserID, limit)
	if err != nil {
		return nil, fmt.Errorf("collab: list mentions inbox: %w", err)
	}
	defer rows.Close()

	out := make([]Comment, 0)
	for rows.Next() {
		c, err := scanComment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("collab: iterate mentions inbox: %w", err)
	}
	s.hydrateCommentsMeta(ctx, out)
	return out, nil
}

// ListMentionableUsers returns safe directory entries (id, username, display_name) for @mention autocomplete.
func (s *Service) ListMentionableUsers(ctx context.Context, orgID, query string, limit int) ([]MentionUser, error) {
	normOrgID, err := validateUUID("org_id", orgID, true)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	q := strings.TrimSpace(query)
	var rows pgx.Rows
	if q == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, username, COALESCE(NULLIF(display_name, ''), username)
			FROM users
			WHERE org_id = $1::uuid AND status = 'active'
			ORDER BY COALESCE(NULLIF(display_name, ''), username) ASC
			LIMIT $2
		`, normOrgID, limit)
	} else {
		like := "%" + q + "%"
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, username, COALESCE(NULLIF(display_name, ''), username)
			FROM users
			WHERE org_id = $1::uuid AND status = 'active'
			  AND (username ILIKE $2 OR display_name ILIKE $2)
			ORDER BY COALESCE(NULLIF(display_name, ''), username) ASC
			LIMIT $3
		`, normOrgID, like, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("collab: list mentionable users: %w", err)
	}
	defer rows.Close()

	out := make([]MentionUser, 0)
	for rows.Next() {
		var mu MentionUser
		if err := rows.Scan(&mu.ID, &mu.Username, &mu.DisplayName); err != nil {
			return nil, fmt.Errorf("collab: scan mentionable user: %w", err)
		}
		out = append(out, mu)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("collab: iterate mentionable users: %w", err)
	}
	return out, nil
}

// GetComment fetches a single comment by ID.
func (s *Service) GetComment(ctx context.Context, commentID string) (Comment, error) {
	normID, err := validateUUID("comment_id", commentID, true)
	if err != nil {
		return Comment{}, err
	}

	row := s.pool.QueryRow(ctx, `
		SELECT c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
		       c.target_uri, COALESCE(c.parent_id::text, ''), c.anchor_json,
		       c.author_id::text,
		       COALESCE(NULLIF(u.display_name, ''), u.username, ''),
		       COALESCE(u.username, ''),
		       c.body, c.mentions::text[], c.resolved_at, c.created_at, c.updated_at
		FROM comments c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN users u ON u.id = c.author_id
		WHERE c.id = $1::uuid
	`, normID)
	c, err := scanComment(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Comment{}, ErrNotFound
		}
		return Comment{}, err
	}
	slice := []Comment{c}
	s.hydrateCommentsMeta(ctx, slice)
	return slice[0], nil
}

// ResolveComment marks a comment as resolved (idempotently preserving original resolved_at)
// and emits the `ext.collab.comment.resolved` CloudEvent on first resolution.
func (s *Service) ResolveComment(ctx context.Context, commentID string) (Comment, error) {
	normID, err := validateUUID("comment_id", commentID, true)
	if err != nil {
		return Comment{}, err
	}

	var newlyResolved bool
	err = s.pool.QueryRow(ctx, `
		WITH target AS (
			SELECT id, (resolved_at IS NULL) AS newly_resolved
			FROM comments
			WHERE id = $1::uuid
			FOR UPDATE
		)
		UPDATE comments cm
		SET resolved_at = COALESCE(cm.resolved_at, now()),
		    updated_at  = now()
		FROM target
		WHERE cm.id = target.id
		RETURNING target.newly_resolved
	`, normID).Scan(&newlyResolved)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Comment{}, ErrNotFound
		}
		return Comment{}, fmt.Errorf("collab: resolve comment: %w", err)
	}
	c, err := s.GetComment(ctx, normID)
	if err != nil {
		return Comment{}, err
	}

	if newlyResolved {
		s.publishEvent(ctx, EventCommentResolved, c.OrgID, c.SpaceID, c.TargetURI, map[string]any{
			"comment_id":  c.ID,
			"target_uri":  c.TargetURI,
			"resolved_at": c.ResolvedAt,
		})
	}
	return c, nil
}

// UpdateComment edits an existing comment's body and/or resolved status, enforcing that
// only the comment author or an org/space admin may modify it.
func (s *Service) UpdateComment(ctx context.Context, commentID, actorID string, isAdmin bool, in UpdateCommentInput) (Comment, error) {
	normID, err := validateUUID("comment_id", commentID, true)
	if err != nil {
		return Comment{}, err
	}

	cur, err := s.GetComment(ctx, normID)
	if err != nil {
		return Comment{}, err
	}
	if !isAdmin && (strings.TrimSpace(actorID) == "" || cur.AuthorID != strings.TrimSpace(actorID)) {
		return Comment{}, ErrForbidden
	}

	body := cur.Body
	if in.Body != nil {
		body = strings.TrimSpace(*in.Body)
		if body == "" {
			return Comment{}, fmt.Errorf("%w: comment body cannot be empty", ErrInvalidInput)
		}
	}

	resolvedAt := cur.ResolvedAt
	if in.Resolved != nil {
		if *in.Resolved {
			if resolvedAt == nil {
				now := time.Now().UTC()
				resolvedAt = &now
			}
		} else {
			resolvedAt = nil
		}
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE comments
		SET body = $2,
		    resolved_at = $3,
		    updated_at = now()
		WHERE id = $1::uuid
	`, normID, body, resolvedAt)
	if err != nil {
		return Comment{}, fmt.Errorf("collab: update comment: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return Comment{}, ErrNotFound
	}
	updated, err := s.GetComment(ctx, normID)
	if err != nil {
		return Comment{}, err
	}

	s.publishEvent(ctx, EventCommentUpdated, updated.OrgID, updated.SpaceID, updated.TargetURI, map[string]any{
		"comment_id":  updated.ID,
		"target_uri":  updated.TargetURI,
		"resolved_at": updated.ResolvedAt,
	})
	return updated, nil
}

// DeleteComment deletes a comment after verifying actorID is the author or an admin.
func (s *Service) DeleteComment(ctx context.Context, commentID, actorID string, isAdmin bool) error {
	normID, err := validateUUID("comment_id", commentID, true)
	if err != nil {
		return err
	}

	cur, err := s.GetComment(ctx, normID)
	if err != nil {
		return err
	}
	if !isAdmin && (strings.TrimSpace(actorID) == "" || cur.AuthorID != strings.TrimSpace(actorID)) {
		return ErrForbidden
	}

	tag, err := s.pool.Exec(ctx, `DELETE FROM comments WHERE id = $1::uuid`, normID)
	if err != nil {
		return fmt.Errorf("collab: delete comment: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}

	s.publishEvent(ctx, EventCommentDeleted, cur.OrgID, cur.SpaceID, cur.TargetURI, map[string]any{
		"comment_id": cur.ID,
		"target_uri": cur.TargetURI,
	})
	return nil
}

// ListWidgets returns all dashboard widgets configured for a user in an organization.
// Always returns a non-nil slice ([]).
func (s *Service) ListWidgets(ctx context.Context, orgID, userID string) ([]DashboardWidget, error) {
	normOrgID, err := validateUUID("org_id", orgID, true)
	if err != nil {
		return nil, err
	}
	normUserID, err := validateUUID("user_id", userID, true)
	if err != nil {
		return nil, err
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, user_id::text, kind, layout_json, config_json,
		       position, created_at, updated_at
		FROM dashboard_widgets
		WHERE org_id = $1::uuid AND user_id = $2::uuid
		ORDER BY position ASC, created_at ASC, id ASC
	`, normOrgID, normUserID)
	if err != nil {
		return nil, fmt.Errorf("collab: list widgets: %w", err)
	}
	defer rows.Close()

	out := make([]DashboardWidget, 0)
	for rows.Next() {
		w, err := scanWidget(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("collab: iterate widgets: %w", err)
	}
	return out, nil
}

// UpsertWidget creates a new dashboard widget or updates an existing widget owned by (orgID, userID).
func (s *Service) UpsertWidget(ctx context.Context, in UpsertWidgetInput) (DashboardWidget, error) {
	orgID, err := validateUUID("org_id", in.OrgID, true)
	if err != nil {
		return DashboardWidget{}, err
	}
	userID, err := validateUUID("user_id", in.UserID, true)
	if err != nil {
		return DashboardWidget{}, err
	}
	widgetID, err := validateUUID("id", in.ID, false)
	if err != nil {
		return DashboardWidget{}, err
	}
	if widgetID == "" {
		widgetID = uuid.NewString()
	}

	kind := strings.TrimSpace(in.Kind)
	if kind == "" || len(kind) > 64 {
		return DashboardWidget{}, fmt.Errorf("%w: kind is required and must be <= 64 characters", ErrInvalidInput)
	}

	layout := in.LayoutJSON
	if layout == nil {
		layout = map[string]any{}
	}
	layoutBytes, err := json.Marshal(layout)
	if err != nil {
		return DashboardWidget{}, fmt.Errorf("%w: marshal layout_json: %v", ErrInvalidInput, err)
	}

	config := in.ConfigJSON
	if config == nil {
		config = map[string]any{}
	}
	configBytes, err := json.Marshal(config)
	if err != nil {
		return DashboardWidget{}, fmt.Errorf("%w: marshal config_json: %v", ErrInvalidInput, err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO dashboard_widgets (id, org_id, user_id, kind, layout_json, config_json, position)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::jsonb, $7)
		ON CONFLICT (id) DO UPDATE
		SET kind        = EXCLUDED.kind,
		    layout_json = EXCLUDED.layout_json,
		    config_json = EXCLUDED.config_json,
		    position    = EXCLUDED.position,
		    updated_at  = now()
		WHERE dashboard_widgets.org_id = EXCLUDED.org_id
		  AND dashboard_widgets.user_id = EXCLUDED.user_id
		RETURNING id::text, org_id::text, user_id::text, kind, layout_json, config_json,
		          position, created_at, updated_at
	`, widgetID, orgID, userID, kind, layoutBytes, configBytes, in.Position)

	w, err := scanWidget(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return DashboardWidget{}, ErrConflict
		}
		return DashboardWidget{}, mapPGError(err, "upsert widget")
	}
	return w, nil
}

// DeleteWidget removes a dashboard widget owned by (orgID, userID).
func (s *Service) DeleteWidget(ctx context.Context, orgID, userID, widgetID string) error {
	normOrgID, err := validateUUID("org_id", orgID, true)
	if err != nil {
		return err
	}
	normUserID, err := validateUUID("user_id", userID, true)
	if err != nil {
		return err
	}
	normWidgetID, err := validateUUID("widget_id", widgetID, true)
	if err != nil {
		return err
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM dashboard_widgets
		WHERE id = $1::uuid AND org_id = $2::uuid AND user_id = $3::uuid
	`, normWidgetID, normOrgID, normUserID)
	if err != nil {
		return fmt.Errorf("collab: delete widget: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Service) lookupSpaceOrgID(ctx context.Context, spaceID string) (string, error) {
	var orgID string
	err := s.pool.QueryRow(ctx, `SELECT org_id::text FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&orgID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		return "", fmt.Errorf("collab: lookup space org_id: %w", err)
	}
	return orgID, nil
}

func (s *Service) publishEvent(ctx context.Context, eventType, orgID, spaceID, subjectURI string, payload map[string]any) {
	if s.bus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        eventType,
		Source:      ModuleID,
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

type rowScanner interface {
	Scan(dest ...any) error
}

func (s *Service) hydrateCommentsMeta(ctx context.Context, comments []Comment) {
	if len(comments) == 0 {
		return
	}
	replyCounts := make(map[string]int)
	mentionIDSet := make(map[string]struct{})
	for _, c := range comments {
		if c.ParentID != "" {
			replyCounts[c.ParentID]++
		}
		for _, mid := range c.Mentions {
			if _, err := uuid.Parse(mid); err == nil {
				mentionIDSet[mid] = struct{}{}
			}
		}
	}
	userByID := make(map[string]MentionUser, len(mentionIDSet))
	if len(mentionIDSet) > 0 {
		ids := make([]string, 0, len(mentionIDSet))
		for id := range mentionIDSet {
			ids = append(ids, id)
		}
		if rows, err := s.pool.Query(ctx, `
			SELECT id::text, username, COALESCE(NULLIF(display_name, ''), username)
			FROM users
			WHERE id = ANY($1::uuid[])
		`, ids); err == nil {
			defer rows.Close()
			for rows.Next() {
				var mu MentionUser
				if rows.Scan(&mu.ID, &mu.Username, &mu.DisplayName) == nil {
					userByID[mu.ID] = mu
				}
			}
		}
	}
	for i := range comments {
		if cnt := replyCounts[comments[i].ID]; cnt > 0 {
			comments[i].ReplyCount = cnt
		}
		if len(comments[i].Mentions) > 0 {
			muList := make([]MentionUser, 0, len(comments[i].Mentions))
			for _, mid := range comments[i].Mentions {
				if u, ok := userByID[mid]; ok {
					muList = append(muList, u)
				}
			}
			comments[i].MentionUsers = muList
		}
	}
}

func scanComment(r rowScanner) (Comment, error) {
	var c Comment
	var rawAnchor []byte
	var author *string
	var mentions []string
	if err := r.Scan(
		&c.ID,
		&c.OrgID,
		&c.SpaceID,
		&c.SpaceSlug,
		&c.TargetURI,
		&c.ParentID,
		&rawAnchor,
		&author,
		&c.AuthorName,
		&c.AuthorUsername,
		&c.Body,
		&mentions,
		&c.ResolvedAt,
		&c.CreatedAt,
		&c.UpdatedAt,
	); err != nil {
		return Comment{}, err
	}
	c.AnchorJSON = decodeJSONMap(rawAnchor)
	if author != nil {
		c.AuthorID = *author
	}
	if mentions == nil {
		c.Mentions = make([]string, 0)
	} else {
		c.Mentions = mentions
	}
	return c, nil
}

func scanWidget(r rowScanner) (DashboardWidget, error) {
	var w DashboardWidget
	var rawLayout []byte
	var rawConfig []byte
	if err := r.Scan(
		&w.ID,
		&w.OrgID,
		&w.UserID,
		&w.Kind,
		&rawLayout,
		&rawConfig,
		&w.Position,
		&w.CreatedAt,
		&w.UpdatedAt,
	); err != nil {
		return DashboardWidget{}, err
	}
	w.LayoutJSON = decodeJSONMap(rawLayout)
	w.ConfigJSON = decodeJSONMap(rawConfig)
	return w, nil
}

func decodeJSONMap(raw []byte) map[string]any {
	out := make(map[string]any)
	if len(raw) == 0 {
		return out
	}
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return make(map[string]any)
	}
	return out
}

func stripAnchor(uri string) string {
	if idx := strings.IndexByte(uri, '#'); idx >= 0 {
		return uri[:idx]
	}
	return uri
}

func mapPGError(err error, op string) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s: %s", ErrConflict, op, pgErr.Message)
		case "23503":
			return fmt.Errorf("%w: %s: %s", ErrNotFound, op, pgErr.Message)
		case "23514", "22P02":
			return fmt.Errorf("%w: %s: %s", ErrInvalidInput, op, pgErr.Message)
		}
	}
	return fmt.Errorf("collab: %s: %w", op, err)
}
