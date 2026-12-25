package meetingswire

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/calendar"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- L2 VFSFileReader / VFSFilePathResolver Adapter ---

type vfsFileReaderAdapter struct {
	vfs *kb.VFSService
}

// BuildVFSFileReader wraps kb.VFSService into contracts.VFSFileReader (and VFSFilePathResolver).
func BuildVFSFileReader(vfs *kb.VFSService) contracts.VFSFileReader {
	if vfs == nil {
		return nil
	}
	return &vfsFileReaderAdapter{vfs: vfs}
}

func (a *vfsFileReaderAdapter) ResolveSpaceFilePathByID(ctx context.Context, spaceID, fileID string) (string, bool) {
	return a.vfs.ResolveSpaceFilePathByID(ctx, spaceID, fileID)
}

func (a *vfsFileReaderAdapter) ReadFile(ctx context.Context, spaceSlug, relPath string) ([]byte, *contracts.KBFileRef, error) {
	raw, sf, err := a.vfs.ReadFile(ctx, spaceSlug, relPath)
	if err != nil {
		return nil, nil, err
	}
	if sf == nil {
		return raw, nil, nil
	}
	return raw, &contracts.KBFileRef{
		ID:        sf.ID,
		RelPath:   sf.RelPath,
		SHA256:    sf.SHA256,
		MimeType:  sf.MimeType,
		SizeBytes: sf.SizeBytes,
	}, nil
}

// --- L2 ScopedFileTicketIssuer (real-time Space ACL + Path ACL + PluginScopes verification) ---

// ScopedFileTicketDeps holds microkernel & VFS dependencies for issuing `fdft_v1` scoped file tickets.
type ScopedFileTicketDeps struct {
	Auth          *auth.Service
	Store         storage.Store
	VFS           *kb.VFSService
	Vault         *platformcrypto.Vault
	ExtRegistry   *registry.Registry
	Container     *extruntime.Container
	PublicBaseURL string
	Now           func() time.Time
}

type scopedTicketClaimsWire struct {
	TicketID      string `json:"tid"`
	OrgID         string `json:"oid"`
	SpaceID       string `json:"sid"`
	SpaceSlug     string `json:"slug"`
	RelPath       string `json:"path"`
	PluginID      string `json:"pid"`
	UserID        string `json:"uid"`
	UserRole      string `json:"role,omitempty"`
	Mode          string `json:"mode"`
	EffectivePerm string `json:"perm"`
	SHA256        string `json:"sha256,omitempty"`
	IssuedAt      int64  `json:"iat"`
	ExpiresAt     int64  `json:"exp"`
}

type scopedFileTicketIssuer struct {
	deps ScopedFileTicketDeps
}

// BuildScopedFileTicketIssuer creates a Layer 2 ScopedFileTicketIssuer that re-verifies
// live UserRBAC ∩ SpaceACL ∩ PathACL ∩ PluginScopes on every worker execution or retry and signs
// an `fdft_v1` HMAC ticket directly consumable by `GET /api/v1/ext/vfs-stream/{ticket}`.
func BuildScopedFileTicketIssuer(deps ScopedFileTicketDeps) contracts.ScopedFileTicketIssuer {
	if deps.VFS == nil || deps.Vault == nil {
		return nil
	}
	return &scopedFileTicketIssuer{deps: deps}
}

