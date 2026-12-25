package meetings

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

// Supported tenant-level voiceprint governance policies (Decision 1A).
const (
	VoiceprintPolicyDisabled     = "disabled"
	VoiceprintPolicyPersonalOnly = "personal_only"
	VoiceprintPolicyOrgOptIn     = "org_opt_in"

	VoiceprintRoleMe      = "me"
	VoiceprintRoleContact = "contact"

	VoiceprintConsentEnroll = "explicit_enroll"
	VoiceprintConsentClaim  = "meeting_claim"

	MaxVoiceprintPrototypes   = 12
	DefaultVoiceprintEMAAlpha = 0.08
	MinVoiceprintVectorDim    = 16
	MaxVoiceprintVectorDim    = 1024
)

// ErrVoiceprintAccessDenied indicates the caller lacks permission to access or delete a voiceprint.
var ErrVoiceprintAccessDenied = errors.New("meetings: insufficient permission for voiceprint operation")

// VoiceprintPolicyState represents the tenant-level voiceprint governance switch.
type VoiceprintPolicyState struct {
	OrgID     string     `json:"org_id"`
	Policy    string     `json:"policy"` // disabled | personal_only | org_opt_in
	UpdatedBy string     `json:"updated_by,omitempty"`
	UpdatedAt *time.Time `json:"updated_at,omitempty"`
}

// SpeakerVoiceprint represents a governed speaker voiceprint profile stored in PG17.
type SpeakerVoiceprint struct {
	ID               string    `json:"id"`
	OrgID            string    `json:"org_id"`
	OwnerUserID      string    `json:"owner_user_id,omitempty"`
	LinkedUserID     string    `json:"linked_user_id,omitempty"`
	DisplayName      string    `json:"display_name"`
	Role             string    `json:"role"` // me | contact
	Aliases          []string  `json:"aliases"`
	EmbeddingModelID string    `json:"embedding_model_id"`
	CentroidDim      int       `json:"centroid_dim"`
	PrototypeCount   int       `json:"prototype_count"`
	AutoUpdate       bool      `json:"auto_update"`
	ConsentSource    string    `json:"consent_source"` // explicit_enroll | meeting_claim
	CreatedAt        time.Time `json:"created_at"`
	UpdatedAt        time.Time `json:"updated_at"`

	// Internal vectors omitted from public JSON responses to avoid leaking raw biometric embeddings.
	Centroid   []float32   `json:"-"`
	Prototypes [][]float32 `json:"-"`
}

// EnrollVoiceprintInput configures explicit speaker voiceprint enrollment.
type EnrollVoiceprintInput struct {
	OrgID            string
	ActorUserID      string
	ActorRole        string
	OwnerUserID      string
	LinkedUserID     string
	DisplayName      string
	Role             string
	Aliases          []string
	EmbeddingModelID string
	Embedding        []float32
	SourceTag        string
	AutoUpdate       *bool
	ConsentSource    string
	// Optional audio-based extraction via ext-local-asr (`asr.extract_voiceprint`).
	SpaceID     string
	SpaceSlug   string
	AudioFileID string
	StartSec    *float64
	EndSec      *float64
}

// ClaimSpeakerInput claims an anonymous/detected speaker in a meeting and optionally persists
// their centroid vector into the governed voiceprint library + triggers 0-GPU asr.reprocess.
type ClaimSpeakerInput struct {
	MeetingID      string
	SpeakerID      string
	DisplayName    string
	Role           string
	Aliases        []string
	LinkedUserID   string
	SaveVoiceprint bool
	SourceTag      string
	Embedding      []float32
	ActorUserID    string
	ActorRole      string
}

// ClaimSpeakerResult returns the refreshed meeting and optional enrolled/updated voiceprint.
type ClaimSpeakerResult struct {
	Meeting              *Meeting           `json:"meeting"`
	Voiceprint           *SpeakerVoiceprint `json:"voiceprint,omitempty"`
	ReprocessedViaPlugin bool               `json:"reprocessed_via_plugin"`
	ElapsedMS            int64              `json:"elapsed_ms"`
}

func isValidVoiceprintPolicy(p string) bool {
	switch p {
	case VoiceprintPolicyDisabled, VoiceprintPolicyPersonalOnly, VoiceprintPolicyOrgOptIn:
		return true
	default:
		return false
	}
}

func isAdminRole(role string) bool {
	r := strings.ToLower(strings.TrimSpace(role))
	return r == "owner" || r == "admin"
}

// GetVoiceprintPolicy returns the tenant's voiceprint governance policy.
// Defaults conservatively to `disabled` (Decision 1A) when unset or when pool is nil.
func (s *Service) GetVoiceprintPolicy(ctx context.Context, orgID string) (VoiceprintPolicyState, error) {
	orgID = strings.TrimSpace(orgID)
	def := VoiceprintPolicyState{
		OrgID:  orgID,
		Policy: VoiceprintPolicyDisabled,
	}
	if s == nil || s.pool == nil || orgID == "" {
		return def, nil
	}
	if _, err := uuid.Parse(orgID); err != nil {
		return def, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	var policy string
	var updatedBy *string
	var updatedAt time.Time
	err := s.pool.QueryRow(ctx, `
		SELECT policy, updated_by::text, updated_at
		FROM org_voiceprint_policies
		WHERE org_id = $1::uuid
	`, orgID).Scan(&policy, &updatedBy, &updatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return def, nil
		}
		return def, fmt.Errorf("meetings: get voiceprint policy: %w", err)
	}
	st := VoiceprintPolicyState{
		OrgID:     orgID,
		Policy:    policy,
		UpdatedAt: &updatedAt,
	}
	if updatedBy != nil {
		st.UpdatedBy = *updatedBy
	}
	return st, nil
}

