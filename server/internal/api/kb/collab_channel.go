package kb

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	collabPeerOutboundQueueCap = 64
	collabWriteTimeout         = 10 * time.Second
	collabWireInvokeTimeout    = 5 * time.Second
)

var (
	errCollabTicketInvalid     = errors.New("invalid collab channel ticket")
	errCollabTicketExpired     = errors.New("collab channel ticket expired")
	errCollabPermissionRevoked = errors.New("collab channel permission revoked")
)

// CollabTicketClaims represents the HMAC-SHA256 signed single-room L2 collaboration capability.
// Strictly excludes .master.key, user session cookies, and JWT/PAT credentials.
type CollabTicketClaims struct {
	TicketID      string `json:"tid"`
	RoomID        string `json:"rid"`
	OrgID         string `json:"oid"`
	SpaceID       string `json:"sid"`
	SpaceSlug     string `json:"slug"`
	RelPath       string `json:"path"`
	PluginID      string `json:"pid"`
	UserID        string `json:"uid"`
	UserRole      string `json:"urole,omitempty"`
	Role          string `json:"role"` // "editor" | "viewer"
	EffectivePerm string `json:"perm"` // "read" | "write" | "admin"
	IssuedAt      int64  `json:"iat"`
	ExpiresAt     int64  `json:"exp"`
}

// CreateCollabTicketInput is the request payload for POST /api/v1/spaces/{slug}/files/collab-ticket.
type CreateCollabTicketInput struct {
	Slug string `path:"slug"`
	Body struct {
		RelPath    string `json:"rel_path,omitempty" doc:"Space-relative path to the target collaborative resource"`
		Path       string `json:"path,omitempty" doc:"Optional alias for rel_path"`
		PluginID   string `json:"plugin_id" minLength:"1" doc:"Target plugin slug or extension ID"`
		Role       string `json:"role,omitempty" enum:",auto,editor,viewer" doc:"Requested room role (editor, viewer, or auto-negotiated)"`
		TTLSeconds int    `json:"ttl_seconds,omitempty" doc:"Optional TTL in seconds (clamped to 30..900, default 300)"`
	}
}

// CreateCollabTicketOutput wraps extsdk.CollabTicketResponse for Huma.
type CreateCollabTicketOutput struct {
	Body extsdk.CollabTicketResponse
}

func (h *Handler) collabRevalidateInterval() time.Duration {
	if h != nil && h.CollabRevalidateInterval > 0 {
		if h.CollabRevalidateInterval > extsdk.CollabMaxRevalidateInterval {
			return extsdk.CollabMaxRevalidateInterval
		}
		return h.CollabRevalidateInterval
	}
	return extsdk.CollabDefaultRevalidateInterval
}

