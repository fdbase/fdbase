package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// EnhanceMeeting executes structured dual-ink enhancement with an optional custom template rule ID.
func (s *Service) EnhanceMeeting(ctx context.Context, id, templateID string) (*Meeting, error) {
	return s.EnhanceMeetingWithOptions(ctx, id, EnhanceOptions{
		TemplateID: templateID,
	})
}

// EnhanceMeetingWithOptions executes dual-ink structured AI enhancement: combines user handwritten
// anchors (`user_notes_md`), millisecond transcript segments, parsed meeting attachments, and
// either a built-in scene template (`general`/`sales`/`review`/`interview`/`weekly`) or custom
// `meeting_rules(kind='template')` to produce `enhanced_md`, `summary_json`, `chapters`,
// `keywords`, and `action_items`.
//
// Invariant: switching templates NEVER overwrites or mutates `user_notes_md`, and preserves
// completed statuses and push targets on matching action items.
func (s *Service) EnhanceMeetingWithOptions(ctx context.Context, id string, opts EnhanceOptions) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}

	ruleID := strings.TrimSpace(firstNonEmpty(opts.RuleID, opts.TemplateID))
	templateKey := strings.ToLower(strings.TrimSpace(opts.TemplateKey))

	// Allow callers to pass a built-in template key in TemplateID for convenience.
	if ruleID != "" && templateKey == "" && IsValidTemplateKey(ruleID) {
		templateKey = strings.ToLower(ruleID)
		ruleID = ""
	}
	if templateKey == "" {
		templateKey = strings.ToLower(strings.TrimSpace(m.TemplateKey))
	}
	if templateKey == "" {
		templateKey = TemplateGeneral
	}
	builtinTpl, ok := LookupBuiltinTemplate(templateKey)
	if !ok {
		return nil, fmt.Errorf("%w: unsupported template_key %q", ErrInvalidInput, templateKey)
	}

	var tpl *MeetingRule
	if ruleID != "" {
		r, err := s.getRule(ctx, ruleID)
		if err != nil {
			return nil, err
		}
		if r.Kind != RuleKindTemplate {
			return nil, fmt.Errorf("%w: rule %q has kind %q, expected %q", ErrInvalidInput, ruleID, r.Kind, RuleKindTemplate)
		}
		tpl = r
	}

	includeAttachments := true
	if opts.IncludeAttachments != nil {
		includeAttachments = *opts.IncludeAttachments
	}
	var atts []Attachment
	if includeAttachments {
		atts = m.Attachments
	}

	req := EnhanceRequest{
		Meeting:            *m,
		Template:           tpl,
		BuiltinTemplate:    builtinTpl,
		TemplateKey:        templateKey,
		Attachments:        atts,
		IncludeAttachments: includeAttachments,
	}

	baseline := deterministicEnhanceReq(req)
	s.mu.RLock()
	enhancer := s.enhancer
	s.mu.RUnlock()

	var out *EnhanceOutput
	if enhancer != nil {
		if llmOut, llmErr := enhancer.Enhance(ctx, req); llmErr == nil && llmOut != nil && strings.TrimSpace(llmOut.EnhancedMD) != "" {
			out = mergeEnhanceWithBaseline(*m, tpl, builtinTpl, llmOut, baseline)
		}
	}
	if out == nil {
		out = baseline
	}

	// Preserve existing completed statuses & push targets on matching action items across re-enhancements.
	if len(m.ActionItems) > 0 && len(out.ActionItems) > 0 {
		prevByID := make(map[string]ActionItem, len(m.ActionItems))
		prevByTitle := make(map[string]ActionItem, len(m.ActionItems))
		for _, prev := range m.ActionItems {
			if prev.ID != "" {
				prevByID[prev.ID] = prev
			}
			prevByTitle[strings.ToLower(strings.TrimSpace(prev.Title))] = prev
		}
		for idx := range out.ActionItems {
			prev, found := prevByID[out.ActionItems[idx].ID]
			if !found {
				prev, found = prevByTitle[strings.ToLower(strings.TrimSpace(out.ActionItems[idx].Title))]
			}
			if found {
				if prev.Status == "done" {
					out.ActionItems[idx].Status = "done"
				}
				if len(prev.PushedTargets) > 0 && len(out.ActionItems[idx].PushedTargets) == 0 {
					out.ActionItems[idx].PushedTargets = prev.PushedTargets
				}
			}
		}
	}

	if out.ActionItems == nil {
		out.ActionItems = []ActionItem{}
	}
	if out.Chapters == nil {
		out.Chapters = []Chapter{}
	}
	if out.Keywords == nil {
		out.Keywords = []Keyword{}
	}
	out.Summary = normalizeSummaryData(out.Summary)
	out.Summary.TemplateKey = templateKey

	summaryBytes, err := json.Marshal(out.Summary)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal summary_json: %w", err)
	}
	actionsBytes, err := json.Marshal(out.ActionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action_items: %w", err)
	}
	chaptersBytes, err := json.Marshal(out.Chapters)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal chapters_json: %w", err)
	}
	keywordsBytes, err := json.Marshal(out.Keywords)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal keywords_json: %w", err)
	}

	now := time.Now().UTC()
	tokenSrc := BuildMeetingSearchTokenSource(m.Title, out.EnhancedMD, m.UserNotesMD, m.TranscriptMD)
	// CRITICAL: user_notes_md is intentionally NOT in the SET clause — template switching never loses handwritten notes.
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET enhanced_md = $2,
		    summary_json = $3::jsonb,
		    action_items = $4::jsonb,
		    chapters_json = $5::jsonb,
		    keywords_json = $6::jsonb,
		    template_key = $7,
		    search_tokens = to_tsvector('simple', $9),
		    updated_at = $8
		WHERE id = $1::uuid
	`, m.ID, out.EnhancedMD, string(summaryBytes), string(actionsBytes), string(chaptersBytes), string(keywordsBytes), templateKey, now, tokenSrc); err != nil {
		return nil, fmt.Errorf("meetings: update enhanced notes: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	if err := s.indexMeetingChunks(ctx, updated); err != nil {
		return nil, err
	}

	s.publishEvent(ctx, "ext.meetings.enhanced", updated.OrgID, updated.SpaceID, updated.SourceURI, map[string]any{
		"meeting_id":        updated.ID,
		"template_id":       ruleID,
		"template_key":      templateKey,
		"chapter_count":     len(updated.Chapters),
		"keyword_count":     len(updated.Keywords),
		"action_item_count": len(updated.ActionItems),
	})
	return updated, nil
}

// UpdateActionItem updates or toggles completion status on a single action item inside a meeting's
// structured `action_items` JSONB array without modifying `user_notes_md` or `transcript_md`.
func (s *Service) UpdateActionItem(ctx context.Context, meetingID, actionItemID string, in UpdateActionItemInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	actionItemID = strings.TrimSpace(actionItemID)
	if actionItemID == "" {
		return nil, fmt.Errorf("%w: action_item_id is required", ErrInvalidInput)
	}

	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}

	foundIdx := -1
	for i := range m.ActionItems {
		if m.ActionItems[i].ID == actionItemID {
			foundIdx = i
			break
		}
	}
	if foundIdx < 0 {
		return nil, fmt.Errorf("%w: action item %q", ErrNotFound, actionItemID)
	}

	item := m.ActionItems[foundIdx]
	if in.Status != nil {
		st := strings.ToLower(strings.TrimSpace(*in.Status))
		if st != "open" && st != "done" {
			return nil, fmt.Errorf("%w: status must be 'open' or 'done', got %q", ErrInvalidInput, *in.Status)
		}
		item.Status = st
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" {
			return nil, fmt.Errorf("%w: action item title cannot be empty", ErrInvalidInput)
		}
		item.Title = title
	}
	if in.Owner != nil {
		item.Owner = strings.TrimSpace(*in.Owner)
	}
	if in.DueDate != nil {
		item.DueDate = strings.TrimSpace(*in.DueDate)
	}
	if in.Priority != nil {
		prio := strings.ToLower(strings.TrimSpace(*in.Priority))
		if prio != "high" && prio != "medium" && prio != "low" {
			return nil, fmt.Errorf("%w: priority must be high|medium|low, got %q", ErrInvalidInput, *in.Priority)
		}
		item.Priority = prio
	}
	m.ActionItems[foundIdx] = item

	actionsBytes, err := json.Marshal(m.ActionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action_items: %w", err)
	}

	now := time.Now().UTC()
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET action_items = $2::jsonb, updated_at = $3
		WHERE id = $1::uuid
	`, m.ID, string(actionsBytes), now); err != nil {
		return nil, fmt.Errorf("meetings: update action_items: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	_ = s.indexMeetingChunks(ctx, updated)
	s.publishEvent(ctx, "ext.meetings.action_item.updated", updated.OrgID, updated.SpaceID, updated.SourceURI, map[string]any{
		"meeting_id":     updated.ID,
		"action_item_id": item.ID,
		"status":         item.Status,
	})
	return updated, nil
}

// RunRecipe executes a cross-meeting Recipe (`meeting_rules(kind='recipe')`) over multiple historical
// meetings, extracting unified action items and returning standard staged diff rows ready for
// multi-dimensional table `batches/propose` confirmation.
func (s *Service) RunRecipe(ctx context.Context, recipeID string, meetingIDs []string) (*RecipeRunResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(meetingIDs) == 0 {
		return nil, fmt.Errorf("%w: at least one meeting_id is required", ErrInvalidInput)
	}

	var recipe *MeetingRule
	recipeName := "Cross-Meeting Action Items"
	targetTableID := ""
	if rid := strings.TrimSpace(recipeID); rid != "" {
		r, err := s.getRule(ctx, rid)
		if err != nil {
			return nil, err
		}
		if r.Kind != RuleKindRecipe {
			return nil, fmt.Errorf("%w: rule %q has kind %q, expected %q", ErrInvalidInput, rid, r.Kind, RuleKindRecipe)
		}
		if !r.Enabled {
			return nil, fmt.Errorf("%w: recipe %q is disabled", ErrInvalidInput, rid)
		}
		recipe = r
		recipeName = r.Name
		targetTableID = r.TargetTableID
	}

	uniqueIDs := make([]string, 0, len(meetingIDs))
	seenMID := make(map[string]struct{}, len(meetingIDs))
	for _, rawID := range meetingIDs {
		mid := strings.TrimSpace(rawID)
		if mid == "" {
			continue
		}
		if _, err := uuid.Parse(mid); err != nil {
			return nil, fmt.Errorf("%w: invalid meeting_id %q", ErrInvalidInput, rawID)
		}
		if _, ok := seenMID[mid]; !ok {
			seenMID[mid] = struct{}{}
			uniqueIDs = append(uniqueIDs, mid)
		}
	}
	if len(uniqueIDs) == 0 {
		return nil, fmt.Errorf("%w: no valid meeting_ids provided", ErrInvalidInput)
	}

	allItems := make([]ActionItem, 0)
	proposedRows := make([]RecipeDiffRow, 0)
	seenItemKey := make(map[string]struct{})
	var summarySB strings.Builder
	fmt.Fprintf(&summarySB, "# Recipe: %s\n\n", recipeName)

	for _, mid := range uniqueIDs {
		m, err := s.GetMeeting(ctx, mid)
		if err != nil {
			return nil, err
		}
		items := m.ActionItems
		if len(items) == 0 {
			out := deterministicEnhance(*m, nil)
			items = out.ActionItems
		}

		fmt.Fprintf(&summarySB, "## %s (%d action items)\n", m.Title, len(items))
		for _, item := range items {
			if item.MeetingID == "" {
				item.MeetingID = m.ID
			}
			if item.MeetingTitle == "" {
				item.MeetingTitle = m.Title
			}
			if item.SourceURI == "" {
				if item.StartMS > 0 {
					item.SourceURI = BuildMeetingURIWithMS(m.SpaceSlug, m.ID, item.StartMS)
				} else {
					item.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, item.Timestamp)
				}
			}
			if item.Status == "" {
				item.Status = "open"
			}
			if item.Priority == "" {
				item.Priority = "medium"
			}
			if item.Confidence == 0 {
				item.Confidence = 0.88
			}

			if recipe != nil && !matchesRecipeFilter(recipe.PromptTemplate, item) {
				continue
			}

			dedupeKey := m.ID + "|" + strings.ToLower(strings.TrimSpace(item.Title))
			if _, dup := seenItemKey[dedupeKey]; dup {
				continue
			}
			seenItemKey[dedupeKey] = struct{}{}

			allItems = append(allItems, item)

			anchor := ""
			if item.StartMS > 0 {
				anchor = fmt.Sprintf("t=%d", item.StartMS)
			} else if item.Timestamp != "" {
				anchor = "t=" + item.Timestamp
			}
			prov := CellProvenance{
				URI:        item.SourceURI,
				Anchor:     anchor,
				Confidence: item.Confidence,
			}
			rowData := map[string]any{
				"title":         item.Title,
				"owner":         item.Owner,
				"due_date":      item.DueDate,
				"priority":      item.Priority,
				"status":        item.Status,
				"meeting_id":    m.ID,
				"meeting_title": m.Title,
				"timestamp":     item.Timestamp,
				"source_uri":    item.SourceURI,
			}
			proposedRows = append(proposedRows, RecipeDiffRow{
				MeetingID:    m.ID,
				MeetingTitle: m.Title,
				Action:       "insert",
				Data:         rowData,
				CellSources: map[string]CellProvenance{
					"title":      prov,
					"owner":      prov,
					"due_date":   prov,
					"source_uri": prov,
				},
			})

			fmt.Fprintf(&summarySB, "- **%s**", item.Title)
			if item.Owner != "" {
				fmt.Fprintf(&summarySB, " — Owner: %s", item.Owner)
			}
			if item.DueDate != "" {
				fmt.Fprintf(&summarySB, " (Due: %s)", item.DueDate)
			}
			if item.Timestamp != "" {
				fmt.Fprintf(&summarySB, " [`%s`](%s)", item.Timestamp, item.SourceURI)
			}
			summarySB.WriteString("\n")
		}
		summarySB.WriteString("\n")
	}

	return &RecipeRunResult{
		RecipeID:      strings.TrimSpace(recipeID),
		RecipeName:    recipeName,
		TargetTableID: targetTableID,
		MeetingIDs:    uniqueIDs,
		ActionItems:   allItems,
		ProposedRows:  proposedRows,
		SummaryMD:     strings.TrimSpace(summarySB.String()),
	}, nil
}