// SetVoiceprintPolicy updates the tenant's voiceprint governance policy and records an immutable audit_logs entry.
func (s *Service) SetVoiceprintPolicy(ctx context.Context, orgID, policy, actorUserID string) (VoiceprintPolicyState, error) {
	if s == nil || s.pool == nil {
		return VoiceprintPolicyState{}, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return VoiceprintPolicyState{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	policy = strings.ToLower(strings.TrimSpace(policy))
	if !isValidVoiceprintPolicy(policy) {
		return VoiceprintPolicyState{}, fmt.Errorf("%w: voiceprint_policy must be disabled|personal_only|org_opt_in, got %q", ErrInvalidInput, policy)
	}
	prev, err := s.GetVoiceprintPolicy(ctx, orgID)
	if err != nil {
		return VoiceprintPolicyState{}, err
	}

	var updatedByArg any
	if uid := strings.TrimSpace(actorUserID); uid != "" {
		if _, pErr := uuid.Parse(uid); pErr == nil {
			updatedByArg = uid
		}
	}
	now := time.Now().UTC()
	var savedPolicy string
	var savedBy *string
	var savedAt time.Time
	err = s.pool.QueryRow(ctx, `
		INSERT INTO org_voiceprint_policies (org_id, policy, updated_by, updated_at)
		VALUES ($1::uuid, $2, $3::uuid, $4)
		ON CONFLICT (org_id) DO UPDATE SET
			policy = EXCLUDED.policy,
			updated_by = EXCLUDED.updated_by,
			updated_at = EXCLUDED.updated_at
		RETURNING policy, updated_by::text, updated_at
	`, orgID, policy, updatedByArg, now).Scan(&savedPolicy, &savedBy, &savedAt)
	if err != nil {
		return VoiceprintPolicyState{}, fmt.Errorf("meetings: update voiceprint policy: %w", err)
	}
	state := VoiceprintPolicyState{
		OrgID:     orgID,
		Policy:    savedPolicy,
		UpdatedAt: &savedAt,
	}
	if savedBy != nil {
		state.UpdatedBy = *savedBy
	}

	s.recordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      orgID,
		ActorType:  "user",
		ActorID:    strings.TrimSpace(actorUserID),
		Action:     "meetings.voiceprint_policy.updated",
		TargetType: "org_voiceprint_policy",
		TargetID:   orgID,
		Detail: map[string]any{
			"previous_policy": prev.Policy,
			"new_policy":      savedPolicy,
		},
	})
	return state, nil
}

// CheckVoiceprintPolicyAllowed enforces tenant voiceprint_policy before biometric writes or cross-meeting matching.
func (s *Service) CheckVoiceprintPolicyAllowed(ctx context.Context, orgID, spaceSlug, actorUserID string) (string, error) {
	st, err := s.GetVoiceprintPolicy(ctx, orgID)
	if err != nil {
		return "", err
	}
	switch st.Policy {
	case VoiceprintPolicyDisabled, "":
		return st.Policy, ErrVoiceprintForbidden
	case VoiceprintPolicyPersonalOnly:
		if strings.TrimSpace(actorUserID) == "" {
			return st.Policy, ErrVoiceprintForbidden
		}
		return st.Policy, nil
	case VoiceprintPolicyOrgOptIn:
		return st.Policy, nil
	default:
		return VoiceprintPolicyDisabled, ErrVoiceprintForbidden
	}
}

