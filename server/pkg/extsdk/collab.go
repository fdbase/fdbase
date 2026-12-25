package extsdk

import (
	"crypto/sha256"
	"encoding/hex"
	"path"
	"strings"
	"time"
)

// Industry-neutral L2 universal real-time collaboration channel constants.
// Applicable to any external plugin domain (documents, spreadsheets, whiteboards, CAD, diagrams, etc.).
const (
	// CollabRoleEditor grants read and write participation in a collaboration room.
	CollabRoleEditor = "editor"
	// CollabRoleViewer grants read-only participation in a collaboration room.
	CollabRoleViewer = "viewer"

	// CapabilityCollabChannel declares that a plugin participates in L2 collaboration channels.
	CapabilityCollabChannel = "collab.channel"

	// CollabTicketPrefix identifies HMAC-SHA256 signed L2 collaboration channel tickets.
	CollabTicketPrefix = "fdct_v1"

	// CollabChannelPathPrefix is the canonical host WebSocket relay path prefix.
	CollabChannelPathPrefix = "/api/v1/ext/collab-channel/"

	// CollabUpstreamPathWS is the conventional plugin WebSocket upstream path for collab relay.
	CollabUpstreamPathWS = "/collab/ws"
	// CollabUpstreamPathFrame is the conventional plugin Wire HTTP invoke path for frame relay.
	CollabUpstreamPathFrame = "/collab/frame"

	// CollabMaxFrameBytes caps a single relayed WebSocket frame at 2 MiB to prevent memory exhaustion.
	CollabMaxFrameBytes = 2 << 20

	// CollabDefaultTicketTTL, CollabMinTicketTTL, and CollabMaxTicketTTL bound ticket lifetime.
	CollabDefaultTicketTTL = 5 * time.Minute
	CollabMinTicketTTL     = 30 * time.Second
	CollabMaxTicketTTL     = 15 * time.Minute

	// CollabDefaultRevalidateInterval defines the host periodic ACL & expiry check cadence (<= 5s SLA).
	CollabDefaultRevalidateInterval = 3 * time.Second
	// CollabMaxRevalidateInterval caps live permission re-verification cadence at 5 seconds.
	CollabMaxRevalidateInterval = 5 * time.Second

	// Application-level WebSocket close codes for live permission & ticket enforcement.
	CollabCloseUnauthorized = 4401 // Ticket invalid, expired, or principal disabled
	CollabCloseForbidden    = 4403 // SpaceACL / PathACL / PluginScopes revoked or role downgraded
	CollabCloseFrameTooBig  = 1009 // RFC 6455 Message Too Big (> CollabMaxFrameBytes)

	// Verified host-to-plugin collaboration metadata headers (zero cookies/JWT/PAT forwarded).
	HeaderCollabRoomID    = "X-FDBase-Collab-Room-ID"
	HeaderCollabRole      = "X-FDBase-Collab-Role"
	HeaderCollabUserID    = "X-FDBase-Collab-User-ID"
	HeaderCollabSpaceSlug = "X-FDBase-Collab-Space-Slug"
	HeaderCollabRelPath   = "X-FDBase-Collab-Rel-Path"
	HeaderCollabPluginID  = "X-FDBase-Collab-Plugin-ID"
	HeaderCollabTicketID  = "X-FDBase-Collab-Ticket-ID"
)

// CollabTicketRequest describes a request to issue a short-lived single-room collaboration ticket.
type CollabTicketRequest struct {
	RelPath    string `json:"rel_path"`
	PluginID   string `json:"plugin_id"`
	Role       string `json:"role,omitempty"` // "", "auto", "editor", "viewer"
	TTLSeconds int    `json:"ttl_seconds,omitempty"`
}

// CollabTicketResponse is the industry-neutral L2 collaboration ticket envelope returned by the host.
type CollabTicketResponse struct {
	Ticket        string    `json:"ticket"`
	RoomID        string    `json:"room_id"`
	Role          string    `json:"role"` // "editor" | "viewer"
	ExpiresAt     time.Time `json:"expires_at"`
	ChannelURL    string    `json:"channel_url"`
	SpaceSlug     string    `json:"space_slug"`
	RelPath       string    `json:"rel_path"`
	PluginID      string    `json:"plugin_id"`
	MaxFrameBytes int       `json:"max_frame_bytes"`
}

// CollabRelayFrame carries a single protocol-agnostic frame across HTTP/Wire relay boundaries.
type CollabRelayFrame struct {
	MessageType   string `json:"message_type,omitempty"` // "binary" | "text"
	PayloadBase64 string `json:"payload_base64"`
}

// CollabFrameRelayRequest is forwarded by the host to a Wire v2 plugin's `/collab/frame` route
// whenever a client sends a frame over `/api/v1/ext/collab-channel/{ticket}`.
type CollabFrameRelayRequest struct {
	RoomID        string `json:"room_id"`
	PluginID      string `json:"plugin_id"`
	SpaceSlug     string `json:"space_slug"`
	RelPath       string `json:"rel_path"`
	UserID        string `json:"user_id"`
	Role          string `json:"role"` // "editor" | "viewer"
	MessageType   string `json:"message_type"` // "binary" | "text"
	PayloadBase64 string `json:"payload_base64"`
}

// CollabFrameRelayResponse is an optional response returned by a plugin's `/collab/frame` handler.
type CollabFrameRelayResponse struct {
	Accepted        *bool              `json:"accepted,omitempty"`
	Error           string             `json:"error,omitempty"`
	Close           bool               `json:"close,omitempty"`
	CloseCode       int                `json:"close_code,omitempty"`
	ReplyFrames     []CollabRelayFrame `json:"reply_frames,omitempty"`
	BroadcastFrames []CollabRelayFrame `json:"broadcast_frames,omitempty"`
}

// IsValidCollabRole reports whether role is one of the canonical L2 collaboration roles.
func IsValidCollabRole(role string) bool {
	return role == CollabRoleEditor || role == CollabRoleViewer
}

// ComputeCollabRoomID derives a deterministic, opaque, space- and plugin-scoped collaboration room ID
// from (orgID, spaceID, relPath, pluginID).
func ComputeCollabRoomID(orgID, spaceID, relPath, pluginID string) string {
	cleanPath := strings.TrimPrefix(path.Clean("/"+strings.TrimSpace(relPath)), "/")
	h := sha256.New()
	_, _ = h.Write([]byte("fdbase:collab-room:v1\x00"))
	_, _ = h.Write([]byte(strings.TrimSpace(orgID)))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(strings.TrimSpace(spaceID)))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(cleanPath))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(strings.ToLower(strings.TrimSpace(pluginID))))
	sum := h.Sum(nil)
	return "room_" + hex.EncodeToString(sum[:16])
}