func (h *Handler) signCollabTicket(claims CollabTicketClaims) (string, error) {
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal collab ticket claims: %w", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	signingInput := extsdk.CollabTicketPrefix + "." + payloadB64

	var mac []byte
	if h.Vault != nil {
		mac, err = h.Vault.HMACSign(platformcrypto.DomainCollabTicket, []byte(signingInput))
		if err != nil {
			return "", fmt.Errorf("sign collab ticket: %w", err)
		}
	} else {
		key, keyErr := h.ensureFallbackTicketKey()
		if keyErr != nil {
			return "", keyErr
		}
		m := hmac.New(sha256.New, key)
		_, _ = m.Write([]byte(platformcrypto.DomainCollabTicket + ":"))
		_, _ = m.Write([]byte(signingInput))
		mac = m.Sum(nil)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(mac), nil
}

func (h *Handler) verifyCollabTicket(rawToken string) (CollabTicketClaims, error) {
	token := strings.TrimSpace(rawToken)
	dot1 := strings.IndexByte(token, '.')
	if dot1 != len(extsdk.CollabTicketPrefix) || token[:dot1] != extsdk.CollabTicketPrefix {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	dot2 := strings.LastIndexByte(token, '.')
	if dot2 <= dot1+1 || dot2 >= len(token)-1 {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	payloadB64 := token[dot1+1 : dot2]
	if strings.IndexByte(payloadB64, '.') >= 0 {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	sig, err := base64.RawURLEncoding.DecodeString(token[dot2+1:])
	if err != nil || len(sig) != sha256.Size {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}

	signingInput := []byte(token[:dot2])
	if h.Vault != nil {
		if !h.Vault.HMACVerify(platformcrypto.DomainCollabTicket, signingInput, sig) {
			return CollabTicketClaims{}, errCollabTicketInvalid
		}
	} else {
		h.ticketMu.Lock()
		key := append([]byte(nil), h.fallbackTicketKey...)
		h.ticketMu.Unlock()
		if len(key) != 32 {
			return CollabTicketClaims{}, errCollabTicketInvalid
		}
		m := hmac.New(sha256.New, key)
		_, _ = m.Write([]byte(platformcrypto.DomainCollabTicket + ":"))
		_, _ = m.Write(signingInput)
		expected := m.Sum(nil)
		if subtle.ConstantTimeCompare(expected, sig) != 1 {
			return CollabTicketClaims{}, errCollabTicketInvalid
		}
	}

	payloadJSON, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	var claims CollabTicketClaims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	if !isValidTicketID(claims.TicketID) || claims.RoomID == "" || claims.SpaceSlug == "" || claims.RelPath == "" || claims.PluginID == "" {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	if !extsdk.IsValidCollabRole(claims.Role) {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	expectedRoom := extsdk.ComputeCollabRoomID(claims.OrgID, claims.SpaceID, claims.RelPath, claims.PluginID)
	if subtle.ConstantTimeCompare([]byte(claims.RoomID), []byte(expectedRoom)) != 1 {
		return CollabTicketClaims{}, errCollabTicketInvalid
	}
	if claims.ExpiresAt <= h.ticketNow().Unix() {
		return CollabTicketClaims{}, errCollabTicketExpired
	}
	return claims, nil
}

// authorizeCollabMode enforces UserRBAC ∩ SpaceACL ∩ PathACL ∩ PluginScopes for a given file access mode ("read"|"write").
func (h *Handler) authorizeCollabMode(ctx context.Context, spaceID, relPath, pluginID, mode string) (boundPlugin string, effPerm string, err error) {
	requiredPerm := auth.PermRead
	if mode == "write" {
		requiredPerm = auth.PermWrite
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, requiredPerm); err != nil {
		return "", "", err
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok && p.AuthMethod == auth.AuthMethodBearer && len(p.Scopes) > 0 {
		if !scopesAllowFileMode(p.Scopes, mode) {
			return "", "", httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "api token scopes do not permit requested collaboration role")
		}
	}
	effPerm, err = h.enforcePathACL(ctx, spaceID, relPath, false, requiredPerm)
	if err != nil {
		return "", "", err
	}
	boundPlugin, err = h.resolveAndAuthorizePluginForMode(pluginID, mode)
	if err != nil {
		return "", "", err
	}
	return boundPlugin, effPerm, nil
}

// revalidateCollabAccess performs a live permission and expiry verification against current
// SpaceACL, PathACL, user status, and PluginScopes (used both at WS upgrade and every <= 5s).
func (h *Handler) revalidateCollabAccess(ctx context.Context, claims CollabTicketClaims) error {
	if claims.ExpiresAt <= h.ticketNow().Unix() {
		return errCollabTicketExpired
	}

	requiredMode := "read"
	requiredPerm := auth.PermRead
	if claims.Role == extsdk.CollabRoleEditor {
		requiredMode = "write"
		requiredPerm = auth.PermWrite
	}

	// 1. Live PluginScopes check
	if _, err := h.resolveAndAuthorizePluginForMode(claims.PluginID, requiredMode); err != nil {
		return errCollabPermissionRevoked
	}

	// 2. Live Space existence & org binding check
	if h.Store != nil {
		sp, err := h.Store.GetSpaceBySlug(ctx, claims.OrgID, claims.SpaceSlug)
		if err != nil || (claims.SpaceID != "" && sp.ID != claims.SpaceID) {
			return errCollabPermissionRevoked
		}
	}

	// 3. Live UserRBAC + SpaceACL + PathACL check
	if h.Auth != nil {
		if strings.TrimSpace(claims.UserID) == "" {
			return errCollabPermissionRevoked
		}
		user, err := h.Auth.GetUser(ctx, claims.UserID)
		if err != nil || user.Status != auth.StatusActive {
			return errCollabPermissionRevoked
		}
		if claims.OrgID != "" && user.OrgID != claims.OrgID {
			return errCollabPermissionRevoked
		}
		allowed, err := h.Auth.CanAccessSpace(ctx, user, claims.SpaceID, requiredPerm)
		if err != nil || !allowed {
			return errCollabPermissionRevoked
		}
		l1Perm, err := h.Auth.EffectiveSpacePerm(ctx, user.ID, claims.SpaceID)
		if err != nil || auth.PermissionRank(l1Perm) < auth.PermissionRank(requiredPerm) {
			return errCollabPermissionRevoked
		}
		if h.KBVFS != nil {
			deptID := ""
			if user.DepartmentID != nil {
				deptID = strings.TrimSpace(*user.DepartmentID)
			}
			caller := modkb.CallerIdentity{
				UserID:       user.ID,
				Role:         user.Role,
				DepartmentID: deptID,
			}
			if _, aclErr := h.KBVFS.EnforcePathACL(ctx, claims.SpaceID, claims.RelPath, false, caller, l1Perm, requiredPerm); aclErr != nil {
				return errCollabPermissionRevoked
			}
		}
	}
	return nil
}

func (h *Handler) registerCollabChannelRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "issue-space-file-collab-ticket",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/collab-ticket",
		Summary:     "Issue a short-lived industry-neutral L2 collaboration room ticket (UserRBAC ∩ SpaceACL ∩ PluginScopes)",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *CreateCollabTicketInput) (*CreateCollabTicketOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		relPath := strings.TrimSpace(in.Body.RelPath)
		if relPath == "" {
			relPath = strings.TrimSpace(in.Body.Path)
		}
		if relPath == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "rel_path is required")
		}
		pluginID := strings.TrimSpace(in.Body.PluginID)
		if pluginID == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "plugin_id is required")
		}
		reqRole := strings.ToLower(strings.TrimSpace(in.Body.Role))
		if reqRole != "" && reqRole != "auto" && reqRole != extsdk.CollabRoleEditor && reqRole != extsdk.CollabRoleViewer {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "role must be editor, viewer, or auto")
		}

		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		var (
			boundPlugin string
			effPerm     string
			grantedRole string
		)
		switch reqRole {
		case extsdk.CollabRoleEditor:
			boundPlugin, effPerm, err = h.authorizeCollabMode(ctx, sp.ID, relPath, pluginID, "write")
			if err != nil {
				return nil, err
			}
			grantedRole = extsdk.CollabRoleEditor
		case extsdk.CollabRoleViewer:
			boundPlugin, effPerm, err = h.authorizeCollabMode(ctx, sp.ID, relPath, pluginID, "read")
			if err != nil {
				return nil, err
			}
			grantedRole = extsdk.CollabRoleViewer
		default: // "" or "auto"
			boundPlugin, effPerm, err = h.authorizeCollabMode(ctx, sp.ID, relPath, pluginID, "write")
			if err == nil {
				grantedRole = extsdk.CollabRoleEditor
			} else {
				boundPlugin, effPerm, err = h.authorizeCollabMode(ctx, sp.ID, relPath, pluginID, "read")
				if err != nil {
					return nil, err
				}
				grantedRole = extsdk.CollabRoleViewer
			}
		}

		// Target resource must exist as a regular file inside the space.
		sf, err := h.KBVFS.StatFile(ctx, sp.Slug, relPath)
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		ttl := extsdk.CollabDefaultTicketTTL
		if in.Body.TTLSeconds > 0 {
			ttl = time.Duration(in.Body.TTLSeconds) * time.Second
			if ttl < extsdk.CollabMinTicketTTL {
				ttl = extsdk.CollabMinTicketTTL
			}
			if ttl > extsdk.CollabMaxTicketTTL {
				ttl = extsdk.CollabMaxTicketTTL
			}
		}
		now := h.ticketNow()
		expiresAt := now.Add(ttl)
		tid, err := newTicketID()
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to generate ticket id")
		}

		var userRole string
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			userRole = p.User.Role
		} else if h.Auth == nil {
			userRole = auth.RoleOwner
		}
		userID := httpx.CurrentUserID(ctx)
		if userID == "" && h.Auth == nil {
			userID = httpx.DefaultLocalActorID
		}

		roomID := extsdk.ComputeCollabRoomID(sp.OrgID, sp.ID, sf.RelPath, boundPlugin)
		claims := CollabTicketClaims{
			TicketID:      tid,
			RoomID:        roomID,
			OrgID:         sp.OrgID,
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			RelPath:       sf.RelPath,
			PluginID:      boundPlugin,
			UserID:        userID,
			UserRole:      userRole,
			Role:          grantedRole,
			EffectivePerm: effPerm,
			IssuedAt:      now.Unix(),
			ExpiresAt:     expiresAt.Unix(),
		}
		ticket, err := h.signCollabTicket(claims)
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to sign collab ticket")
		}

		out := &CreateCollabTicketOutput{}
		out.Body = extsdk.CollabTicketResponse{
			Ticket:        ticket,
			RoomID:        roomID,
			Role:          grantedRole,
			ExpiresAt:     expiresAt,
			ChannelURL:    extsdk.CollabChannelPathPrefix + ticket,
			SpaceSlug:     sp.Slug,
			RelPath:       sf.RelPath,
			PluginID:      boundPlugin,
			MaxFrameBytes: extsdk.CollabMaxFrameBytes,
		}
		return out, nil
	})

	// Document raw WebSocket transparent relay endpoint in OpenAPI 3.1.
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "connect-ext-collab-channel",
		Method:      http.MethodGet,
		Path:        "/api/v1/ext/collab-channel/{ticket}",
		Summary:     "Upgrade to an industry-neutral L2 binary WebSocket relay channel bound to a signed collab ticket (<= 2 MiB frames, live <= 5s ACL revocation kick)",
		Tags:        []string{"Extensions"},
		Parameters: []*huma.Param{
			{Name: "ticket", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"101": {Description: "Switching Protocols to L2 universal collaboration WebSocket relay"},
			"401": {Description: "Invalid or expired collaboration ticket"},
			"403": {Description: "Space ACL, path ACL, plugin scope, or principal binding denied"},
		},
	})
}

