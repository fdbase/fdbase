package contracts

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// Sentinel errors returned by ConversationRoomBridge implementations so sibling bricks
// (such as mod-agent-rooms) can map domain conditions without importing internal/modules/conversations.
var (
	ErrRoomConversationNotFound = errors.New("contracts: room conversation not found")
	ErrRoomConversationInvalid  = errors.New("contracts: invalid room conversation input")
	ErrRoomConversationConflict = errors.New("contracts: room conversation conflict")
)

// RoomConversationMeta carries read-only room & space governance metadata resolved by
// ext-conversations on behalf of mod-agent-rooms during RunRoomTurn.
type RoomConversationMeta struct {
	OrgID            string
	SpaceID          string
	SpaceModelPolicy string
	Mode             string
	Policy           json.RawMessage
}

// RoomBridgeMessage represents a normalized room message persisted in or read from ext-conversations.
type RoomBridgeMessage struct {
	ID                  int64
	ConversationID      string
	Seq                 int64
	ExternalMessageID   string
	Direction           string
	SenderParticipantID string
	SenderType          string
	SenderAgentID       string
	SenderSlug          string
	MessageKind         string
	ContentMD           string
	Mentions            []string
	TokenUsage          json.RawMessage
	RunID               string
	SentAt              time.Time
}

// AppendRoomBridgeMessageInput carries parameters for appending an immutable room message
// via ConversationRoomBridge.
type AppendRoomBridgeMessageInput struct {
	ConversationID      string
	SenderParticipantID string
	SenderType          string
	SenderAgentID       string
	SenderSlug          string
	SenderDisplayName   string
	MessageKind         string
	Direction           string
	ContentMD           string
	Mentions            []string
	TokenUsage          json.RawMessage
	RunID               string
	ExternalMessageID   string
	SentAt              *time.Time
}

// ImportRoomMessageRecord represents a single pre-parsed chat archive message submitted
// to ConversationRoomBridge.ImportRoomArchive for idempotent persistence.
type ImportRoomMessageRecord struct {
	ExternalID  string
	ContactKey  string
	SubjectID   string
	DisplayName string
	SenderType  string
	MessageKind string
	Content     string
	SentAt      time.Time
}

// ImportRoomArchiveInput describes an idempotent chat export archive import transaction
// executed by ext-conversations on behalf of mod-agent-rooms.
type ImportRoomArchiveInput struct {
	OrgID             string
	SpaceID           string
	OwnerID           string
	SourceDriver      string
	ThreadKey         string
	PrimaryContactKey string
	ConvSlug          string
	Title             string
	IngestState       json.RawMessage
	Messages          []ImportRoomMessageRecord
}

// ImportRoomArchiveResult reports the merged conversation ID and message deduplication statistics.
type ImportRoomArchiveResult struct {
	ConversationID string
	ImportedCount  int
	SkippedCount   int
	Participants   []string
	ImportedSeqs   []int64
}

// PromotableRoomMessage holds message + conversation + space metadata resolved for KB promotion.
type PromotableRoomMessage struct {
	MessageID   int64
	ContentMD   string
	SenderType  string
	SentAt      time.Time
	ConvTitle   string
	SpaceID     string
	SpaceSlug   string
	SenderLabel string
}

// ConversationRoomBridge is the narrow Layer 2 SPI contract implemented by Layer 3
// `internal/modules/conversations` and injected into `internal/modules/agentrooms` via Cordis Scope
// (or explicit service option) so mod-agent-rooms has ZERO direct import of internal/modules/conversations
// and ZERO SQL against conversations / conversation_participants / conversation_messages.
type ConversationRoomBridge interface {
	LookupRoomConversationMeta(ctx context.Context, convID string) (RoomConversationMeta, bool, error)
	AppendRoomMessage(ctx context.Context, in AppendRoomBridgeMessageInput) (RoomBridgeMessage, error)
	ListRoomMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]RoomBridgeMessage, error)
	UpdateRoomLastSeq(ctx context.Context, convID string, lastSeq int64) error
	ImportRoomArchive(ctx context.Context, in ImportRoomArchiveInput) (ImportRoomArchiveResult, error)
	LookupPromotableMessage(ctx context.Context, convID string, seq int64) (PromotableRoomMessage, error)
	MarkMessagePromoted(ctx context.Context, convID string, msgID int64) error
}
