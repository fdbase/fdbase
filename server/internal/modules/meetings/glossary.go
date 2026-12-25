package meetings

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

const (
	GlossaryKindHotword    = "hotword"
	GlossaryKindCorrection = "correction"

	GlossaryModeLiteral    = "literal"
	GlossaryModeIgnoreCase = "ignorecase"
	GlossaryModeRegex      = "regex"

	EvolutionStatusPending  = "pending"
	EvolutionStatusApplied  = "applied"
	EvolutionStatusRejected = "rejected"

	MaxDynamicHotwords = 24
)

// GlossaryTerm maps to `asr_glossary_terms` (tenant/space hotwords and exact/regex correction rules).
type GlossaryTerm struct {
	ID           string    `json:"id"`
	OrgID        string    `json:"org_id"`
	SpaceID      string    `json:"space_id,omitempty"`
	Kind         string    `json:"kind"` // hotword | correction
	Term         string    `json:"term,omitempty"`
	WrongPattern string    `json:"wrong_pattern,omitempty"`
	RightText    string    `json:"right_text,omitempty"`
	MatchMode    string    `json:"match_mode"` // literal | ignorecase | regex
	Weight       float64   `json:"weight"`
	Hits         int       `json:"hits"`
	Enabled      bool      `json:"enabled"`
	CreatedBy    string    `json:"created_by,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// CreateGlossaryTermInput creates a hotword or correction rule in `asr_glossary_terms`.
type CreateGlossaryTermInput struct {
	OrgID        string
	SpaceID      string
	Kind         string
	Term         string
	WrongPattern string
	RightText    string
	MatchMode    string
	Weight       float64
	Enabled      *bool
	CreatedBy    string
}

// EvolutionCandidate maps to `asr_evolution_candidates` (pending/applied/rejected diff candidates).
type EvolutionCandidate struct {
	ID          string    `json:"id"`
	OrgID       string    `json:"org_id"`
	SpaceID     string    `json:"space_id,omitempty"`
	MeetingID   string    `json:"meeting_id,omitempty"`
	WrongText   string    `json:"wrong_text"`
	RightText   string    `json:"right_text"`
	Occurrences int       `json:"occurrences"`
	PinyinMatch bool      `json:"pinyin_match"`
	PinyinNear  bool      `json:"pinyin_near"`
	Status      string    `json:"status"` // pending | applied | rejected
	ReviewedBy  string    `json:"reviewed_by,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// ApplyEvolutionPair describes an inline wrong->right pair to apply directly into the glossary.
type ApplyEvolutionPair struct {
	WrongText string `json:"wrong_text"`
	RightText string `json:"right_text"`
	MatchMode string `json:"match_mode,omitempty"`
}

// ApplyEvolutionInput approves pending evolution candidates, or extracts & applies diff pairs.
type ApplyEvolutionInput struct {
	OrgID        string
	SpaceID      string
	MeetingID    string
	CandidateIDs []string
	Pairs        []ApplyEvolutionPair
	RawText      string
	EditedText   string
	Reject       bool
	ActorUserID  string
}

// ApplyEvolutionResult summarizes glossary terms created/updated from evolution candidates.
type ApplyEvolutionResult struct {
	AppliedCount int            `json:"applied_count"`
	RejectedCount int           `json:"rejected_count"`
	Terms        []GlossaryTerm `json:"terms"`
}

// ASRContextBundle aggregates calendar closed-set priors, Top-24 hotwords, correction rules,
// Chinese entities, and policy-filtered voiceprint candidates for one transcription/reprocess call.
type ASRContextBundle struct {
	CalendarPrior   *contracts.CalendarMeetingPrior
	Hotwords        []string
	Corrections     []ASRPluginCorrectionRule
	ChineseEntities []string
	Voiceprints     []ASRPluginVoiceprintCandidate
}

// ListGlossaryTerms returns enabled/all glossary entries scoped to org (+ optional space).
func (s *Service) ListGlossaryTerms(ctx context.Context, orgID, spaceID, kind string) ([]GlossaryTerm, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind != "" && kind != GlossaryKindHotword && kind != GlossaryKindCorrection {
		return nil, fmt.Errorf("%w: invalid glossary kind %q", ErrInvalidInput, kind)
	}
	var spaceArg any
	if sid := strings.TrimSpace(spaceID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		spaceArg = sid
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, kind, term, wrong_pattern, right_text,
		       match_mode, weight, hits, enabled, created_by::text, created_at, updated_at
		FROM asr_glossary_terms
		WHERE org_id = $1::uuid
		  AND ($2::uuid IS NULL OR space_id IS NULL OR space_id = $2::uuid)
		  AND ($3 = '' OR kind = $3)
		ORDER BY weight DESC, hits DESC, updated_at DESC
	`, orgID, spaceArg, kind)
	if err != nil {
		return nil, fmt.Errorf("meetings: list glossary terms: %w", err)
	}
	defer rows.Close()

	out := make([]GlossaryTerm, 0)
	for rows.Next() {
		var g GlossaryTerm
		var spPtr, cbPtr *string
		if err := rows.Scan(
			&g.ID, &g.OrgID, &spPtr, &g.Kind, &g.Term, &g.WrongPattern, &g.RightText,
			&g.MatchMode, &g.Weight, &g.Hits, &g.Enabled, &cbPtr, &g.CreatedAt, &g.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if spPtr != nil {
			g.SpaceID = *spPtr
		}
		if cbPtr != nil {
			g.CreatedBy = *cbPtr
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// CreateGlossaryTerm adds a hotword or correction rule into `asr_glossary_terms`.
func (s *Service) CreateGlossaryTerm(ctx context.Context, in CreateGlossaryTermInput) (*GlossaryTerm, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, in.OrgID)
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind == "" {
		if strings.TrimSpace(in.WrongPattern) != "" && strings.TrimSpace(in.RightText) != "" {
			kind = GlossaryKindCorrection
		} else {
			kind = GlossaryKindHotword
		}
	}
	if kind != GlossaryKindHotword && kind != GlossaryKindCorrection {
		return nil, fmt.Errorf("%w: kind must be hotword|correction, got %q", ErrInvalidInput, kind)
	}

	term := strings.TrimSpace(in.Term)
	wrong := strings.TrimSpace(in.WrongPattern)
	right := strings.TrimSpace(in.RightText)
	if kind == GlossaryKindHotword {
		if term == "" {
			term = right
		}
		if term == "" {
			return nil, fmt.Errorf("%w: term is required for hotword", ErrInvalidInput)
		}
	} else {
		if wrong == "" || right == "" {
			return nil, fmt.Errorf("%w: wrong_pattern and right_text are required for correction", ErrInvalidInput)
		}
		if term == "" {
			term = right
		}
	}

	matchMode := strings.ToLower(strings.TrimSpace(in.MatchMode))
	if matchMode == "" {
		matchMode = GlossaryModeLiteral
	}
	if matchMode != GlossaryModeLiteral && matchMode != GlossaryModeIgnoreCase && matchMode != GlossaryModeRegex {
		return nil, fmt.Errorf("%w: invalid match_mode %q", ErrInvalidInput, matchMode)
	}
	if matchMode == GlossaryModeRegex {
		if len(wrong) > 256 {
			return nil, fmt.Errorf("%w: regex wrong_pattern exceeds 256 bytes", ErrInvalidInput)
		}
		if _, err := regexp.Compile(wrong); err != nil {
			return nil, fmt.Errorf("%w: invalid regex wrong_pattern: %v", ErrInvalidInput, err)
		}
	}
	weight := in.Weight
	if weight <= 0 {
		weight = 1.0
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var spaceArg, createdByArg any
	if sid := strings.TrimSpace(in.SpaceID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, sid)
		}
		spaceArg = sid
	}
	if cb := strings.TrimSpace(in.CreatedBy); cb != "" {
		if _, err := uuid.Parse(cb); err == nil {
			createdByArg = cb
		}
	}

	now := time.Now().UTC()
	var g GlossaryTerm
	var spPtr, cbPtr *string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO asr_glossary_terms (
			org_id, space_id, kind, term, wrong_pattern, right_text,
			match_mode, weight, hits, enabled, created_by, created_at, updated_at
		)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, 0, $9, $10::uuid, $11, $11)
		RETURNING id::text, org_id::text, space_id::text, kind, term, wrong_pattern, right_text,
		          match_mode, weight, hits, enabled, created_by::text, created_at, updated_at
	`, orgID, spaceArg, kind, term, wrong, right, matchMode, weight, enabled, createdByArg, now).Scan(
		&g.ID, &g.OrgID, &spPtr, &g.Kind, &g.Term, &g.WrongPattern, &g.RightText,
		&g.MatchMode, &g.Weight, &g.Hits, &g.Enabled, &cbPtr, &g.CreatedAt, &g.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: create glossary term: %w", err)
	}
	if spPtr != nil {
		g.SpaceID = *spPtr
	}
	if cbPtr != nil {
		g.CreatedBy = *cbPtr
	}
	return &g, nil
}

// ListEvolutionCandidates returns evolution candidates for an organization.
func (s *Service) ListEvolutionCandidates(ctx context.Context, orgID, status string) ([]EvolutionCandidate, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	status = strings.ToLower(strings.TrimSpace(status))
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, meeting_id::text,
		       wrong_text, right_text, occurrences, pinyin_match, pinyin_near,
		       status, reviewed_by::text, created_at, updated_at
		FROM asr_evolution_candidates
		WHERE org_id = $1::uuid
		  AND ($2 = '' OR status = $2)
		ORDER BY updated_at DESC, id DESC
		LIMIT 200
	`, orgID, status)
	if err != nil {
		return nil, fmt.Errorf("meetings: list evolution candidates: %w", err)
	}
	defer rows.Close()

	out := make([]EvolutionCandidate, 0)
	for rows.Next() {
		var c EvolutionCandidate
		var spPtr, mPtr, rbPtr *string
		if err := rows.Scan(
			&c.ID, &c.OrgID, &spPtr, &mPtr,
			&c.WrongText, &c.RightText, &c.Occurrences, &c.PinyinMatch, &c.PinyinNear,
			&c.Status, &rbPtr, &c.CreatedAt, &c.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if spPtr != nil {
			c.SpaceID = *spPtr
		}
		if mPtr != nil {
			c.MeetingID = *mPtr
		}
		if rbPtr != nil {
			c.ReviewedBy = *rbPtr
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ApplyEvolutionCandidates approves (or rejects) evolution candidates into `asr_glossary_terms`,
// optionally extracting candidates from raw_text vs edited_text via 0-GPU `asr.evolve_diff`.
func (s *Service) ApplyEvolutionCandidates(ctx context.Context, in ApplyEvolutionInput) (*ApplyEvolutionResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, in.OrgID)
	}

	var reviewedByArg any
	if uid := strings.TrimSpace(in.ActorUserID); uid != "" {
		if _, err := uuid.Parse(uid); err == nil {
			reviewedByArg = uid
		}
	}

	res := &ApplyEvolutionResult{
		Terms: make([]GlossaryTerm, 0),
	}

	// Optional: run 0-GPU `asr.evolve_diff` when raw_text & edited_text are supplied,
	// falling back to built-in pure-Go deterministic diff extraction when no plugin is online.
	pairs := append([]ApplyEvolutionPair(nil), in.Pairs...)
	if strings.TrimSpace(in.RawText) != "" && strings.TrimSpace(in.EditedText) != "" {
		extractedFromPlugin := false
		if plugin := s.resolveASRPlugin(); plugin != nil {
			if _, ok := plugin.Available(ctx); ok {
				if diffRes, dErr := plugin.EvolveDiff(ctx, ASRPluginEvolveDiffRequest{
					RawText:    in.RawText,
					EditedText: in.EditedText,
				}); dErr == nil && diffRes != nil {
					extractedFromPlugin = true
					for _, dc := range diffRes.DiffCandidates {
						if strings.TrimSpace(dc.Wrong) != "" && strings.TrimSpace(dc.Right) != "" {
							pairs = append(pairs, ApplyEvolutionPair{
								WrongText: dc.Wrong,
								RightText: dc.Right,
								MatchMode: GlossaryModeLiteral,
							})
						}
					}
				}
			}
		}
		if !extractedFromPlugin {
			for _, dc := range ExtractDeterministicDiffCandidates(in.RawText, in.EditedText) {
				if strings.TrimSpace(dc.Wrong) != "" && strings.TrimSpace(dc.Right) != "" {
					pairs = append(pairs, ApplyEvolutionPair{
						WrongText: dc.Wrong,
						RightText: dc.Right,
						MatchMode: GlossaryModeLiteral,
					})
				}
			}
		}
	}

	now := time.Now().UTC()
	for _, cid := range in.CandidateIDs {
		cid = strings.TrimSpace(cid)
		if _, err := uuid.Parse(cid); err != nil {
			return nil, fmt.Errorf("%w: invalid candidate_id %q", ErrInvalidInput, cid)
		}
		var wrongText, rightText string
		var spPtr *string
		err := s.pool.QueryRow(ctx, `
			SELECT space_id::text, wrong_text, right_text
			FROM asr_evolution_candidates
			WHERE id = $1::uuid AND org_id = $2::uuid
		`, cid, orgID).Scan(&spPtr, &wrongText, &rightText)
		if err != nil {
			if err == pgx.ErrNoRows {
				return nil, fmt.Errorf("%w: evolution candidate %q", ErrNotFound, cid)
			}
			return nil, err
		}

		nextStatus := EvolutionStatusApplied
		if in.Reject {
			nextStatus = EvolutionStatusRejected
		}
		if _, err := s.pool.Exec(ctx, `
			UPDATE asr_evolution_candidates
			SET status = $3, reviewed_by = $4::uuid, updated_at = $5
			WHERE id = $1::uuid AND org_id = $2::uuid
		`, cid, orgID, nextStatus, reviewedByArg, now); err != nil {
			return nil, err
		}
		if in.Reject {
			res.RejectedCount++
			continue
		}
		spaceID := in.SpaceID
		if spaceID == "" && spPtr != nil {
			spaceID = *spPtr
		}
		term, err := s.CreateGlossaryTerm(ctx, CreateGlossaryTermInput{
			OrgID:        orgID,
			SpaceID:      spaceID,
			Kind:         GlossaryKindCorrection,
			Term:         rightText,
			WrongPattern: wrongText,
			RightText:    rightText,
			MatchMode:    GlossaryModeLiteral,
			Weight:       2.0,
			CreatedBy:    in.ActorUserID,
		})
		if err != nil {
			return nil, err
		}
		res.Terms = append(res.Terms, *term)
		res.AppliedCount++
	}

	for _, pair := range pairs {
		w := strings.TrimSpace(pair.WrongText)
		r := strings.TrimSpace(pair.RightText)
		if w == "" || r == "" || w == r {
			continue
		}
		term, err := s.CreateGlossaryTerm(ctx, CreateGlossaryTermInput{
			OrgID:        orgID,
			SpaceID:      in.SpaceID,
			Kind:         GlossaryKindCorrection,
			Term:         r,
			WrongPattern: w,
			RightText:    r,
			MatchMode:    firstNonEmpty(pair.MatchMode, GlossaryModeLiteral),
			Weight:       2.0,
			CreatedBy:    in.ActorUserID,
		})
		if err != nil {
			return nil, err
		}
		res.Terms = append(res.Terms, *term)
		res.AppliedCount++
	}

	if res.AppliedCount > 0 || res.RejectedCount > 0 {
		s.recordAudit(ctx, contracts.AuditRecordInput{
			OrgID:      orgID,
			SpaceID:    in.SpaceID,
			ActorType:  "user",
			ActorID:    strings.TrimSpace(in.ActorUserID),
			Action:     "meetings.glossary.evolve_applied",
			TargetType: "asr_glossary",
			TargetID:   orgID,
			Detail: map[string]any{
				"applied_count":  res.AppliedCount,
				"rejected_count": res.RejectedCount,
			},
		})
	}
	return res, nil
}

// BuildASRContextForMeeting assembles the dynamic Top-24 hotwords, correction rules, Chinese entities,
// Calendar closed-set attendee priors, and policy-filtered voiceprint candidates for one meeting.
func (s *Service) BuildASRContextForMeeting(
	ctx context.Context,
	orgID, spaceID, spaceSlug, actorUserID, actorRole string,
	at time.Time,
	explicitHotwords []string,
	enableVoiceprint bool,
) (*ASRContextBundle, error) {
	bundle := &ASRContextBundle{
		Hotwords:        []string{},
		Corrections:     []ASRPluginCorrectionRule{},
		ChineseEntities: []string{},
		Voiceprints:     []ASRPluginVoiceprintCandidate{},
	}

	type scoredHW struct {
		term  string
		score float64
	}
	hwMap := make(map[string]float64)
	addHotword := func(raw string, score float64) {
		t := strings.TrimSpace(raw)
		if t == "" {
			return
		}
		if cur, ok := hwMap[t]; !ok || score > cur {
			hwMap[t] = score
		}
	}

	for _, hw := range explicitHotwords {
		addHotword(hw, 10.0)
	}

	// 1. Calendar closed-set attendee & meeting title prior via L2 read-only contract (zero cross-module import).
	attendeeNames := make(map[string]bool)
	if cal := s.resolveCalendarPrior(); cal != nil && orgID != "" && spaceID != "" {
		if at.IsZero() {
			at = time.Now().UTC()
		}
		if prior, err := cal.FindMeetingPrior(ctx, orgID, spaceID, at, 30*time.Minute); err == nil && prior != nil {
			bundle.CalendarPrior = prior
			if title := strings.TrimSpace(prior.Title); title != "" {
				addHotword(title, 9.0)
			}
			for _, att := range prior.Attendees {
				if dn := strings.TrimSpace(att.DisplayName); dn != "" {
					attendeeNames[strings.ToLower(dn)] = true
					addHotword(dn, 9.5)
				}
				if em := strings.TrimSpace(att.Email); em != "" {
					attendeeNames[strings.ToLower(em)] = true
					if localPart, _, found := strings.Cut(em, "@"); found && strings.TrimSpace(localPart) != "" {
						attendeeNames[strings.ToLower(strings.TrimSpace(localPart))] = true
					}
				}
			}
		}
	}

	// 2. Tenant / Space ASR glossary terms (hotwords + correction rules).
	if s.pool != nil && orgID != "" {
		if terms, err := s.ListGlossaryTerms(ctx, orgID, spaceID, ""); err == nil {
			entitySeen := make(map[string]struct{})
			for _, g := range terms {
				if !g.Enabled {
					continue
				}
				score := g.Weight + math.Min(5.0, float64(g.Hits)*0.25)
				if g.Kind == GlossaryKindHotword && g.Term != "" {
					addHotword(g.Term, score)
					if isAllHanMinLen(g.Term, 3) {
						if _, ok := entitySeen[g.Term]; !ok {
							entitySeen[g.Term] = struct{}{}
							bundle.ChineseEntities = append(bundle.ChineseEntities, g.Term)
						}
					}
				} else if g.Kind == GlossaryKindCorrection && g.WrongPattern != "" && g.RightText != "" {
					bundle.Corrections = append(bundle.Corrections, ASRPluginCorrectionRule{
						Wrong: g.WrongPattern,
						Right: g.RightText,
						Mode:  g.MatchMode,
					})
					addHotword(g.RightText, score+1.0)
					if isAllHanMinLen(g.RightText, 3) {
						if _, ok := entitySeen[g.RightText]; !ok {
							entitySeen[g.RightText] = struct{}{}
							bundle.ChineseEntities = append(bundle.ChineseEntities, g.RightText)
						}
					}
				}
			}
		}
	}

	// 3. Policy-filtered enterprise voiceprint candidates (tagged with Calendar closed-set `is_attendee`).
	if s.pool != nil && orgID != "" {
		pol, pErr := s.GetVoiceprintPolicy(ctx, orgID)
		if pErr == nil && pol.Policy != VoiceprintPolicyDisabled && (enableVoiceprint || pol.Policy == VoiceprintPolicyOrgOptIn || pol.Policy == VoiceprintPolicyPersonalOnly) {
			if vps, vErr := s.LoadVoiceprintsWithPrototypes(ctx, orgID, actorUserID, actorRole); vErr == nil {
				for _, vp := range vps {
					if len(vp.Centroid) == 0 {
						continue
					}
					isAtt := attendeeNames[strings.ToLower(strings.TrimSpace(vp.DisplayName))]
					for _, alias := range vp.Aliases {
						if attendeeNames[strings.ToLower(strings.TrimSpace(alias))] {
							isAtt = true
						}
						addHotword(alias, 6.0)
					}
					if isAtt {
						addHotword(vp.DisplayName, 9.5)
					} else {
						addHotword(vp.DisplayName, 6.5)
					}
					bundle.Voiceprints = append(bundle.Voiceprints, ASRPluginVoiceprintCandidate{
						ID:               vp.ID,
						Name:             vp.DisplayName,
						Role:             vp.Role,
						Aliases:          vp.Aliases,
						Centroid:         vp.Centroid,
						Prototypes:       vp.Prototypes,
						IsAttendee:       isAtt,
						EmbeddingModelID: vp.EmbeddingModelID,
					})
				}
			}
		}
	}

	// Strictly rank and cap hotwords at Top-24 (matching local-asr anti-hallucination ceiling).
	scored := make([]scoredHW, 0, len(hwMap))
	for t, sc := range hwMap {
		scored = append(scored, scoredHW{term: t, score: sc})
	}
	sort.Slice(scored, func(i, j int) bool {
		if scored[i].score != scored[j].score {
			return scored[i].score > scored[j].score
		}
		return scored[i].term < scored[j].term
	})
	if len(scored) > MaxDynamicHotwords {
		scored = scored[:MaxDynamicHotwords]
	}
	for _, item := range scored {
		bundle.Hotwords = append(bundle.Hotwords, item.term)
	}
	return bundle, nil
}

func isAllHanMinLen(s string, minRunes int) bool {
	count := 0
	for _, r := range s {
		if !unicode.Is(unicode.Han, r) {
			return false
		}
		count++
	}
	return count >= minRunes
}
