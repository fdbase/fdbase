package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

const (
	// DSARRedactedMessageText replaces erased user message content per GDPR/CCPA Right to Erasure.
	DSARRedactedMessageText = "[erased per DSAR]"
	// DSARErasedDisplayName replaces the anonymized user display name.
	DSARErasedDisplayName = "Erased User"
	// DSARErasedUserStatus marks an erased user account so login and token validation immediately fail.
	DSARErasedUserStatus = "erased"

	dsarAuditExportLimit = 500
)

// DSARUserProfile represents the portable user profile with password_hash strictly excluded.
type DSARUserProfile struct {
	ID                 string    `json:"id"`
	OrgID              string    `json:"org_id"`
	DepartmentID       *string   `json:"department_id,omitempty"`
	Username           string    `json:"username"`
	Email              *string   `json:"email,omitempty"`
	DisplayName        string    `json:"display_name"`
	Role               string    `json:"role"`
	Locale             string    `json:"locale"`
	Timezone           string    `json:"timezone"`
	Status             string    `json:"status"`
	AuthVersion        int       `json:"auth_version"`
	Preferences        string    `json:"preferences"`
	MonthlyBudgetCents *int64    `json:"monthly_budget_cents,omitempty"`
	CreatedAt          time.Time `json:"created_at"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// DSARSpaceGrant describes a space authorization granted directly to the subject.
type DSARSpaceGrant struct {
	ID         string    `json:"id"`
	SpaceID    string    `json:"space_id"`
	SpaceSlug  string    `json:"space_slug"`
	SpaceName  string    `json:"space_name"`
	Permission string    `json:"permission"`
	CreatedAt  time.Time `json:"created_at"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// DSARConversation describes a conversation owned or joined by the subject.
type DSARConversation struct {
	ID           string    `json:"id"`
	SpaceID      string    `json:"space_id"`
	SpaceSlug    string    `json:"space_slug"`
	Slug         string    `json:"slug"`
	Title        string    `json:"title"`
	Kind         string    `json:"kind"`
	Status       string    `json:"status"`
	Origin       string    `json:"origin"`
	SourceDriver string    `json:"source_driver"`
	LastSeq      int64     `json:"last_seq"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// DSARMessage represents a conversation message authored by the subject.
type DSARMessage struct {
	ID             int64      `json:"id"`
	ConversationID string     `json:"conversation_id"`
	Seq            int64      `json:"seq"`
	Direction      string     `json:"direction"`
	SenderType     string     `json:"sender_type"`
	MessageKind    string     `json:"message_kind"`
	ContentMD      string     `json:"content_md"`
	Status         string     `json:"status"`
	SentAt         time.Time  `json:"sent_at"`
	RedactedAt     *time.Time `json:"redacted_at,omitempty"`
}

// DSARApproval represents an approval request requested or decided by the subject.
type DSARApproval struct {
	ID             string          `json:"id"`
	SpaceID        string          `json:"space_id"`
	Kind           string          `json:"kind"`
	Status         string          `json:"status"`
	RequestedBy    string          `json:"requested_by,omitempty"`
	DecidedBy      string          `json:"decided_by,omitempty"`
	DecisionNote   string          `json:"decision_note"`
	ContextSummary json.RawMessage `json:"context_summary"`
	DecidedAt      *time.Time      `json:"decided_at,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
}

// DSARAuditEntry represents an audit log record referencing the subject as actor or target.
type DSARAuditEntry struct {
	ID         int64          `json:"id"`
	CreatedAt  time.Time      `json:"created_at"`
	SpaceID    string         `json:"space_id,omitempty"`
	ActorType  string         `json:"actor_type"`
	ActorID    string         `json:"actor_id"`
	Action     string         `json:"action"`
	TargetType string         `json:"target_type,omitempty"`
	TargetID   string         `json:"target_id,omitempty"`
	Detail     map[string]any `json:"detail,omitempty"`
}

// DSARIdentity describes a linked external identity provider binding.
type DSARIdentity struct {
	ID          string    `json:"id"`
	Provider    string    `json:"provider"`
	TenantKey   string    `json:"tenant_key"`
	ExternalUID string    `json:"external_uid"`
	CreatedAt   time.Time `json:"created_at"`
}

// DSARAPIToken describes non-secret metadata for a user's API token (token_hash excluded).
type DSARAPIToken struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	TokenPrefix string     `json:"token_prefix"`
	Scopes      []string   `json:"scopes"`
	LastUsedAt  *time.Time `json:"last_used_at,omitempty"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	RevokedAt   *time.Time `json:"revoked_at,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
}