// --- In-Memory Space-Scoped Plugin Room Hub ---

type collabFrame struct {
	msgType websocket.MessageType
	data    []byte
}

type collabPeer struct {
	id     string
	claims CollabTicketClaims
	sendCh chan collabFrame
}

type collabRoomHub struct {
	mu    sync.RWMutex
	rooms map[string]map[*collabPeer]struct{}
}

func (h *Handler) ensureCollabHub() *collabRoomHub {
	h.ticketMu.Lock()
	defer h.ticketMu.Unlock()
	if h.collabHub == nil {
		h.collabHub = &collabRoomHub{
			rooms: make(map[string]map[*collabPeer]struct{}),
		}
	}
	return h.collabHub
}

func (hub *collabRoomHub) join(roomID string, p *collabPeer) {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	peers := hub.rooms[roomID]
	if peers == nil {
		peers = make(map[*collabPeer]struct{})
		hub.rooms[roomID] = peers
	}
	peers[p] = struct{}{}
}

func (hub *collabRoomHub) leave(roomID string, p *collabPeer) {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	if peers := hub.rooms[roomID]; peers != nil {
		delete(peers, p)
		if len(peers) == 0 {
			delete(hub.rooms, roomID)
		}
	}
}

func (hub *collabRoomHub) broadcast(roomID string, sender *collabPeer, frame collabFrame) {
	hub.mu.RLock()
	peers := hub.rooms[roomID]
	if len(peers) == 0 {
		hub.mu.RUnlock()
		return
	}
	targets := make([]*collabPeer, 0, len(peers))
	for peer := range peers {
		if peer == sender {
			continue
		}
		targets = append(targets, peer)
	}
	hub.mu.RUnlock()

	for _, peer := range targets {
		select {
		case peer.sendCh <- frame:
		default:
			// Slow consumer queue full: drop frame rather than stalling room peers.
		}
	}
}