// PurgeExpiredRaw enforces `burn_24h` and `burn_7d` retention compliance:
// scans meetings with `purge_raw_at <= now AND raw_purged_at IS NULL` in bounded keyset batches,
// deletes raw audio files via the optional AudioDeleter callback, atomically hard-clears
// `transcript_md`/`segments_json`/`audio_file_id`, sets `raw_purged_at = now`, and re-indexes
// meeting projections so zero raw transcript remains, while preserving `user_notes_md`,
// `enhanced_md`, `summary_json`, `chapters_json`, and `action_items`.
// Errors on individual meetings (such as a failed audio blob deletion) are collected via
// errors.Join without aborting the remaining sweep; both the partial PurgeResult and any
// aggregated error are returned.
func (s *Service) PurgeExpiredRaw(ctx context.Context, now time.Time) (*PurgeResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	s.mu.RLock()
	audioDeleter := s.audioDeleter
	batchLimit := s.purgeBatchLimit
	s.mu.RUnlock()
	if batchLimit <= 0 {
		batchLimit = defaultPurgeRawBatchLimit
	}
	if batchLimit > maxPurgeRawBatchLimit {
		batchLimit = maxPurgeRawBatchLimit
	}

	type candidate struct {
		id          string
		orgID       string
		spaceID     string
		audioFileID string
		purgeRawAt  time.Time
	}

	res := &PurgeResult{
		PurgedMeetingIDs: make([]string, 0),
	}
	var (
		errs          []error
		hasCursor     bool
		cursorPurgeAt time.Time
		cursorID      string
	)

	for {
		if err := ctx.Err(); err != nil {
			errs = append(errs, err)
			return res, errors.Join(errs...)
		}

		var (
			rows pgx.Rows
			err  error
		)
		if !hasCursor {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, org_id::text, space_id::text, audio_file_id::text, purge_raw_at
				FROM meetings
				WHERE purge_raw_at IS NOT NULL
				  AND purge_raw_at <= $1
				  AND raw_purged_at IS NULL
				ORDER BY purge_raw_at ASC, id ASC
				LIMIT $2
			`, now, batchLimit)
		} else {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, org_id::text, space_id::text, audio_file_id::text, purge_raw_at
				FROM meetings
				WHERE purge_raw_at IS NOT NULL
				  AND purge_raw_at <= $1
				  AND raw_purged_at IS NULL
				  AND (purge_raw_at > $3 OR (purge_raw_at = $3 AND id > $4::uuid))
				ORDER BY purge_raw_at ASC, id ASC
				LIMIT $2
			`, now, batchLimit, cursorPurgeAt, cursorID)
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("meetings: query expired raw meetings: %w", err))
			return res, errors.Join(errs...)
		}

		candidates := make([]candidate, 0, batchLimit)
		scanErr := error(nil)
		for rows.Next() {
			var c candidate
			var audioPtr *string
			if err := rows.Scan(&c.id, &c.orgID, &c.spaceID, &audioPtr, &c.purgeRawAt); err != nil {
				scanErr = fmt.Errorf("meetings: scan expired meeting: %w", err)
				break
			}
			if audioPtr != nil {
				c.audioFileID = *audioPtr
			}
			candidates = append(candidates, c)
		}
		rowsErr := rows.Err()
		rows.Close()
		if scanErr != nil {
			errs = append(errs, scanErr)
			return res, errors.Join(errs...)
		}
		if rowsErr != nil {
			errs = append(errs, fmt.Errorf("meetings: iterate expired meetings: %w", rowsErr))
			return res, errors.Join(errs...)
		}
		if len(candidates) == 0 {
			break
		}

		for _, c := range candidates {
			if err := ctx.Err(); err != nil {
				errs = append(errs, err)
				return res, errors.Join(errs...)
			}

			// Collect all associated capture_session audio_segments VFS files (primary + merged tracks)
			// so burn_24h/burn_7d cascades zero-residual physical audio deletion across all tracks.
			cascadeAudioIDs, cascadeErr := s.collectMeetingCascadeAudioFileIDs(ctx, c.id, c.audioFileID)
			if cascadeErr != nil {
				errs = append(errs, fmt.Errorf("meetings: collect cascade audio files for meeting %s: %w", c.id, cascadeErr))
				continue
			}
			deleteFailed := false
			if audioDeleter != nil {
				for _, fid := range cascadeAudioIDs {
					if err := audioDeleter(ctx, c.spaceID, fid); err != nil {
						errs = append(errs, fmt.Errorf("meetings: delete audio file %s for meeting %s: %w", fid, c.id, err))
						deleteFailed = true
						break
					}
					res.AudioFilesDeleted++
				}
			}
			if deleteFailed {
				continue
			}

			purged, err := s.purgeMeetingRawMetadataTx(ctx, c.id, now)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if !purged {
				continue
			}

			res.PurgedCount++
			res.PurgedMeetingIDs = append(res.PurgedMeetingIDs, c.id)

			m, err := s.GetMeeting(ctx, c.id)
			if err != nil {
				errs = append(errs, fmt.Errorf("meetings: reload purged meeting %s: %w", c.id, err))
				continue
			}
			if err := s.indexMeetingChunks(ctx, m); err != nil {
				errs = append(errs, fmt.Errorf("meetings: reindex purged meeting %s: %w", c.id, err))
			}

			s.publishEvent(ctx, "ext.meetings.raw_purged", c.orgID, c.spaceID, m.SourceURI, map[string]any{
				"meeting_id":         c.id,
				"audio_file_deleted": c.audioFileID != "",
				"raw_purged_at":      now.Format(time.RFC3339),
			})
			s.recordAudit(ctx, contracts.AuditRecordInput{
				OrgID:      c.orgID,
				SpaceID:    c.spaceID,
				ActorType:  "system",
				ActorID:    "meetings:retention-purge",
				Action:     "meetings.raw_purged",
				TargetType: "meeting",
				TargetID:   c.id,
				Detail: map[string]any{
					"audio_file_deleted": c.audioFileID != "",
					"raw_purged_at":      now.Format(time.RFC3339),
					"cascade_cleared":    []string{"transcript_md", "segments_json", "raw_segments_json", "speaker_centroids_json", "speaker_matches_json", "chapters_json", "keywords_json"},
				},
			})
		}

		if len(candidates) < batchLimit {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		cursorPurgeAt = last.purgeRawAt
		cursorID = last.id
	}

	return res, errors.Join(errs...)
}