// DSARExport is the portable GDPR/CCPA Subject Access Request JSON package.
type DSARExport struct {
	SchemaVersion string             `json:"schema_version"`
	ExportedAt    time.Time          `json:"exported_at"`
	OrgID         string             `json:"org_id"`
	SubjectID     string             `json:"subject_id"`
	Profile       DSARUserProfile    `json:"profile"`
	Identities    []DSARIdentity     `json:"identities"`
	APITokens     []DSARAPIToken     `json:"api_tokens"`
	SpaceGrants   []DSARSpaceGrant   `json:"space_grants"`
	Conversations []DSARConversation `json:"conversations"`
	Messages      []DSARMessage      `json:"messages"`
	Approvals     []DSARApproval     `json:"approvals"`
	AuditLogs     []DSARAuditEntry   `json:"audit_logs"`
}

// DSAREraseCounts captures affected record counts for an erasure operation.
type DSAREraseCounts struct {
	SessionsRevoked   int64 `json:"sessions_revoked"`
	APITokensRevoked  int64 `json:"api_tokens_revoked"`
	MessagesRedacted  int64 `json:"messages_redacted"`
	IdentitiesDeleted int64 `json:"identities_deleted"`
	UsersAnonymized   int64 `json:"users_anonymized"`
}

// DSAREraseCertificate is the immutable compliance proof returned by EraseSubject.
type DSAREraseCertificate struct {
	CertificateID  string          `json:"certificate_id"`
	OrgID          string          `json:"org_id"`
	TargetUserID   string          `json:"target_user_id"`
	ActorID        string          `json:"actor_id"`
	ErasedAt       time.Time       `json:"erased_at"`
	AuditLogID     int64           `json:"audit_log_id"`
	NewAuthVersion int             `json:"new_auth_version"`
	Counts         DSAREraseCounts `json:"counts"`
}

// GDPRService implements GDPR/CCPA DSAR data portability export and atomic Right to Erasure.
type GDPRService struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus
	now  func() time.Time
}

// NewGDPRService initializes a GDPRService backed by pool and an optional EventBus
// (for emitting auth.revoked CloudEvents on subject erasure).
func NewGDPRService(pool *pgxpool.Pool, bus drivers.EventBus) *GDPRService {
	return &GDPRService{
		pool: pool,
		bus:  bus,
		now:  func() time.Time { return time.Now().UTC() },
	}
}