func buildCollabMetadataHeaders(claims CollabTicketClaims) http.Header {
	hdr := make(http.Header, 7)
	hdr.Set(extsdk.HeaderCollabRoomID, claims.RoomID)
	hdr.Set(extsdk.HeaderCollabRole, claims.Role)
	hdr.Set(extsdk.HeaderCollabUserID, claims.UserID)
	hdr.Set(extsdk.HeaderCollabSpaceSlug, claims.SpaceSlug)
	hdr.Set(extsdk.HeaderCollabRelPath, claims.RelPath)
	hdr.Set(extsdk.HeaderCollabPluginID, claims.PluginID)
	hdr.Set(extsdk.HeaderCollabTicketID, claims.TicketID)
	return hdr
}

func isValidCollabUpstreamWSURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return false
	}
	return u.Scheme == "ws" || u.Scheme == "wss"
}

func (h *Handler) handleExtCollabChannelWS(w http.ResponseWriter, r *http.Request) {
	claims, err := h.verifyCollabTicket(chi.URLParam(r, "ticket"))
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, err.Error())
		return
	}

	// Optional plugin token slug pinning (when a plugin sidecar connects directly).
	hasPluginTok := extwire.ExtractPluginToken(r) != ""
	if hasPluginTok {
		if tokErr := h.verifyOptionalPluginToken(r, claims.PluginID); tokErr != nil {
			httpx.WriteHumaOrPlainErr(w, tokErr)
			return
		}
	} else if h.Auth != nil {
		// If a browser session cookie or bearer token is present, enforce strict principal match.
		if p, authed := httpx.AuthenticateOptional(r, h.Auth); authed {
			if claims.UserID != "" && p.User.ID != claims.UserID {
				httpx.WriteJSONStatusError(w, http.StatusForbidden, "collab ticket does not belong to authenticated user")
				return
			}
			if claims.OrgID != "" && p.Org.ID != claims.OrgID {
				httpx.WriteJSONStatusError(w, http.StatusForbidden, "collab ticket does not belong to current organization")
				return
			}
		}
	}

	// Real-time permission check before upgrading to WebSocket.
	if err := h.revalidateCollabAccess(r.Context(), claims); err != nil {
		if errors.Is(err, errCollabTicketExpired) {
			httpx.WriteJSONStatusError(w, http.StatusUnauthorized, err.Error())
			return
		}
		httpx.WriteJSONStatusError(w, http.StatusForbidden, err.Error())
		return
	}

	// Default coder/websocket Origin validation rejects cross-origin & opaque ("null") sandbox origins.
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(extsdk.CollabMaxFrameBytes)

	sessionCtx, cancelSession := context.WithCancel(r.Context())
	defer cancelSession()

	var closeOnce sync.Once
	closeClient := func(code websocket.StatusCode, reason string) {
		closeOnce.Do(func() {
			_ = conn.Close(code, reason)
			cancelSession()
		})
	}
	defer closeClient(websocket.StatusNormalClosure, "collab channel closed")

	// Start periodic live ACL & expiry revalidation loop (<= 5s kick SLA).
	revalDone := make(chan struct{})
	go func() {
		defer close(revalDone)
		interval := h.collabRevalidateInterval()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		var expTimer *time.Timer
		var expCh <-chan time.Time
		if h.TicketNow == nil {
			remaining := time.Until(time.Unix(claims.ExpiresAt, 0).UTC())
			if remaining <= 0 {
				closeClient(websocket.StatusCode(extsdk.CollabCloseUnauthorized), "collab ticket expired")
				return
			}
			expTimer = time.NewTimer(remaining)
			expCh = expTimer.C
			defer expTimer.Stop()
		}

		for {
			select {
			case <-sessionCtx.Done():
				return
			case <-expCh:
				closeClient(websocket.StatusCode(extsdk.CollabCloseUnauthorized), "collab ticket expired")
				return
			case <-ticker.C:
				checkCtx, cancelCheck := context.WithTimeout(sessionCtx, 2*time.Second)
				revalErr := h.revalidateCollabAccess(checkCtx, claims)
				cancelCheck()
				if revalErr != nil {
					if errors.Is(revalErr, errCollabTicketExpired) {
						closeClient(websocket.StatusCode(extsdk.CollabCloseUnauthorized), "collab ticket expired")
					} else {
						closeClient(websocket.StatusCode(extsdk.CollabCloseForbidden), "collab permission revoked")
					}
					return
				}
			}
		}
	}()

	// Priority 1: Direct WS upstream when resolved for this plugin.
	if h.CollabUpstreamResolver != nil {
		upstreamURL, resolveErr := h.CollabUpstreamResolver(sessionCtx, claims)
		if resolveErr != nil {
			closeClient(websocket.StatusInternalError, "upstream resolve failed")
			<-revalDone
			return
		}
		if strings.TrimSpace(upstreamURL) != "" {
			if !isValidCollabUpstreamWSURL(upstreamURL) {
				closeClient(websocket.StatusPolicyViolation, "invalid collab upstream url")
				<-revalDone
				return
			}
			h.bridgeCollabUpstreamWS(sessionCtx, conn, upstreamURL, claims, closeClient)
			<-revalDone
			return
		}
	}

	// Priority 2 & 3: Wire v2 HTTP frame relay + Space-scoped plugin room hub.
	h.serveCollabRoomRelay(sessionCtx, conn, claims, closeClient)
	<-revalDone
}