func (i *scopedFileTicketIssuer) IssueScopedFileTicket(ctx context.Context, req contracts.ScopedFileTicketRequest) (*contracts.ScopedFileTicket, error) {
	if i == nil || i.deps.VFS == nil || i.deps.Vault == nil {
		return nil, errors.New("meetingswire: scoped file ticket issuer dependencies unavailable")
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "read"
	}
	if mode != "read" && mode != "write" {
		return nil, fmt.Errorf("meetingswire: invalid scoped ticket mode %q", req.Mode)
	}
	pluginID := strings.TrimSpace(req.PluginID)
	if pluginID == "" {
		return nil, errors.New("meetingswire: plugin_id is required for scoped file ticket")
	}

	// 1. Resolve canonical Space metadata.
	var sp storage.Space
	if i.deps.Store != nil {
		type spaceByIDGetter interface {
			GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
		}
		type spaceDetailGetter interface {
			GetSpaceDetail(ctx context.Context, spaceID string) (storage.SpaceDetail, error)
		}
		var err error
		if strings.TrimSpace(req.SpaceID) != "" {
			if getter, ok := i.deps.Store.(spaceByIDGetter); ok {
				sp, err = getter.GetSpaceByID(ctx, strings.TrimSpace(req.SpaceID))
			} else if detailGetter, ok := i.deps.Store.(spaceDetailGetter); ok {
				var detail storage.SpaceDetail
				detail, err = detailGetter.GetSpaceDetail(ctx, strings.TrimSpace(req.SpaceID))
				if err == nil {
					sp = storage.Space{
						ID:    detail.ID,
						OrgID: strings.TrimSpace(req.OrgID),
						Slug:  detail.Slug,
						Name:  detail.Name,
						Kind:  detail.Kind,
					}
				}
			} else if strings.TrimSpace(req.SpaceSlug) != "" {
				sp, err = i.deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(req.OrgID), strings.TrimSpace(req.SpaceSlug))
			}
		} else if strings.TrimSpace(req.SpaceSlug) != "" {
			sp, err = i.deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(req.OrgID), strings.TrimSpace(req.SpaceSlug))
		}
		if err != nil {
			return nil, fmt.Errorf("meetingswire: resolve space for ticket: %w", err)
		}
	} else {
		sp = storage.Space{
			ID:    strings.TrimSpace(req.SpaceID),
			OrgID: strings.TrimSpace(req.OrgID),
			Slug:  strings.TrimSpace(req.SpaceSlug),
		}
	}
	if sp.Slug == "" {
		sp.Slug = strings.TrimSpace(req.SpaceSlug)
	}
	if sp.ID == "" {
		sp.ID = strings.TrimSpace(req.SpaceID)
	}
	if sp.OrgID == "" {
		sp.OrgID = strings.TrimSpace(req.OrgID)
	}
	if sp.Slug == "" || sp.ID == "" {
		return nil, errors.New("meetingswire: space_id and space_slug are required for scoped file ticket")
	}

	// 2. Resolve rel_path from file_id via VFSFilePathResolver when needed.
	relPath := strings.TrimSpace(req.RelPath)
	if relPath == "" && strings.TrimSpace(req.FileID) != "" {
		resolved, ok := i.deps.VFS.ResolveSpaceFilePathByID(ctx, sp.ID, strings.TrimSpace(req.FileID))
		if !ok {
			return nil, fmt.Errorf("meetingswire: file %q not found in space %s", req.FileID, sp.ID)
		}
		relPath = resolved
	}
	if relPath == "" {
		return nil, errors.New("meetingswire: rel_path or file_id is required for scoped file ticket")
	}

	// 3. Re-verify live User status + Space ACL + KB Path ACL on EVERY execution/retry.
	requiredPerm := auth.PermRead
	if mode == "write" {
		requiredPerm = auth.PermWrite
	}
	effPerm := requiredPerm
	userID := strings.TrimSpace(req.UserID)
	userRole := strings.TrimSpace(req.UserRole)
	var deptID string

	if i.deps.Auth != nil {
		if userID == "" {
			return nil, errors.New("meetingswire: user_id required to verify space ACL for scoped file ticket")
		}
		u, err := i.deps.Auth.GetUser(ctx, userID)
		if err != nil {
			return nil, fmt.Errorf("meetingswire: verify user %s: %w", userID, err)
		}
		if u.Status != auth.StatusActive {
			return nil, fmt.Errorf("meetingswire: user %s is inactive", userID)
		}
		if sp.OrgID != "" && u.OrgID != "" && u.OrgID != sp.OrgID {
			return nil, errors.New("meetingswire: cross-organization scoped file ticket denied")
		}
		allowed, err := i.deps.Auth.CanAccessSpace(ctx, u, sp.ID, requiredPerm)
		if err != nil {
			return nil, fmt.Errorf("meetingswire: check space ACL: %w", err)
		}
		if !allowed {
			return nil, fmt.Errorf("meetingswire: user %s lacks %s permission on space %s", userID, requiredPerm, sp.Slug)
		}
		userRole = u.Role
		if u.DepartmentID != nil {
			deptID = *u.DepartmentID
		}
		if l1Perm, pErr := i.deps.Auth.EffectiveSpacePerm(ctx, u.ID, sp.ID); pErr == nil && l1Perm != "" {
			effPerm = l1Perm
		}
	}

	if pathPerm, aclErr := i.deps.VFS.EnforcePathACL(ctx, sp.ID, relPath, false, kb.CallerIdentity{
		UserID:       userID,
		DepartmentID: deptID,
		Role:         userRole,
	}, effPerm, requiredPerm); aclErr != nil {
		return nil, fmt.Errorf("meetingswire: path ACL denied for %s: %w", relPath, aclErr)
	} else if pathPerm != "" {
		effPerm = pathPerm
	}

	// 4. Verify plugin registration/scopes if ExtRegistry is configured.
	boundPlugin := pluginID
	if i.deps.ExtRegistry != nil {
		if snap, _, ok := i.deps.ExtRegistry.Get(pluginID); ok {
			if snap.Manifest != nil && len(snap.Manifest.Permissions.Scopes) > 0 && !pluginScopesAllowMode(snap.Manifest.Permissions.Scopes, mode) {
				return nil, fmt.Errorf("meetingswire: plugin %q scopes do not allow %s access", snap.Slug, mode)
			}
			boundPlugin = snap.Slug
		}
	}

	// 5. Stat target file & sign fdft_v1 ticket via Vault HMAC.
	sf, err := i.deps.VFS.StatFile(ctx, sp.Slug, relPath)
	if err != nil {
		return nil, fmt.Errorf("meetingswire: stat file %s/%s: %w", sp.Slug, relPath, err)
	}

	nowFn := i.deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().UTC()
	ttl := contracts.ClampScopedFileTicketTTL(req.TTLSeconds)
	expiresAt := now.Add(ttl)

	var tidBytes [16]byte
	if _, err := rand.Read(tidBytes[:]); err != nil {
		return nil, fmt.Errorf("meetingswire: generate ticket id: %w", err)
	}
	claims := scopedTicketClaimsWire{
		TicketID:      hex.EncodeToString(tidBytes[:]),
		OrgID:         sp.OrgID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		RelPath:       sf.RelPath,
		PluginID:      boundPlugin,
		UserID:        userID,
		UserRole:      userRole,
		Mode:          mode,
		EffectivePerm: effPerm,
		SHA256:        sf.SHA256,
		IssuedAt:      now.Unix(),
		ExpiresAt:     expiresAt.Unix(),
	}
	rawClaims, err := json.Marshal(claims)
	if err != nil {
		return nil, fmt.Errorf("meetingswire: marshal ticket claims: %w", err)
	}
	signingInput := "fdft_v1." + base64.RawURLEncoding.EncodeToString(rawClaims)
	mac, err := i.deps.Vault.HMACSign(platformcrypto.DomainScopedFileTicket, []byte(signingInput))
	if err != nil {
		return nil, fmt.Errorf("meetingswire: sign scoped ticket: %w", err)
	}
	ticket := signingInput + "." + base64.RawURLEncoding.EncodeToString(mac)

	streamPath := "/api/v1/ext/vfs-stream/" + ticket
	if base := strings.TrimRight(strings.TrimSpace(i.deps.PublicBaseURL), "/"); base != "" {
		streamPath = base + streamPath
	}
	return &contracts.ScopedFileTicket{
		Ticket:    ticket,
		StreamURL: streamPath,
		ExpiresAt: expiresAt,
		SpaceSlug: sp.Slug,
		RelPath:   sf.RelPath,
		PluginID:  boundPlugin,
		SHA256:    sf.SHA256,
		SizeBytes: sf.SizeBytes,
		MimeType:  sf.MimeType,
	}, nil
}