// ListVoiceprints lists voiceprint profiles visible to the caller under the org's voiceprint_policy.
func (s *Service) ListVoiceprints(ctx context.Context, orgID, actorUserID, actorRole string) ([]SpeakerVoiceprint, string, error) {
	if s == nil || s.pool == nil {
		return nil, VoiceprintPolicyDisabled, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, VoiceprintPolicyDisabled, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	st, err := s.GetVoiceprintPolicy(ctx, orgID)
	if err != nil {
		return nil, VoiceprintPolicyDisabled, err
	}
	if st.Policy == VoiceprintPolicyDisabled {
		return []SpeakerVoiceprint{}, st.Policy, nil
	}

	var rows pgx.Rows
	if st.Policy == VoiceprintPolicyPersonalOnly && !isAdminRole(actorRole) {
		uid := strings.TrimSpace(actorUserID)
		if _, uErr := uuid.Parse(uid); uErr != nil {
			return []SpeakerVoiceprint{}, st.Policy, nil
		}
		rows, err = s.pool.Query(ctx, `
			SELECT sv.id::text, sv.org_id::text, sv.owner_user_id::text, sv.linked_user_id::text,
			       sv.display_name, sv.role, sv.aliases, sv.embedding_model_id, sv.centroid_vec,
			       sv.auto_update, sv.consent_source, sv.created_at, sv.updated_at,
			       (SELECT COUNT(*)::int FROM voiceprint_prototypes vp WHERE vp.voiceprint_id = sv.id) AS proto_count
			FROM speaker_voiceprints sv
			WHERE sv.org_id = $1::uuid AND sv.owner_user_id = $2::uuid
			ORDER BY sv.updated_at DESC, sv.id DESC
		`, orgID, uid)
	} else if st.Policy == VoiceprintPolicyPersonalOnly {
		uid := strings.TrimSpace(actorUserID)
		if _, uErr := uuid.Parse(uid); uErr != nil {
			return []SpeakerVoiceprint{}, st.Policy, nil
		}
		rows, err = s.pool.Query(ctx, `
			SELECT sv.id::text, sv.org_id::text, sv.owner_user_id::text, sv.linked_user_id::text,
			       sv.display_name, sv.role, sv.aliases, sv.embedding_model_id, sv.centroid_vec,
			       sv.auto_update, sv.consent_source, sv.created_at, sv.updated_at,
			       (SELECT COUNT(*)::int FROM voiceprint_prototypes vp WHERE vp.voiceprint_id = sv.id) AS proto_count
			FROM speaker_voiceprints sv
			WHERE sv.org_id = $1::uuid AND sv.owner_user_id = $2::uuid
			ORDER BY sv.updated_at DESC, sv.id DESC
		`, orgID, uid)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT sv.id::text, sv.org_id::text, sv.owner_user_id::text, sv.linked_user_id::text,
			       sv.display_name, sv.role, sv.aliases, sv.embedding_model_id, sv.centroid_vec,
			       sv.auto_update, sv.consent_source, sv.created_at, sv.updated_at,
			       (SELECT COUNT(*)::int FROM voiceprint_prototypes vp WHERE vp.voiceprint_id = sv.id) AS proto_count
			FROM speaker_voiceprints sv
			WHERE sv.org_id = $1::uuid
			ORDER BY sv.updated_at DESC, sv.id DESC
		`, orgID)
	}
	if err != nil {
		return nil, st.Policy, fmt.Errorf("meetings: list voiceprints: %w", err)
	}
	defer rows.Close()

	out := make([]SpeakerVoiceprint, 0)
	for rows.Next() {
		vp, scanErr := scanVoiceprintRow(rows)
		if scanErr != nil {
			return nil, st.Policy, scanErr
		}
		out = append(out, vp)
	}
	if err := rows.Err(); err != nil {
		return nil, st.Policy, err
	}
	return out, st.Policy, nil
}

// LoadVoiceprintsWithPrototypes loads policy-scoped voiceprints including up to 12 cross-environment prototypes.
func (s *Service) LoadVoiceprintsWithPrototypes(ctx context.Context, orgID, actorUserID, actorRole string) ([]SpeakerVoiceprint, error) {
	items, policy, err := s.ListVoiceprints(ctx, orgID, actorUserID, actorRole)
	if err != nil || policy == VoiceprintPolicyDisabled || len(items) == 0 {
		return items, err
	}
	ids := make([]string, len(items))
	byID := make(map[string]int, len(items))
	for i := range items {
		ids[i] = items[i].ID
		byID[items[i].ID] = i
	}
	rows, err := s.pool.Query(ctx, `
		SELECT voiceprint_id::text, proto_vec
		FROM voiceprint_prototypes
		WHERE org_id = $1::uuid AND voiceprint_id = ANY($2::uuid[])
		ORDER BY created_at ASC
	`, orgID, ids)
	if err != nil {
		return nil, fmt.Errorf("meetings: load voiceprint prototypes: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var vpID string
		var raw []byte
		if scanErr := rows.Scan(&vpID, &raw); scanErr != nil {
			return nil, scanErr
		}
		if idx, ok := byID[vpID]; ok {
			vec := decodeFloat32Vec(raw)
			if len(vec) > 0 && len(items[idx].Prototypes) < MaxVoiceprintPrototypes {
				items[idx].Prototypes = append(items[idx].Prototypes, vec)
			}
		}
	}
	return items, rows.Err()
}

// EnrollVoiceprint explicitly enrolls a speaker voiceprint (either via direct embedding_192d
// or by extracting from an uploaded audio file via ext-local-asr `asr.extract_voiceprint`).
func (s *Service) EnrollVoiceprint(ctx context.Context, in EnrollVoiceprintInput) (*SpeakerVoiceprint, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, in.OrgID)
	}
	policy, err := s.CheckVoiceprintPolicyAllowed(ctx, orgID, in.SpaceSlug, in.ActorUserID)
	if err != nil {
		return nil, err
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		return nil, fmt.Errorf("%w: display_name is required", ErrInvalidInput)
	}
	role := strings.ToLower(strings.TrimSpace(in.Role))
	if role == "" {
		role = VoiceprintRoleContact
	}
	if role != VoiceprintRoleMe && role != VoiceprintRoleContact {
		return nil, fmt.Errorf("%w: role must be me|contact, got %q", ErrInvalidInput, in.Role)
	}
	consentSource := strings.TrimSpace(in.ConsentSource)
	if consentSource == "" {
		consentSource = VoiceprintConsentEnroll
	}
	if consentSource != VoiceprintConsentEnroll && consentSource != VoiceprintConsentClaim {
		return nil, fmt.Errorf("%w: unsupported consent_source %q", ErrInvalidInput, consentSource)
	}

	modelID := strings.TrimSpace(in.EmbeddingModelID)
	if modelID == "" {
		modelID = DefaultEmbeddingModelID
	}

	vec := in.Embedding
	if len(vec) == 0 && strings.TrimSpace(in.AudioFileID) != "" {
		extracted, extractedModel, exErr := s.extractVoiceprintViaPlugin(ctx, orgID, in.SpaceID, in.SpaceSlug, in.AudioFileID, in.ActorUserID, in.ActorRole, in.StartSec, in.EndSec)
		if exErr != nil {
			return nil, exErr
		}
		vec = extracted
		if extractedModel != "" {
			modelID = extractedModel
		}
	}
	if len(vec) < MinVoiceprintVectorDim || len(vec) > MaxVoiceprintVectorDim {
		return nil, fmt.Errorf("%w: embedding dimension %d out of range [%d,%d]", ErrInvalidInput, len(vec), MinVoiceprintVectorDim, MaxVoiceprintVectorDim)
	}
	vec = l2Normalize(vec)

	ownerUserID := strings.TrimSpace(in.OwnerUserID)
	if policy == VoiceprintPolicyPersonalOnly {
		ownerUserID = strings.TrimSpace(in.ActorUserID)
	} else if ownerUserID == "" && strings.TrimSpace(in.ActorUserID) != "" {
		ownerUserID = strings.TrimSpace(in.ActorUserID)
	}
	var ownerArg, linkedArg any
	if ownerUserID != "" {
		if _, pErr := uuid.Parse(ownerUserID); pErr != nil {
			return nil, fmt.Errorf("%w: invalid owner_user_id %q", ErrInvalidInput, ownerUserID)
		}
		ownerArg = ownerUserID
	}
	if lid := strings.TrimSpace(in.LinkedUserID); lid != "" {
		if _, pErr := uuid.Parse(lid); pErr != nil {
			return nil, fmt.Errorf("%w: invalid linked_user_id %q", ErrInvalidInput, lid)
		}
		linkedArg = lid
	}

	aliases := normalizeUniqueStrings(in.Aliases)
	aliasesJSON, _ := json.Marshal(aliases)
	autoUpdate := true
	if in.AutoUpdate != nil {
		autoUpdate = *in.AutoUpdate
	}
	encodedVec := encodeFloat32Vec(vec)
	now := time.Now().UTC()

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, fmt.Errorf("meetings: begin enroll voiceprint tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var vp SpeakerVoiceprint
	var ownerPtr, linkedPtr *string
	var rawAliases, rawCentroid []byte
	err = tx.QueryRow(ctx, `
		INSERT INTO speaker_voiceprints (
			org_id, owner_user_id, linked_user_id, display_name, role,
			aliases, embedding_model_id, centroid_vec, auto_update, consent_source,
			created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6::jsonb, $7, $8, $9, $10,
			$11, $11
		)
		RETURNING id::text, org_id::text, owner_user_id::text, linked_user_id::text,
		          display_name, role, aliases, embedding_model_id, centroid_vec,
		          auto_update, consent_source, created_at, updated_at
	`, orgID, ownerArg, linkedArg, displayName, role, string(aliasesJSON), modelID, encodedVec, autoUpdate, consentSource, now).Scan(
		&vp.ID, &vp.OrgID, &ownerPtr, &linkedPtr,
		&vp.DisplayName, &vp.Role, &rawAliases, &vp.EmbeddingModelID, &rawCentroid,
		&vp.AutoUpdate, &vp.ConsentSource, &vp.CreatedAt, &vp.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert speaker_voiceprint: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO voiceprint_prototypes (voiceprint_id, org_id, source_tag, proto_vec, created_at)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5)
	`, vp.ID, orgID, strings.TrimSpace(in.SourceTag), encodedVec, now); err != nil {
		return nil, fmt.Errorf("meetings: insert initial voiceprint prototype: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("meetings: commit enroll voiceprint tx: %w", err)
	}

	if ownerPtr != nil {
		vp.OwnerUserID = *ownerPtr
	}
	if linkedPtr != nil {
		vp.LinkedUserID = *linkedPtr
	}
	_ = json.Unmarshal(rawAliases, &vp.Aliases)
	if vp.Aliases == nil {
		vp.Aliases = []string{}
	}
	vp.Centroid = decodeFloat32Vec(rawCentroid)
	vp.CentroidDim = len(vp.Centroid)
	vp.PrototypeCount = 1
	vp.Prototypes = [][]float32{vp.Centroid}

	s.recordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      orgID,
		SpaceID:    in.SpaceID,
		ActorType:  "user",
		ActorID:    strings.TrimSpace(in.ActorUserID),
		Action:     "meetings.voiceprint.enrolled",
		TargetType: "speaker_voiceprint",
		TargetID:   vp.ID,
		Detail: map[string]any{
			"display_name":       vp.DisplayName,
			"role":               vp.Role,
			"consent_source":     vp.ConsentSource,
			"embedding_model_id": vp.EmbeddingModelID,
			"policy":             policy,
		},
	})
	return &vp, nil
}