func (h *Handler) bridgeCollabUpstreamWS(
	ctx context.Context,
	clientConn *websocket.Conn,
	upstreamURL string,
	claims CollabTicketClaims,
	closeClient func(websocket.StatusCode, string),
) {
	dialCtx, cancelDial := context.WithTimeout(ctx, 10*time.Second)
	upstreamConn, _, err := websocket.Dial(dialCtx, upstreamURL, &websocket.DialOptions{
		HTTPHeader: buildCollabMetadataHeaders(claims),
	})
	cancelDial()
	if err != nil {
		closeClient(websocket.StatusTryAgainLater, "collab upstream unavailable")
		return
	}
	upstreamConn.SetReadLimit(extsdk.CollabMaxFrameBytes)
	defer func() {
		_ = upstreamConn.Close(websocket.StatusNormalClosure, "client disconnected")
	}()

	bridgeCtx, cancelBridge := context.WithCancel(ctx)
	defer cancelBridge()

	var wg sync.WaitGroup
	wg.Add(2)

	// Client -> Upstream
	go func() {
		defer wg.Done()
		defer cancelBridge()
		for {
			msgType, payload, readErr := clientConn.Read(bridgeCtx)
			if readErr != nil {
				return
			}
			if len(payload) > extsdk.CollabMaxFrameBytes {
				closeClient(websocket.StatusMessageTooBig, "frame exceeds 2 MiB limit")
				return
			}
			wCtx, cancelW := context.WithTimeout(bridgeCtx, collabWriteTimeout)
			writeErr := upstreamConn.Write(wCtx, msgType, payload)
			cancelW()
			if writeErr != nil {
				return
			}
		}
	}()

	// Upstream -> Client
	go func() {
		defer wg.Done()
		defer cancelBridge()
		for {
			msgType, payload, readErr := upstreamConn.Read(bridgeCtx)
			if readErr != nil {
				if status := websocket.CloseStatus(readErr); status >= 4000 && status <= 4999 {
					closeClient(status, "upstream closed")
				}
				return
			}
			if len(payload) > extsdk.CollabMaxFrameBytes {
				closeClient(websocket.StatusMessageTooBig, "upstream frame exceeds 2 MiB limit")
				return
			}
			wCtx, cancelW := context.WithTimeout(bridgeCtx, collabWriteTimeout)
			writeErr := clientConn.Write(wCtx, msgType, payload)
			cancelW()
			if writeErr != nil {
				return
			}
		}
	}()

	<-bridgeCtx.Done()
	_ = upstreamConn.Close(websocket.StatusNormalClosure, "closing bridge")
	wg.Wait()
}