func pluginScopesAllowMode(scopes []string, mode string) bool {
	for _, raw := range scopes {
		s := strings.ToLower(strings.TrimSpace(raw))
		if s == "*" || s == "space:*" || s == "spaces:*" || s == "kb:*" || s == "vfs:*" || s == "files:*" {
			return true
		}
		if mode == "read" && (s == "read" || s == "space:read" || s == "spaces:read" || s == "kb:read" || s == "vfs:read" || s == "files:read") {
			return true
		}
		if mode == "write" && (s == "write" || s == "space:write" || s == "spaces:write" || s == "kb:write" || s == "vfs:write" || s == "files:write") {
			return true
		}
	}
	return false
}

// --- L2 Calendar Read-Only Attendee Closed-Set Prior Provider ---

type calendarPriorAdapter struct {
	cal *calendar.Service
}

// BuildCalendarPriorProvider wraps mod-calendar into the thin read-only L2 CalendarMeetingPriorProvider.
func BuildCalendarPriorProvider(cal *calendar.Service) contracts.CalendarMeetingPriorProvider {
	if cal == nil {
		return nil
	}
	return &calendarPriorAdapter{cal: cal}
}

func (a *calendarPriorAdapter) FindMeetingPrior(ctx context.Context, orgID, spaceID string, at time.Time, window time.Duration) (*contracts.CalendarMeetingPrior, error) {
	if a == nil || a.cal == nil || strings.TrimSpace(orgID) == "" || strings.TrimSpace(spaceID) == "" {
		return nil, nil
	}
	if at.IsZero() {
		at = time.Now().UTC()
	}
	if window <= 0 {
		window = 30 * time.Minute
	}
	occs, err := a.cal.ListEvents(ctx, calendar.ListEventsFilter{
		OrgID:    orgID,
		SpaceIDs: []string{spaceID},
		Start:    at.Add(-window),
		End:      at.Add(window),
	})
	if err != nil || len(occs) == 0 {
		return nil, err
	}

	best := occs[0]
	bestDist := absDuration(at.Sub(best.StartUTC))
	for _, occ := range occs[1:] {
		d := absDuration(at.Sub(occ.StartUTC))
		if d < bestDist {
			best = occ
			bestDist = d
		}
	}
	atts := make([]contracts.CalendarAttendeePrior, 0, len(best.Attendees))
	for _, att := range best.Attendees {
		atts = append(atts, contracts.CalendarAttendeePrior{
			Email:       att.Email,
			DisplayName: att.Name,
			Role:        att.Role,
		})
	}
	return &contracts.CalendarMeetingPrior{
		EventURI:    best.URI,
		Title:       best.Title,
		Description: best.Description,
		StartUTC:    best.StartUTC,
		EndUTC:      best.EndUTC,
		Attendees:   atts,
	}, nil
}