func (s *Service) purgeMeetingRawMetadataTx(ctx context.Context, meetingID string, now time.Time) (bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return false, fmt.Errorf("meetings: begin purge raw tx %s: %w", meetingID, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var title, enhancedMD, userNotesMD string
	if err := tx.QueryRow(ctx, `
		SELECT title, enhanced_md, user_notes_md
		FROM meetings
		WHERE id = $1::uuid AND raw_purged_at IS NULL
		FOR UPDATE
	`, meetingID).Scan(&title, &enhancedMD, &userNotesMD); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		return false, fmt.Errorf("meetings: load meeting for purge %s: %w", meetingID, err)
	}
	recomputedTokens := BuildMeetingSearchTokenSource(title, enhancedMD, userNotesMD, "")

	// Hard-clear raw transcript, structured segments, raw_segments_json, speaker_centroids_json,
	// speaker_matches_json, verbatim chapters/keywords & audio reference; recompute search_tokens
	// from preserved non-raw fields only.
	tag, err := tx.Exec(ctx, `
		UPDATE meetings
		SET transcript_md = '',
		    transcript_md_path = '',
		    segments_json = '[]'::jsonb,
		    raw_segments_json = '[]'::jsonb,
		    speaker_centroids_json = '{}'::jsonb,
		    speaker_matches_json = '{}'::jsonb,
		    chapters_json = '[]'::jsonb,
		    keywords_json = '[]'::jsonb,
		    search_tokens = to_tsvector('simple', $3),
		    audio_file_id = NULL,
		    audio_file_uri = NULL,
		    audio_filename = '',
		    audio_mime_type = '',
		    audio_size_bytes = 0,
		    raw_purged_at = $2,
		    updated_at = $2
		WHERE id = $1::uuid AND raw_purged_at IS NULL
	`, meetingID, now, recomputedTokens)
	if err != nil {
		return false, fmt.Errorf("meetings: purge raw meeting %s: %w", meetingID, err)
	}

	// Cascade-clear linked capture_sessions (primary + merged dedup_group siblings) and audio_segments
	// so zero raw audio file references, fingerprints, or raw transcript metadata survive burn_24h/burn_7d.
	if _, err := tx.Exec(ctx, `
		WITH target_sessions AS (
			SELECT cs.id
			FROM capture_sessions cs
			WHERE cs.meeting_id = $1::uuid
			   OR cs.id = (SELECT capture_session_id FROM meetings WHERE id = $1::uuid)
			   OR cs.dedup_group_id IN (
				   SELECT dedup_group_id FROM capture_sessions
				   WHERE dedup_group_id IS NOT NULL
				     AND (meeting_id = $1::uuid OR id = (SELECT capture_session_id FROM meetings WHERE id = $1::uuid))
			   )
		)
		UPDATE audio_segments
		SET vfs_file_id = NULL,
		    audio_fingerprint = ''
		WHERE session_id IN (SELECT id FROM target_sessions)
	`, meetingID); err != nil {
		return false, fmt.Errorf("meetings: cascade clear audio_segments for meeting %s: %w", meetingID, err)
	}
	if _, err := tx.Exec(ctx, `
		WITH target_sessions AS (
			SELECT cs.id
			FROM capture_sessions cs
			WHERE cs.meeting_id = $1::uuid
			   OR cs.id = (SELECT capture_session_id FROM meetings WHERE id = $1::uuid)
			   OR cs.dedup_group_id IN (
				   SELECT dedup_group_id FROM capture_sessions
				   WHERE dedup_group_id IS NOT NULL
				     AND (meeting_id = $1::uuid OR id = (SELECT capture_session_id FROM meetings WHERE id = $1::uuid))
			   )
		)
		UPDATE capture_sessions
		SET metadata_json = metadata_json - 'segment_transcripts' - 'transcript_raw' - 'audio_fingerprint',
		    updated_at = $2
		WHERE id IN (SELECT id FROM target_sessions)
	`, meetingID, now); err != nil {
		return false, fmt.Errorf("meetings: cascade scrub capture_sessions for meeting %s: %w", meetingID, err)
	}

	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("meetings: commit purge raw tx %s: %w", meetingID, err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *Service) collectMeetingCascadeAudioFileIDs(ctx context.Context, meetingID, primaryAudioID string) ([]string, error) {
	seen := make(map[string]struct{})
	out := make([]string, 0, 4)
	add := func(fid string) {
		id := strings.TrimSpace(fid)
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	add(primaryAudioID)

	rows, err := s.pool.Query(ctx, `
		WITH target_sessions AS (
			SELECT cs.id
			FROM capture_sessions cs
			WHERE cs.meeting_id = $1::uuid
			   OR cs.id = (SELECT capture_session_id FROM meetings WHERE id = $1::uuid)
			   OR cs.dedup_group_id IN (
				   SELECT dedup_group_id FROM capture_sessions
				   WHERE dedup_group_id IS NOT NULL
				     AND (meeting_id = $1::uuid OR id = (SELECT capture_session_id FROM meetings WHERE id = $1::uuid))
			   )
		)
		SELECT DISTINCT seg.vfs_file_id::text
		FROM audio_segments seg
		WHERE seg.session_id IN (SELECT id FROM target_sessions)
		  AND seg.vfs_file_id IS NOT NULL
	`, meetingID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var fid string
		if err := rows.Scan(&fid); err != nil {
			return nil, err
		}
		add(fid)
	}
	return out, rows.Err()
}

// CreateRule creates a meeting `template` or cross-meeting `recipe` rule in `meeting_rules`.
func (s *Service) CreateRule(ctx context.Context, in CreateRuleInput) (*MeetingRule, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, in.SpaceID)
	}
	kind := strings.TrimSpace(in.Kind)
	if !isValidRuleKind(kind) {
		return nil, fmt.Errorf("%w: rule kind must be 'template' or 'recipe', got %q", ErrInvalidInput, kind)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, fmt.Errorf("%w: rule name is required", ErrInvalidInput)
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		if err := s.pool.QueryRow(ctx, `SELECT org_id::text FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&orgID); err != nil {
			if err == pgx.ErrNoRows {
				return nil, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
			}
			return nil, fmt.Errorf("meetings: lookup space org for rule: %w", err)
		}
	}

	var targetTableArg, targetTableURIArg any
	if tid := strings.TrimSpace(in.TargetTableID); tid != "" {
		if _, err := uuid.Parse(tid); err != nil {
			return nil, fmt.Errorf("%w: invalid target_table_id %q", ErrInvalidInput, tid)
		}
		targetTableArg = tid
		targetTableURIArg = CanonicalTableURI(tid)
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var rule MeetingRule
	var targetPtr *string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO meeting_rules (
			org_id, space_id, kind, name, prompt_template, target_table_id, target_table_uri, auto_extract, enabled
		)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7, $8, $9)
		RETURNING
			id::text, org_id::text, space_id::text, kind, name, prompt_template,
			target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
	`, orgID, spaceID, kind, name, in.PromptTemplate, targetTableArg, targetTableURIArg, in.AutoExtract, enabled).Scan(
		&rule.ID, &rule.OrgID, &rule.SpaceID, &rule.Kind, &rule.Name, &rule.PromptTemplate,
		&targetPtr, &rule.TargetTableURI, &rule.AutoExtract, &rule.Enabled, &rule.CreatedAt, &rule.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: create rule: %w", err)
	}
	if targetPtr != nil {
		rule.TargetTableID = *targetPtr
		if rule.TargetTableURI == "" {
			rule.TargetTableURI = CanonicalTableURI(*targetPtr)
		}
	}
	return &rule, nil
}

// ListRules lists `meeting_rules` for a space, optionally filtered by kind (`template` or `recipe`).
func (s *Service) ListRules(ctx context.Context, spaceID, kind string) ([]MeetingRule, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(spaceID)); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
	}
	kind = strings.TrimSpace(kind)
	if kind != "" && !isValidRuleKind(kind) {
		return nil, fmt.Errorf("%w: invalid rule kind %q", ErrInvalidInput, kind)
	}

	var (
		rows pgx.Rows
		err  error
	)
	if kind == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
			       target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
			FROM meeting_rules
			WHERE space_id = $1::uuid
			ORDER BY created_at DESC, id DESC
		`, spaceID)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
			       target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
			FROM meeting_rules
			WHERE space_id = $1::uuid AND kind = $2
			ORDER BY created_at DESC, id DESC
		`, spaceID, kind)
	}
	if err != nil {
		return nil, fmt.Errorf("meetings: list rules: %w", err)
	}
	defer rows.Close()

	out := make([]MeetingRule, 0)
	for rows.Next() {
		var r MeetingRule
		var targetPtr *string
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.SpaceID, &r.Kind, &r.Name, &r.PromptTemplate,
			&targetPtr, &r.TargetTableURI, &r.AutoExtract, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("meetings: scan rule: %w", err)
		}
		if targetPtr != nil {
			r.TargetTableID = *targetPtr
			if r.TargetTableURI == "" {
				r.TargetTableURI = CanonicalTableURI(*targetPtr)
			}
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meetings: iterate rules: %w", err)
	}
	return out, nil
}