// AddVoiceprintPrototype appends a new cross-environment prototype to an existing voiceprint,
// enforcing the <= 12 prototype ceiling with redundancy pruning and EMA centroid smoothing.
func (s *Service) AddVoiceprintPrototype(ctx context.Context, orgID, voiceprintID, sourceTag string, newVec []float32, emaAlpha float64) (*SpeakerVoiceprint, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(voiceprintID)); err != nil {
		return nil, fmt.Errorf("%w: invalid voiceprint_id %q", ErrInvalidInput, voiceprintID)
	}
	if len(newVec) < MinVoiceprintVectorDim || len(newVec) > MaxVoiceprintVectorDim {
		return nil, fmt.Errorf("%w: invalid prototype vector dim %d", ErrInvalidInput, len(newVec))
	}
	normVec := l2Normalize(newVec)
	if emaAlpha <= 0 || emaAlpha >= 1 {
		emaAlpha = DefaultVoiceprintEMAAlpha
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var curCentroidRaw []byte
	var autoUpdate bool
	err = tx.QueryRow(ctx, `
		SELECT centroid_vec, auto_update
		FROM speaker_voiceprints
		WHERE id = $1::uuid AND org_id = $2::uuid
		FOR UPDATE
	`, voiceprintID, orgID).Scan(&curCentroidRaw, &autoUpdate)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: voiceprint %q", ErrNotFound, voiceprintID)
		}
		return nil, err
	}

	type protoRow struct {
		id  string
		vec []float32
	}
	rows, err := tx.Query(ctx, `
		SELECT id::text, proto_vec
		FROM voiceprint_prototypes
		WHERE voiceprint_id = $1::uuid AND org_id = $2::uuid
		ORDER BY created_at ASC, id ASC
	`, voiceprintID, orgID)
	if err != nil {
		return nil, err
	}
	var existing []protoRow
	for rows.Next() {
		var r protoRow
		var raw []byte
		if scanErr := rows.Scan(&r.id, &raw); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		r.vec = decodeFloat32Vec(raw)
		existing = append(existing, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	var newID string
	if err := tx.QueryRow(ctx, `
		INSERT INTO voiceprint_prototypes (voiceprint_id, org_id, source_tag, proto_vec, created_at)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5)
		RETURNING id::text
	`, voiceprintID, orgID, strings.TrimSpace(sourceTag), encodeFloat32Vec(normVec), now).Scan(&newID); err != nil {
		return nil, err
	}
	existing = append(existing, protoRow{id: newID, vec: normVec})

	// Enforce MAX_PROTOTYPES = 12 by pruning the older item of the most redundant pair (highest cosine similarity).
	for len(existing) > MaxVoiceprintPrototypes {
		dropIdx := findMostRedundantOlderIndex(existingToVecs(existing))
		dropID := existing[dropIdx].id
		if _, err := tx.Exec(ctx, `DELETE FROM voiceprint_prototypes WHERE id = $1::uuid`, dropID); err != nil {
			return nil, err
		}
		existing = append(existing[:dropIdx], existing[dropIdx+1:]...)
	}

	curCentroid := decodeFloat32Vec(curCentroidRaw)
	updatedCentroid := curCentroid
	if autoUpdate || len(curCentroid) != len(normVec) {
		updatedCentroid = emaUpdateCentroid(curCentroid, normVec, emaAlpha)
	}

	var vp SpeakerVoiceprint
	var ownerPtr, linkedPtr *string
	var rawAliases, rawCentroid []byte
	err = tx.QueryRow(ctx, `
		UPDATE speaker_voiceprints
		SET centroid_vec = $3, updated_at = $4
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, owner_user_id::text, linked_user_id::text,
		          display_name, role, aliases, embedding_model_id, centroid_vec,
		          auto_update, consent_source, created_at, updated_at
	`, voiceprintID, orgID, encodeFloat32Vec(updatedCentroid), now).Scan(
		&vp.ID, &vp.OrgID, &ownerPtr, &linkedPtr,
		&vp.DisplayName, &vp.Role, &rawAliases, &vp.EmbeddingModelID, &rawCentroid,
		&vp.AutoUpdate, &vp.ConsentSource, &vp.CreatedAt, &vp.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	if ownerPtr != nil {
		vp.OwnerUserID = *ownerPtr
	}
	if linkedPtr != nil {
		vp.LinkedUserID = *linkedPtr
	}
	_ = json.Unmarshal(rawAliases, &vp.Aliases)
	if vp.Aliases == nil {
		vp.Aliases = []string{}
	}
	vp.Centroid = decodeFloat32Vec(rawCentroid)
	vp.CentroidDim = len(vp.Centroid)
	vp.PrototypeCount = len(existing)
	return &vp, nil
}

// DeleteVoiceprint enforces Right to Erasure: physically hard-deletes the speaker voiceprint
// and all associated prototypes inside a transaction and writes an immutable audit_logs record.
func (s *Service) DeleteVoiceprint(ctx context.Context, orgID, voiceprintID, actorUserID, actorRole string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	voiceprintID = strings.TrimSpace(voiceprintID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if _, err := uuid.Parse(voiceprintID); err != nil {
		return fmt.Errorf("%w: invalid voiceprint id %q", ErrInvalidInput, voiceprintID)
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("meetings: begin delete voiceprint tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var ownerPtr *string
	var displayName string
	err = tx.QueryRow(ctx, `
		SELECT owner_user_id::text, display_name
		FROM speaker_voiceprints
		WHERE id = $1::uuid AND org_id = $2::uuid
		FOR UPDATE
	`, voiceprintID, orgID).Scan(&ownerPtr, &displayName)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%w: voiceprint %q", ErrNotFound, voiceprintID)
		}
		return fmt.Errorf("meetings: lookup voiceprint for delete: %w", err)
	}

	ownerID := ""
	if ownerPtr != nil {
		ownerID = *ownerPtr
	}
	if !isAdminRole(actorRole) && (strings.TrimSpace(actorUserID) == "" || ownerID != strings.TrimSpace(actorUserID)) {
		return ErrVoiceprintAccessDenied
	}

	var protoDeleted int64
	if tag, err := tx.Exec(ctx, `DELETE FROM voiceprint_prototypes WHERE voiceprint_id = $1::uuid AND org_id = $2::uuid`, voiceprintID, orgID); err != nil {
		return fmt.Errorf("meetings: hard-delete voiceprint prototypes: %w", err)
	} else {
		protoDeleted = tag.RowsAffected()
	}
	if _, err := tx.Exec(ctx, `DELETE FROM speaker_voiceprints WHERE id = $1::uuid AND org_id = $2::uuid`, voiceprintID, orgID); err != nil {
		return fmt.Errorf("meetings: hard-delete speaker voiceprint: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("meetings: commit delete voiceprint tx: %w", err)
	}

	s.recordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      orgID,
		ActorType:  "user",
		ActorID:    strings.TrimSpace(actorUserID),
		Action:     "meetings.voiceprint.deleted",
		TargetType: "speaker_voiceprint",
		TargetID:   voiceprintID,
		Detail: map[string]any{
			"display_name":       displayName,
			"prototypes_deleted": protoDeleted,
			"physical_hard_del":  true,
		},
	})
	return nil
}

// ClaimSpeaker claims a detected speaker label in a meeting, optionally enrolls/updates their
// voiceprint (subject to voiceprint_policy), and invokes 0-GPU `asr.reprocess` (when connected)
// to immediately refresh transcript segments, markdown, speaker matches, and search_tokens.
func (s *Service) ClaimSpeaker(ctx context.Context, in ClaimSpeakerInput) (*ClaimSpeakerResult, error) {
	started := time.Now()
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	speakerID := strings.TrimSpace(in.SpeakerID)
	displayName := strings.TrimSpace(in.DisplayName)
	if speakerID == "" || displayName == "" {
		return nil, fmt.Errorf("%w: speaker_id and display_name are required", ErrInvalidInput)
	}

	m, err := s.GetMeeting(ctx, in.MeetingID)
	if err != nil {
		return nil, err
	}

	var savedVP *SpeakerVoiceprint
	if in.SaveVoiceprint {
		policy, pErr := s.CheckVoiceprintPolicyAllowed(ctx, m.OrgID, m.SpaceSlug, in.ActorUserID)
		if pErr != nil {
			return nil, pErr
		}
		vec := in.Embedding
		if len(vec) == 0 && len(m.SpeakerCentroids) > 0 {
			if c, ok := m.SpeakerCentroids[speakerID]; ok && len(c) > 0 {
				vec = c
			}
		}
		if len(vec) < MinVoiceprintVectorDim {
			return nil, fmt.Errorf("%w: no centroid vector cached for speaker %q (provide embedding or transcribe with voiceprint-capable ASR plugin)", ErrInvalidInput, speakerID)
		}
		existingVP, _ := s.findVoiceprintByDisplayName(ctx, m.OrgID, displayName, policy, in.ActorUserID)
		if existingVP != nil {
			sourceTag := strings.TrimSpace(in.SourceTag)
			if sourceTag == "" {
				sourceTag = "meeting:" + m.ID
			}
			savedVP, err = s.AddVoiceprintPrototype(ctx, m.OrgID, existingVP.ID, sourceTag, vec, DefaultVoiceprintEMAAlpha)
			if err != nil {
				return nil, err
			}
			s.recordAudit(ctx, contracts.AuditRecordInput{
				OrgID:      m.OrgID,
				SpaceID:    m.SpaceID,
				ActorType:  "user",
				ActorID:    strings.TrimSpace(in.ActorUserID),
				Action:     "meetings.voiceprint.claimed",
				TargetType: "speaker_voiceprint",
				TargetID:   savedVP.ID,
				Detail: map[string]any{
					"meeting_id":      m.ID,
					"speaker_id":      speakerID,
					"display_name":    displayName,
					"prototype_count": savedVP.PrototypeCount,
					"mode":            "prototype_appended",
				},
			})
		} else {
			sourceTag := strings.TrimSpace(in.SourceTag)
			if sourceTag == "" {
				sourceTag = "meeting:" + m.ID
			}
			savedVP, err = s.EnrollVoiceprint(ctx, EnrollVoiceprintInput{
				OrgID:         m.OrgID,
				ActorUserID:   in.ActorUserID,
				ActorRole:     in.ActorRole,
				LinkedUserID:  in.LinkedUserID,
				DisplayName:   displayName,
				Role:          in.Role,
				Aliases:       in.Aliases,
				Embedding:     vec,
				SourceTag:     sourceTag,
				ConsentSource: VoiceprintConsentClaim,
				SpaceID:       m.SpaceID,
				SpaceSlug:     m.SpaceSlug,
			})
			if err != nil {
				return nil, err
			}
		}
	}

	reprocessedViaPlugin := false
	var updatedSegments []TranscriptSegment
	updatedMatches := m.SpeakerMatches

	plugin := s.resolveASRPlugin()
	if plugin != nil {
		if _, ok := plugin.Available(ctx); ok {
			rawSegs := m.RawSegments
			if len(rawSegs) == 0 {
				rawSegs = transcriptSegmentsToPluginSegments(effectiveSegments(*m))
			}
			asrCtx, _ := s.BuildASRContextForMeeting(ctx, m.OrgID, m.SpaceID, m.SpaceSlug, in.ActorUserID, in.ActorRole, m.CreatedAt, nil, in.SaveVoiceprint)
			var vpCands []ASRPluginVoiceprintCandidate
			var corrRules []ASRPluginCorrectionRule
			var zhEntities []string
			if asrCtx != nil {
				vpCands = asrCtx.Voiceprints
				corrRules = asrCtx.Corrections
				zhEntities = asrCtx.ChineseEntities
			}
			reprocRes, rErr := plugin.Reprocess(ctx, ASRPluginReprocessRequest{
				RawSegments:          rawSegs,
				SpeakerCentroids:     m.SpeakerCentroids,
				Voiceprints:          vpCands,
				VoiceprintCandidates: vpCands,
				SpeakerOverrides:     map[string]string{speakerID: displayName},
				Corrections:          corrRules,
				CorrectionRules:      corrRules,
				ChineseEntities:      zhEntities,
			})
			if rErr == nil && reprocRes != nil && len(reprocRes.Segments) > 0 {
				updatedSegments = pluginSegmentsToTranscriptSegments(reprocRes.Segments)
				if len(reprocRes.SpeakerMatches) > 0 {
					updatedMatches = reprocRes.SpeakerMatches
				}
				reprocessedViaPlugin = true
			}
		}
	}

	if len(updatedSegments) == 0 {
		segs := effectiveSegments(*m)
		for i := range segs {
			curName := strings.TrimSpace(firstNonEmpty(segs[i].SpeakerName, segs[i].Speaker))
			if strings.EqualFold(segs[i].SpeakerID, speakerID) || strings.EqualFold(curName, speakerID) {
				segs[i].SpeakerName = displayName
				segs[i].Speaker = displayName
			}
		}
		updatedSegments = normalizeSegments(segs)
	}

	if updatedMatches == nil {
		updatedMatches = map[string]ASRPluginSpeakerMatch{}
	}
	vpID := ""
	if savedVP != nil {
		vpID = savedVP.ID
	}
	updatedMatches[speakerID] = ASRPluginSpeakerMatch{
		Status:       "confirmed",
		Matched:      true,
		VoiceprintID: vpID,
		Name:         displayName,
		Source:       "override",
	}

	actions := append([]ActionItem(nil), m.ActionItems...)
	for i := range actions {
		if strings.EqualFold(strings.TrimSpace(actions[i].Owner), speakerID) {
			actions[i].Owner = displayName
		}
	}

	updated, err := s.persistSegmentsAndMatchesReindex(ctx, m, updatedSegments, actions, updatedMatches)
	if err != nil {
		return nil, err
	}

	return &ClaimSpeakerResult{
		Meeting:              updated,
		Voiceprint:           savedVP,
		ReprocessedViaPlugin: reprocessedViaPlugin,
		ElapsedMS:            time.Since(started).Milliseconds(),
	}, nil
}

func (s *Service) findVoiceprintByDisplayName(ctx context.Context, orgID, displayName, policy, actorUserID string) (*SpeakerVoiceprint, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	var row pgx.Row
	if policy == VoiceprintPolicyPersonalOnly {
		row = s.pool.QueryRow(ctx, `
			SELECT sv.id::text, sv.org_id::text, sv.owner_user_id::text, sv.linked_user_id::text,
			       sv.display_name, sv.role, sv.aliases, sv.embedding_model_id, sv.centroid_vec,
			       sv.auto_update, sv.consent_source, sv.created_at, sv.updated_at,
			       (SELECT COUNT(*)::int FROM voiceprint_prototypes vp WHERE vp.voiceprint_id = sv.id) AS proto_count
			FROM speaker_voiceprints sv
			WHERE sv.org_id = $1::uuid AND sv.owner_user_id = $2::uuid AND LOWER(sv.display_name) = LOWER($3)
			LIMIT 1
		`, orgID, actorUserID, displayName)
	} else {
		row = s.pool.QueryRow(ctx, `
			SELECT sv.id::text, sv.org_id::text, sv.owner_user_id::text, sv.linked_user_id::text,
			       sv.display_name, sv.role, sv.aliases, sv.embedding_model_id, sv.centroid_vec,
			       sv.auto_update, sv.consent_source, sv.created_at, sv.updated_at,
			       (SELECT COUNT(*)::int FROM voiceprint_prototypes vp WHERE vp.voiceprint_id = sv.id) AS proto_count
			FROM speaker_voiceprints sv
			WHERE sv.org_id = $1::uuid AND LOWER(sv.display_name) = LOWER($2)
			LIMIT 1
		`, orgID, displayName)
	}
	vp, err := scanVoiceprintRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &vp, nil
}

func (s *Service) extractVoiceprintViaPlugin(ctx context.Context, orgID, spaceID, spaceSlug, audioFileID, actorUserID, actorRole string, startSec, endSec *float64) ([]float32, string, error) {
	plugin := s.resolveASRPlugin()
	if plugin == nil {
		return nil, "", fmt.Errorf("%w: no fdbase.asr/v1 plugin connected for audio voiceprint extraction", ErrASRNotConfigured)
	}
	pluginSlug, ok := plugin.Available(ctx)
	if !ok {
		return nil, "", fmt.Errorf("%w: ASR plugin is offline", ErrASRNotConfigured)
	}
	issuer := s.resolveTicketIssuer()
	if issuer == nil {
		return nil, "", fmt.Errorf("%w: scoped file ticket issuer not configured", ErrASRNotConfigured)
	}
	ticket, err := issuer.IssueScopedFileTicket(ctx, contracts.ScopedFileTicketRequest{
		OrgID:      orgID,
		SpaceID:    spaceID,
		SpaceSlug:  spaceSlug,
		FileID:     audioFileID,
		PluginID:   pluginSlug,
		UserID:     actorUserID,
		UserRole:   actorRole,
		Mode:       "read",
		TTLSeconds: contracts.DefaultScopedFileTicketTTLSeconds,
	})
	if err != nil {
		return nil, "", fmt.Errorf("meetings: issue ticket for voiceprint extraction: %w", err)
	}
	res, err := plugin.ExtractVoiceprint(ctx, ASRPluginExtractVoiceprintRequest{
		AudioTicketURL: ticket.StreamURL,
		StartSec:       startSec,
		EndSec:         endSec,
	})
	if err != nil {
		return nil, "", err
	}
	if res == nil || len(res.Embedding192D) == 0 {
		return nil, "", fmt.Errorf("%w: ASR plugin returned empty voiceprint embedding", ErrASRFailed)
	}
	return res.Embedding192D, strings.TrimSpace(res.EmbeddingModelID), nil
}

func scanVoiceprintRow(row rowScanner) (SpeakerVoiceprint, error) {
	var vp SpeakerVoiceprint
	var ownerPtr, linkedPtr *string
	var rawAliases, rawCentroid []byte
	if err := row.Scan(
		&vp.ID, &vp.OrgID, &ownerPtr, &linkedPtr,
		&vp.DisplayName, &vp.Role, &rawAliases, &vp.EmbeddingModelID, &rawCentroid,
		&vp.AutoUpdate, &vp.ConsentSource, &vp.CreatedAt, &vp.UpdatedAt, &vp.PrototypeCount,
	); err != nil {
		return SpeakerVoiceprint{}, err
	}
	if ownerPtr != nil {
		vp.OwnerUserID = *ownerPtr
	}
	if linkedPtr != nil {
		vp.LinkedUserID = *linkedPtr
	}
	_ = json.Unmarshal(rawAliases, &vp.Aliases)
	if vp.Aliases == nil {
		vp.Aliases = []string{}
	}
	vp.Centroid = decodeFloat32Vec(rawCentroid)
	vp.CentroidDim = len(vp.Centroid)
	return vp, nil
}

// --- Pure float32 vector & prototype math matching local-asr ---

func encodeFloat32Vec(vec []float32) []byte {
	buf := make([]byte, len(vec)*4)
	for i, v := range vec {
		binary.LittleEndian.PutUint32(buf[i*4:(i+1)*4], math.Float32bits(v))
	}
	return buf
}

func decodeFloat32Vec(raw []byte) []float32 {
	if len(raw) == 0 || len(raw)%4 != 0 {
		return nil
	}
	n := len(raw) / 4
	out := make([]float32, n)
	for i := 0; i < n; i++ {
		out[i] = math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4 : (i+1)*4]))
	}
	return out
}