func absDuration(d time.Duration) time.Duration {
	if d < 0 {
		return -d
	}
	return d
}

// --- L2 Immutable Audit Recorder Adapter ---

type auditRecorderAdapter struct {
	audit *coreops.AuditService
}

// BuildAuditRecorder wraps L1 coreops.AuditService into contracts.AuditRecorder.
func BuildAuditRecorder(audit *coreops.AuditService) contracts.AuditRecorder {
	if audit == nil {
		return nil
	}
	return &auditRecorderAdapter{audit: audit}
}

func (a *auditRecorderAdapter) RecordAudit(ctx context.Context, in contracts.AuditRecordInput) error {
	if a == nil || a.audit == nil {
		return nil
	}
	return a.audit.RecordStrict(ctx, coreops.AuditWriteInput{
		OrgID:      in.OrgID,
		SpaceID:    in.SpaceID,
		ActorType:  in.ActorType,
		ActorID:    in.ActorID,
		Action:     in.Action,
		TargetType: in.TargetType,
		TargetID:   in.TargetID,
		Detail:     in.Detail,
	})
}

// --- Standard fdbase.asr/v1 Wire v2 Plugin Client ---

type wireASRPluginClient struct {
	container *extruntime.Container
	hub       *extwire.Hub
}

// BuildWireASRPluginClient discovers and invokes connected `fdbase.asr/v1` wire v2 plugins
// (such as `ext-local-asr`) through Cordis ToolRegistry (and optional direct Wire Hub fallback).
func BuildWireASRPluginClient(container *extruntime.Container, hub *extwire.Hub) meetings.ASRPluginClient {
	if container == nil && hub == nil {
		return nil
	}
	return &wireASRPluginClient{container: container, hub: hub}
}