// HandleDomainEvent reacts to subscribed microkernel CloudEvents (e.g. `space.deleted`).
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s == nil || evt == nil {
		return nil
	}
	if evt.Type == extsdk.EventSpaceDeleted && evt.SpaceID != "" {
		if _, err := uuid.Parse(evt.SpaceID); err == nil {
			if ci := s.resolveChunkIndex(); ci != nil {
				_ = ci.DeleteByProvider(ctx, evt.SpaceID, SourceProvider)
			}
		}
	}
	return nil
}

func (s *Service) getRule(ctx context.Context, id string) (*MeetingRule, error) {
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, fmt.Errorf("%w: invalid rule id %q", ErrInvalidInput, id)
	}
	var r MeetingRule
	var targetPtr *string
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
		       target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
		FROM meeting_rules
		WHERE id = $1::uuid
	`, id).Scan(
		&r.ID, &r.OrgID, &r.SpaceID, &r.Kind, &r.Name, &r.PromptTemplate,
		&targetPtr, &r.TargetTableURI, &r.AutoExtract, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, fmt.Errorf("%w: meeting rule %q", ErrNotFound, id)
		}
		return nil, fmt.Errorf("meetings: get rule %s: %w", id, err)
	}
	if targetPtr != nil {
		r.TargetTableID = *targetPtr
		if r.TargetTableURI == "" {
			r.TargetTableURI = CanonicalTableURI(*targetPtr)
		}
	}
	return &r, nil
}