func (h *Handler) serveCollabRoomRelay(
	ctx context.Context,
	conn *websocket.Conn,
	claims CollabTicketClaims,
	closeClient func(websocket.StatusCode, string),
) {
	hub := h.ensureCollabHub()
	peer := &collabPeer{
		id:     claims.TicketID,
		claims: claims,
		sendCh: make(chan collabFrame, collabPeerOutboundQueueCap),
	}
	hub.join(claims.RoomID, peer)
	defer hub.leave(claims.RoomID, peer)

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		for {
			select {
			case <-ctx.Done():
				return
			case frame := <-peer.sendCh:
				wCtx, cancelW := context.WithTimeout(ctx, collabWriteTimeout)
				err := conn.Write(wCtx, frame.msgType, frame.data)
				cancelW()
				if err != nil {
					closeClient(websocket.StatusGoingAway, "write failed")
					return
				}
			}
		}
	}()

	for {
		msgType, payload, err := conn.Read(ctx)
		if err != nil {
			break
		}
		if len(payload) > extsdk.CollabMaxFrameBytes {
			closeClient(websocket.StatusMessageTooBig, "frame exceeds 2 MiB limit")
			break
		}

		// Optional Wire v2 plugin HTTP frame relay when plugin peer is online.
		if h.WireHub != nil {
			if _, online := h.WireHub.GetPeer(claims.PluginID); online {
				handled, shouldClose, closeCode, closeReason := h.relayFrameViaWireHTTP(ctx, hub, peer, claims, msgType, payload)
				if shouldClose {
					closeClient(closeCode, closeReason)
					break
				}
				if handled {
					continue
				}
			}
		}

		// Same-space plugin room hub transparent broadcast.
		frameCopy := append([]byte(nil), payload...)
		hub.broadcast(claims.RoomID, peer, collabFrame{
			msgType: msgType,
			data:    frameCopy,
		})
	}

	closeClient(websocket.StatusNormalClosure, "collab channel closed")
	<-writerDone
}