func l2Normalize(vec []float32) []float32 {
	out := make([]float32, len(vec))
	var sum float64
	for _, v := range vec {
		f := float64(v)
		sum += f * f
	}
	norm := math.Sqrt(sum)
	if norm <= 1e-12 || math.IsNaN(norm) || math.IsInf(norm, 0) {
		copy(out, vec)
		return out
	}
	for i, v := range vec {
		out[i] = float32(float64(v) / norm)
	}
	return out
}

func cosineSimilarity(a, b []float32) float64 {
	if len(a) == 0 || len(a) != len(b) {
		return 0
	}
	var dot, na, nb float64
	for i := range a {
		fa, fb := float64(a[i]), float64(b[i])
		dot += fa * fb
		na += fa * fa
		nb += fb * fb
	}
	denom := math.Sqrt(na) * math.Sqrt(nb)
	if denom <= 1e-12 {
		return 0
	}
	return dot / denom
}

func emaUpdateCentroid(existing, incoming []float32, alpha float64) []float32 {
	if len(existing) == 0 || len(existing) != len(incoming) {
		return l2Normalize(incoming)
	}
	merged := make([]float32, len(existing))
	oneMinus := 1.0 - alpha
	for i := range existing {
		merged[i] = float32(oneMinus*float64(existing[i]) + alpha*float64(incoming[i]))
	}
	return l2Normalize(merged)
}

func findMostRedundantOlderIndex(vecs [][]float32) int {
	if len(vecs) <= 1 {
		return 0
	}
	bestSim := -2.0
	dropIdx := 0
	for i := 0; i < len(vecs); i++ {
		for j := i + 1; j < len(vecs); j++ {
			sim := cosineSimilarity(vecs[i], vecs[j])
			if sim > bestSim {
				bestSim = sim
				dropIdx = i // i < j, so i is older
			}
		}
	}
	return dropIdx
}

func existingToVecs[T interface{ ~struct{ id string; vec []float32 } }](items []T) [][]float32 {
	out := make([][]float32, len(items))
	for i, it := range items {
		v := struct {
			id  string
			vec []float32
		}(it)
		out[i] = v.vec
	}
	return out
}

func normalizeUniqueStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, raw := range in {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		k := strings.ToLower(s)
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, s)
	}
	return out
}