func (c *wireASRPluginClient) Available(_ context.Context) (string, bool) {
	if c == nil {
		return "", false
	}
	if c.container != nil && c.container.Tools() != nil {
		if spec, ok := c.container.Tools().Lookup(meetings.ASRToolTranscribe); ok {
			slug := strings.TrimSpace(spec.PluginSlug)
			if slug == "" {
				slug = "ext-local-asr"
			}
			return slug, true
		}
	}
	if c.hub != nil {
		for _, slug := range c.hub.ConnectedSlugs() {
			if reg, ok := c.hub.PeerRegistration(slug); ok {
				for _, t := range reg.Tools {
					if t.Name == meetings.ASRToolTranscribe {
						return slug, true
					}
				}
			}
		}
	}
	return "", false
}

func resolveASRToolPrincipal(ctx context.Context) extsdk.Principal {
	p, ok := extsdk.PrincipalFromContext(ctx)
	if !ok {
		return extsdk.Principal{
			UserID: "system:meetings",
			Role:   extsdk.RoleMember,
			Scopes: []string{"space:read"},
		}
	}
	if strings.TrimSpace(p.UserID) == "" {
		p.UserID = "system:meetings"
	}
	if !p.HasMinRole(extsdk.RoleMember) {
		p.Role = extsdk.RoleMember
	}
	if !p.HasScope("space:read") {
		scopes := make([]string, len(p.Scopes), len(p.Scopes)+1)
		copy(scopes, p.Scopes)
		scopes = append(scopes, "space:read")
		p.Scopes = scopes
	}
	return p
}

func (c *wireASRPluginClient) invokeTool(ctx context.Context, toolName string, args any, out any) error {
	rawArgs, err := json.Marshal(args)
	if err != nil {
		return fmt.Errorf("meetingswire: marshal %s args: %w", toolName, err)
	}
	inv := extsdk.ToolInvocation{
		ToolName:  toolName,
		Arguments: rawArgs,
		Principal: resolveASRToolPrincipal(ctx),
	}

	var res *extsdk.ToolResult
	if c.container != nil && c.container.Tools() != nil {
		if _, ok := c.container.Tools().Lookup(toolName); ok {
			res, err = c.container.Tools().Execute(ctx, inv)
			if err != nil {
				return fmt.Errorf("%w: %s: %v", meetings.ErrASRFailed, toolName, err)
			}
		}
	}
	if res == nil && c.hub != nil {
		slug, ok := c.Available(ctx)
		if !ok {
			return meetings.ErrASRNotConfigured
		}
		payload, _ := json.Marshal(inv)
		rawResp, _, callErr := c.hub.Call(ctx, slug, extwire.MethodToolInvoke, payload)
		if callErr != nil {
			return fmt.Errorf("%w: wire %s: %v", meetings.ErrASRFailed, toolName, callErr)
		}
		var parsed extsdk.ToolResult
		if err := json.Unmarshal(rawResp, &parsed); err != nil {
			return fmt.Errorf("%w: decode %s tool result: %v", meetings.ErrASRFailed, toolName, err)
		}
		res = &parsed
	}
	if res == nil {
		return meetings.ErrASRNotConfigured
	}
	if res.IsError {
		msg := strings.TrimSpace(res.Content)
		if msg == "" {
			msg = toolName + " returned error"
		}
		return fmt.Errorf("%w: %s", meetings.ErrASRFailed, msg)
	}

	rawData := res.Data
	if len(rawData) == 0 || string(rawData) == "null" {
		trimmed := strings.TrimSpace(res.Content)
		if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
			rawData = json.RawMessage(trimmed)
		}
	}
	if len(rawData) == 0 {
		return fmt.Errorf("%w: %s returned empty data", meetings.ErrASRFailed, toolName)
	}
	if err := json.Unmarshal(rawData, out); err != nil {
		return fmt.Errorf("%w: decode %s data: %v", meetings.ErrASRFailed, toolName, err)
	}
	return nil
}