func wsMessageTypeString(t websocket.MessageType) string {
	if t == websocket.MessageText {
		return "text"
	}
	return "binary"
}

func parseWSMessageType(s string) websocket.MessageType {
	if strings.EqualFold(strings.TrimSpace(s), "text") {
		return websocket.MessageText
	}
	return websocket.MessageBinary
}

func decodeRelayFrame(rf extsdk.CollabRelayFrame) (collabFrame, bool) {
	if rf.PayloadBase64 == "" {
		return collabFrame{}, false
	}
	if base64.StdEncoding.DecodedLen(len(rf.PayloadBase64)) > extsdk.CollabMaxFrameBytes+4 {
		return collabFrame{}, false
	}
	raw, err := base64.StdEncoding.DecodeString(rf.PayloadBase64)
	if err != nil || len(raw) > extsdk.CollabMaxFrameBytes {
		return collabFrame{}, false
	}
	return collabFrame{
		msgType: parseWSMessageType(rf.MessageType),
		data:    raw,
	}, true
}

// relayFrameViaWireHTTP forwards an inbound collab frame to a connected Wire v2 plugin's
// POST /collab/frame route via `http.invoke`. Returns handled=false when the plugin does not
// implement `/collab/frame` (404/405/501) or disconnects, allowing transparent fallback to room hub.
func (h *Handler) relayFrameViaWireHTTP(
	ctx context.Context,
	hub *collabRoomHub,
	sender *collabPeer,
	claims CollabTicketClaims,
	msgType websocket.MessageType,
	payload []byte,
) (handled bool, shouldClose bool, closeCode websocket.StatusCode, closeReason string) {
	reqPayload := extsdk.CollabFrameRelayRequest{
		RoomID:        claims.RoomID,
		PluginID:      claims.PluginID,
		SpaceSlug:     claims.SpaceSlug,
		RelPath:       claims.RelPath,
		UserID:        claims.UserID,
		Role:          claims.Role,
		MessageType:   wsMessageTypeString(msgType),
		PayloadBase64: base64.StdEncoding.EncodeToString(payload),
	}
	bodyBytes, err := json.Marshal(reqPayload)
	if err != nil {
		return false, false, 0, ""
	}
	invokeCtx, cancel := context.WithTimeout(ctx, collabWireInvokeTimeout)
	defer cancel()

	res, err := h.WireHub.InvokeHTTP(invokeCtx, claims.PluginID, extwire.HTTPInvokeParams{
		Method: http.MethodPost,
		Path:   extsdk.CollabUpstreamPathFrame,
		Headers: map[string]string{
			"Content-Type":              "application/json",
			extsdk.HeaderCollabRoomID:    claims.RoomID,
			extsdk.HeaderCollabRole:      claims.Role,
			extsdk.HeaderCollabUserID:    claims.UserID,
			extsdk.HeaderCollabSpaceSlug: claims.SpaceSlug,
			extsdk.HeaderCollabRelPath:   claims.RelPath,
			extsdk.HeaderCollabPluginID:  claims.PluginID,
			extsdk.HeaderCollabTicketID:  claims.TicketID,
		},
		Body: bodyBytes,
		Principal: extsdk.Principal{
			UserID: claims.UserID,
			OrgID:  claims.OrgID,
			Role:   claims.UserRole,
		},
	})
	if err != nil || res == nil {
		return false, false, 0, ""
	}

	switch res.StatusCode {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		// Plugin does not implement server-side /collab/frame; fall back to room hub fan-out.
		return false, false, 0, ""
	case http.StatusForbidden:
		// Plugin policy explicitly rejected this frame (e.g. viewer attempted mutation).
		return true, false, 0, ""
	case http.StatusUnauthorized:
		return true, true, websocket.StatusCode(extsdk.CollabCloseUnauthorized), "plugin rejected unauthorized frame"
	}

	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return true, false, 0, ""
	}

	var parsed extsdk.CollabFrameRelayResponse
	if len(res.Body) > 0 && json.Unmarshal(res.Body, &parsed) == nil {
		if parsed.Close {
			code := websocket.StatusCode(extsdk.CollabCloseForbidden)
			if parsed.CloseCode >= 4000 && parsed.CloseCode <= 4999 {
				code = websocket.StatusCode(parsed.CloseCode)
			}
			reason := strings.TrimSpace(parsed.Error)
			if reason == "" {
				reason = "closed by plugin policy"
			}
			return true, true, code, reason
		}
		for _, rf := range parsed.ReplyFrames {
			if f, ok := decodeRelayFrame(rf); ok {
				select {
				case sender.sendCh <- f:
				default:
				}
			}
		}
		if parsed.Accepted != nil && !*parsed.Accepted {
			return true, false, 0, ""
		}
		if len(parsed.BroadcastFrames) > 0 {
			for _, bf := range parsed.BroadcastFrames {
				if f, ok := decodeRelayFrame(bf); ok {
					hub.broadcast(claims.RoomID, sender, f)
				}
			}
			return true, false, 0, ""
		}
	}

	// Default on 2xx without custom broadcast_frames: fan out original frame to room peers.
	hub.broadcast(claims.RoomID, sender, collabFrame{
		msgType: msgType,
		data:    append([]byte(nil), payload...),
	})
	return true, false, 0, ""
}