// ExportSubject gathers all personal data for userID in orgID as a portable JSON structure,
// strictly stripping password_hash and token hashes.
func (s *GDPRService) ExportSubject(ctx context.Context, orgID, userID string) (*DSARExport, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	userID = strings.TrimSpace(userID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if _, err := uuid.Parse(userID); err != nil {
		return nil, fmt.Errorf("%w: invalid user_id %q", ErrInvalidInput, userID)
	}

	var profile DSARUserProfile
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, department_id::text, username, email, display_name,
		       role, locale, timezone, status, auth_version, preferences, monthly_budget_cents,
		       created_at, updated_at
		FROM users
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, userID, orgID).Scan(
		&profile.ID,
		&profile.OrgID,
		&profile.DepartmentID,
		&profile.Username,
		&profile.Email,
		&profile.DisplayName,
		&profile.Role,
		&profile.Locale,
		&profile.Timezone,
		&profile.Status,
		&profile.AuthVersion,
		&profile.Preferences,
		&profile.MonthlyBudgetCents,
		&profile.CreatedAt,
		&profile.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("ops: export user profile: %w", err)
	}

	export := &DSARExport{
		SchemaVersion: "fdbase.dsar.v1",
		ExportedAt:    s.now(),
		OrgID:         orgID,
		SubjectID:     userID,
		Profile:       profile,
		Identities:    make([]DSARIdentity, 0),
		APITokens:     make([]DSARAPIToken, 0),
		SpaceGrants:   make([]DSARSpaceGrant, 0),
		Conversations: make([]DSARConversation, 0),
		Messages:      make([]DSARMessage, 0),
		Approvals:     make([]DSARApproval, 0),
		AuditLogs:     make([]DSARAuditEntry, 0),
	}

	// Linked identities
	idRows, err := s.pool.Query(ctx, `
		SELECT id::text, provider, tenant_key, external_uid, created_at
		FROM user_identities
		WHERE user_id = $1::uuid
		ORDER BY created_at ASC
	`, userID)
	if err != nil {
		return nil, fmt.Errorf("ops: export user identities: %w", err)
	}
	defer idRows.Close()
	for idRows.Next() {
		var item DSARIdentity
		if err := idRows.Scan(&item.ID, &item.Provider, &item.TenantKey, &item.ExternalUID, &item.CreatedAt); err != nil {
			return nil, fmt.Errorf("ops: scan user identity: %w", err)
		}
		export.Identities = append(export.Identities, item)
	}
	if err := idRows.Err(); err != nil {
		return nil, err
	}

	// API token metadata (never token_hash)
	tokRows, err := s.pool.Query(ctx, `
		SELECT id::text, name, token_prefix, scopes, last_used_at, expires_at, revoked_at, created_at
		FROM api_tokens
		WHERE org_id = $1::uuid AND user_id = $2::uuid
		ORDER BY created_at DESC
	`, orgID, userID)
	if err != nil {
		return nil, fmt.Errorf("ops: export api tokens: %w", err)
	}
	defer tokRows.Close()
	for tokRows.Next() {
		var item DSARAPIToken
		if err := tokRows.Scan(
			&item.ID, &item.Name, &item.TokenPrefix, &item.Scopes,
			&item.LastUsedAt, &item.ExpiresAt, &item.RevokedAt, &item.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("ops: scan api token: %w", err)
		}
		if item.Scopes == nil {
			item.Scopes = make([]string, 0)
		}
		export.APITokens = append(export.APITokens, item)
	}
	if err := tokRows.Err(); err != nil {
		return nil, err
	}

	// Space grants
	grantRows, err := s.pool.Query(ctx, `
		SELECT g.id::text, g.space_id::text, sp.slug, sp.name, g.permission, g.created_at, g.updated_at
		FROM space_grants g
		JOIN spaces sp ON sp.id = g.space_id
		WHERE sp.org_id = $1::uuid
		  AND g.subject_type = 'user'
		  AND g.subject_id = $2::uuid
		ORDER BY g.created_at ASC
	`, orgID, userID)
	if err != nil {
		return nil, fmt.Errorf("ops: export space grants: %w", err)
	}
	defer grantRows.Close()
	for grantRows.Next() {
		var item DSARSpaceGrant
		if err := grantRows.Scan(
			&item.ID, &item.SpaceID, &item.SpaceSlug, &item.SpaceName,
			&item.Permission, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("ops: scan space grant: %w", err)
		}
		export.SpaceGrants = append(export.SpaceGrants, item)
	}
	if err := grantRows.Err(); err != nil {
		return nil, err
	}

	// Conversations owned or participated in
	convRows, err := s.pool.Query(ctx, `
		SELECT DISTINCT c.id::text, c.space_id::text, COALESCE(sp.slug, ''), c.slug, c.title,
		       c.kind, c.status, c.origin, c.source_driver, c.last_seq, c.created_at, c.updated_at
		FROM conversations c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN conversation_participants cp ON cp.conversation_id = c.id
		WHERE c.org_id = $1::uuid
		  AND (
		      c.owner_id = $2::uuid
		      OR (cp.subject_type = 'user' AND cp.subject_id = $2::uuid)
		  )
		ORDER BY c.created_at DESC
	`, orgID, userID)
	if err != nil {
		return nil, fmt.Errorf("ops: export conversations: %w", err)
	}
	defer convRows.Close()
	for convRows.Next() {
		var item DSARConversation
		if err := convRows.Scan(
			&item.ID, &item.SpaceID, &item.SpaceSlug, &item.Slug, &item.Title,
			&item.Kind, &item.Status, &item.Origin, &item.SourceDriver,
			&item.LastSeq, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("ops: scan conversation: %w", err)
		}
		export.Conversations = append(export.Conversations, item)
	}
	if err := convRows.Err(); err != nil {
		return nil, err
	}

	// Messages authored by subject
	msgRows, err := s.pool.Query(ctx, `
		SELECT m.id, m.conversation_id::text, m.seq, m.direction, m.sender_type,
		       m.message_kind, m.content_md, m.status, m.sent_at, m.redacted_at
		FROM conversation_messages m
		JOIN conversations c ON c.id = m.conversation_id
		JOIN conversation_participants cp ON cp.id = m.sender_participant_id
		WHERE c.org_id = $1::uuid
		  AND cp.subject_type = 'user'
		  AND cp.subject_id = $2::uuid
		ORDER BY m.sent_at ASC, m.seq ASC
	`, orgID, userID)
	if err != nil {
		return nil, fmt.Errorf("ops: export messages: %w", err)
	}
	defer msgRows.Close()
	for msgRows.Next() {
		var item DSARMessage
		if err := msgRows.Scan(
			&item.ID, &item.ConversationID, &item.Seq, &item.Direction, &item.SenderType,
			&item.MessageKind, &item.ContentMD, &item.Status, &item.SentAt, &item.RedactedAt,
		); err != nil {
			return nil, fmt.Errorf("ops: scan message: %w", err)
		}
		export.Messages = append(export.Messages, item)
	}
	if err := msgRows.Err(); err != nil {
		return nil, err
	}

	// Approval requests associated with subject
	apvRows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, kind, status,
		       COALESCE(requested_by::text, ''), COALESCE(decided_by::text, ''),
		       decision_note, context_summary, decided_at, created_at
		FROM approval_requests
		WHERE org_id = $1::uuid
		  AND (requested_by = $2::uuid OR decided_by = $2::uuid)
		ORDER BY created_at DESC
	`, orgID, userID)
	if err != nil {
		return nil, fmt.Errorf("ops: export approvals: %w", err)
	}
	defer apvRows.Close()
	for apvRows.Next() {
		var item DSARApproval
		if err := apvRows.Scan(
			&item.ID, &item.SpaceID, &item.Kind, &item.Status,
			&item.RequestedBy, &item.DecidedBy,
			&item.DecisionNote, &item.ContextSummary, &item.DecidedAt, &item.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("ops: scan approval: %w", err)
		}
		if len(item.ContextSummary) == 0 {
			item.ContextSummary = json.RawMessage(`{}`)
		}
		export.Approvals = append(export.Approvals, item)
	}
	if err := apvRows.Err(); err != nil {
		return nil, err
	}

	// Audit log entries involving subject
	auditRows, err := s.pool.Query(ctx, `
		SELECT id, created_at, COALESCE(space_id::text, ''), actor_type, actor_id,
		       action, COALESCE(target_type, ''), COALESCE(target_id, ''), detail
		FROM audit_logs
		WHERE org_id = $1::uuid
		  AND (actor_id = $2 OR target_id = $2)
		ORDER BY created_at DESC, id DESC
		LIMIT $3
	`, orgID, userID, dsarAuditExportLimit)
	if err != nil {
		return nil, fmt.Errorf("ops: export audit logs: %w", err)
	}
	defer auditRows.Close()
	for auditRows.Next() {
		var (
			item      DSARAuditEntry
			detailRaw []byte
		)
		if err := auditRows.Scan(
			&item.ID, &item.CreatedAt, &item.SpaceID, &item.ActorType, &item.ActorID,
			&item.Action, &item.TargetType, &item.TargetID, &detailRaw,
		); err != nil {
			return nil, fmt.Errorf("ops: scan audit log: %w", err)
		}
		if len(detailRaw) > 0 {
			var detail map[string]any
			if json.Unmarshal(detailRaw, &detail) == nil {
				delete(detail, "password_hash")
				item.Detail = detail
			}
		}
		export.AuditLogs = append(export.AuditLogs, item)
	}
	if err := auditRows.Err(); err != nil {
		return nil, err
	}

	return export, nil
}

// EraseSubject executes GDPR/CCPA Right to Erasure inside a single atomic transaction:
//  1. Revokes all active auth_sessions and api_tokens.
//  2. Removes external user_identities PII.
//  3. Redacts all conversation_messages sent by the subject to "[erased per DSAR]"
//     with status='redacted', redacted_at=now(), and clears search_tokens.
//  4. Anonymizes users PII (email=NULL, display_name='Erased User', preferences='',
//     password_hash=NULL, status='erased', auth_version++).
//  5. Writes an immutable compliance erasure certificate into partitioned audit_logs.
//  6. Broadcasts an auth.revoked CloudEvent (when EventBus is configured).
func (s *GDPRService) EraseSubject(ctx context.Context, orgID, actorID, targetUserID string) (*DSAREraseCertificate, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	actorID = strings.TrimSpace(actorID)
	targetUserID = strings.TrimSpace(targetUserID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if _, err := uuid.Parse(targetUserID); err != nil {
		return nil, fmt.Errorf("%w: invalid target_user_id %q", ErrInvalidInput, targetUserID)
	}
	if actorID == "" {
		actorID = "system"
	}

	now := s.now()
	certID := uuid.NewString()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("ops: begin dsar erase tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 1. Lock target user row within org.
	var existingStatus string
	if err := tx.QueryRow(ctx, `
		SELECT status
		FROM users
		WHERE id = $1::uuid AND org_id = $2::uuid
		FOR UPDATE
	`, targetUserID, orgID).Scan(&existingStatus); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("ops: lock target user for erasure: %w", err)
	}

	var counts DSAREraseCounts

	// 2. Revoke all active sessions.
	sessTag, err := tx.Exec(ctx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE user_id = $1::uuid AND revoked_at IS NULL
	`, targetUserID, now)
	if err != nil {
		return nil, fmt.Errorf("ops: revoke auth_sessions: %w", err)
	}
	counts.SessionsRevoked = sessTag.RowsAffected()

	// 3. Revoke all active API tokens.
	tokTag, err := tx.Exec(ctx, `
		UPDATE api_tokens
		SET revoked_at = $2
		WHERE user_id = $1::uuid AND revoked_at IS NULL
	`, targetUserID, now)
	if err != nil {
		return nil, fmt.Errorf("ops: revoke api_tokens: %w", err)
	}
	counts.APITokensRevoked = tokTag.RowsAffected()

	// 4. Delete linked third-party identity PII.
	idTag, err := tx.Exec(ctx, `
		DELETE FROM user_identities
		WHERE user_id = $1::uuid
	`, targetUserID)
	if err != nil {
		return nil, fmt.Errorf("ops: delete user_identities: %w", err)
	}
	counts.IdentitiesDeleted = idTag.RowsAffected()

	// 5. Redact all conversation messages authored by targetUserID.
	msgTag, err := tx.Exec(ctx, `
		UPDATE conversation_messages m
		SET content_md = $2,
		    content_json = NULL,
		    search_tokens = ''::tsvector,
		    status = 'redacted',
		    redacted_at = $3
		FROM conversation_participants cp
		WHERE m.sender_participant_id = cp.id
		  AND cp.subject_type = 'user'
		  AND cp.subject_id = $1::uuid
		  AND (m.status <> 'redacted' OR m.content_md <> $2)
	`, targetUserID, DSARRedactedMessageText, now)
	if err != nil {
		return nil, fmt.Errorf("ops: redact conversation messages: %w", err)
	}
	counts.MessagesRedacted = msgTag.RowsAffected()

	// Anonymize participant display PII on joined conversations.
	if _, err := tx.Exec(ctx, `
		UPDATE conversation_participants
		SET display_name = $2,
		    external_handle = NULL,
		    avatar_ref = NULL,
		    meta = '{}'::jsonb
		WHERE subject_type = 'user'
		  AND subject_id = $1::uuid
	`, targetUserID, DSARErasedDisplayName); err != nil {
		return nil, fmt.Errorf("ops: anonymize conversation participants: %w", err)
	}

	// 6. Anonymize users row and bump auth_version.
	var newAuthVersion int
	if err := tx.QueryRow(ctx, `
		UPDATE users
		SET email = NULL,
		    display_name = $2,
		    preferences = '',
		    password_hash = NULL,
		    status = $3,
		    auth_version = auth_version + 1,
		    updated_at = $4
		WHERE id = $1::uuid AND org_id = $5::uuid
		RETURNING auth_version
	`, targetUserID, DSARErasedDisplayName, DSARErasedUserStatus, now, orgID).Scan(&newAuthVersion); err != nil {
		return nil, fmt.Errorf("ops: anonymize user profile: %w", err)
	}
	counts.UsersAnonymized = 1

	// 7. Record immutable compliance erasure certificate into partitioned audit_logs.
	detailBytes, err := json.Marshal(map[string]any{
		"certificate_id":   certID,
		"erased_at":        now.Format(time.RFC3339Nano),
		"target_user_id":   targetUserID,
		"actor_id":         actorID,
		"previous_status":  existingStatus,
		"new_auth_version": newAuthVersion,
		"severity":         "security",
		"counts":           counts,
	})
	if err != nil {
		return nil, fmt.Errorf("ops: marshal erasure audit detail: %w", err)
	}

	actorType := "user"
	if actorID == "system" {
		actorType = "system"
	}

	var auditLogID int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO audit_logs (
			created_at, org_id, actor_type, actor_id, action, target_type, target_id, detail
		) VALUES (
			$1, $2::uuid, $3, $4, 'gdpr.dsar.erase', 'user', $5, $6::jsonb
		)
		RETURNING id
	`, now, orgID, actorType, actorID, targetUserID, detailBytes).Scan(&auditLogID); err != nil {
		return nil, fmt.Errorf("ops: insert erasure certificate audit log: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("ops: commit dsar erase tx: %w", err)
	}

	// 8. Notify real-time subscribers (e.g. active SSE streams) to immediately disconnect.
	if s.bus != nil {
		payload, _ := json.Marshal(auth.AuthRevokedPayload{
			UserID:      targetUserID,
			OrgID:       orgID,
			AuthVersion: newAuthVersion,
			RevokedBy:   actorID,
			Reason:      "gdpr_dsar_erased",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       auth.EventTypeAuthRevoked,
			Source:     "fdbase/core/ops",
			OrgID:      orgID,
			SubjectURI: "fdb://org/auth/user/" + targetUserID,
			Time:       now,
			Data:       payload,
		})
	}

	return &DSAREraseCertificate{
		CertificateID:  certID,
		OrgID:          orgID,
		TargetUserID:   targetUserID,
		ActorID:        actorID,
		ErasedAt:       now,
		AuditLogID:     auditLogID,
		NewAuthVersion: newAuthVersion,
		Counts:         counts,
	}, nil
}