func (c *wireASRPluginClient) Transcribe(ctx context.Context, req meetings.ASRPluginTranscribeRequest) (*meetings.ASRPluginTranscribeResult, error) {
	var out meetings.ASRPluginTranscribeResult
	if err := c.invokeTool(ctx, meetings.ASRToolTranscribe, req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *wireASRPluginClient) Reprocess(ctx context.Context, req meetings.ASRPluginReprocessRequest) (*meetings.ASRPluginReprocessResult, error) {
	var out meetings.ASRPluginReprocessResult
	if err := c.invokeTool(ctx, meetings.ASRToolReprocess, req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *wireASRPluginClient) ExtractVoiceprint(ctx context.Context, req meetings.ASRPluginExtractVoiceprintRequest) (*meetings.ASRPluginExtractVoiceprintResult, error) {
	var out meetings.ASRPluginExtractVoiceprintResult
	if err := c.invokeTool(ctx, meetings.ASRToolExtractVoiceprint, req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *wireASRPluginClient) EvolveDiff(ctx context.Context, req meetings.ASRPluginEvolveDiffRequest) (*meetings.ASRPluginEvolveDiffResult, error) {
	var out meetings.ASRPluginEvolveDiffResult
	if err := c.invokeTool(ctx, meetings.ASRToolEvolveDiff, req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// VoiceServiceDeps bundles Layer 2 / platform wiring inputs for mod-meetings voice plugins.
type VoiceServiceDeps struct {
	Auth          *auth.Service
	Store         storage.Store
	VFS           *kb.VFSService
	Vault         *platformcrypto.Vault
	Audit         *coreops.AuditService
	ExtRegistry   *registry.Registry
	Container     *extruntime.Container
	WireHub       *extwire.Hub
	PublicBaseURL string
}

// BuildVoiceServiceOptions assembles Layer 2 VFS, scoped-ticket, audit, and ext/wire ASR options for mod-meetings.
func BuildVoiceServiceOptions(deps VoiceServiceDeps) []meetings.ServiceOption {
	var opts []meetings.ServiceOption
	if deps.VFS != nil {
		opts = append(opts,
			meetings.WithAudioDeleter(BuildAudioDeleter(deps.VFS)),
			meetings.WithVFSFileReader(BuildVFSFileReader(deps.VFS)),
		)
		if issuer := BuildScopedFileTicketIssuer(ScopedFileTicketDeps{
			Auth: deps.Auth, Store: deps.Store, VFS: deps.VFS, Vault: deps.Vault,
			ExtRegistry: deps.ExtRegistry, Container: deps.Container, PublicBaseURL: deps.PublicBaseURL,
		}); issuer != nil {
			opts = append(opts, meetings.WithScopedFileTicketIssuer(issuer))
		}
	}
	if deps.Audit != nil {
		opts = append(opts, meetings.WithAuditRecorder(BuildAuditRecorder(deps.Audit)))
	}
	if wireClient := BuildWireASRPluginClient(deps.Container, deps.WireHub); wireClient != nil {
		opts = append(opts, meetings.WithASRPluginClient(wireClient))
	}
	opts = append(opts, meetings.WithPIIRedactor(BuildPIIRedactor()))
	return opts
}
