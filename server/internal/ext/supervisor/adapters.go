package supervisor

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const wireWSEndpointPath = "/api/v1/ext/wire/ws"

// AuthTokenIssuer adapts Layer 1 core/auth.Service to issue and revoke single-plugin bound
// `ext:manage:<slug>` API tokens for supervised Tier 2 plugins.
type AuthTokenIssuer struct {
	Auth  *coreauth.Service
	Pool  *pgxpool.Pool
	Audit *coreops.AuditService

	// SystemActorResolver optionally overrides default active owner/admin lookup used by
	// IssueSystemPluginToken during headless startup recovery.
	SystemActorResolver func(ctx context.Context) (coreauth.User, error)

	mu     sync.Mutex
	actors map[string]coreauth.User // tokenID -> issuing owner/admin actor for clean revocation
}

var _ WireTokenIssuer = (*AuthTokenIssuer)(nil)
var _ SystemWireTokenIssuer = (*AuthTokenIssuer)(nil)

// NewAuthTokenIssuer creates a WireTokenIssuer backed by core/auth.Service.
func NewAuthTokenIssuer(authSvc *coreauth.Service) *AuthTokenIssuer {
	if authSvc == nil {
		return nil
	}
	return &AuthTokenIssuer{
		Auth:   authSvc,
		actors: make(map[string]coreauth.User),
	}
}

// WithPool attaches a PostgreSQL pool used by IssueSystemPluginToken to resolve the active
// control-plane owner/admin during headless startup recovery.
func (a *AuthTokenIssuer) WithPool(pool *pgxpool.Pool) *AuthTokenIssuer {
	if a != nil {
		a.Pool = pool
	}
	return a
}

// WithAudit attaches an AuditService for recording headless system plugin token issuances.
func (a *AuthTokenIssuer) WithAudit(audit *coreops.AuditService) *AuthTokenIssuer {
	if a != nil {
		a.Audit = audit
	}
	return a
}

func validatePluginTokenSlug(raw string) (string, error) {
	slug := strings.TrimSpace(raw)
	if slug == "" || len(slug) > 128 {
		return "", fmt.Errorf("%w: invalid plugin slug %q for wire token", ErrInvalidManifest, raw)
	}
	if strings.Contains(slug, "..") {
		return "", fmt.Errorf("%w: invalid plugin slug %q for wire token", ErrInvalidManifest, raw)
	}
	for i := 0; i < len(slug); i++ {
		c := slug[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		isSep := i > 0 && (c == '-' || c == '_' || c == '.')
		if !isLower && !isDigit && !isSep {
			return "", fmt.Errorf("%w: invalid plugin slug %q for wire token", ErrInvalidManifest, raw)
		}
	}
	return slug, nil
}

// IssuePluginToken creates an `ext:manage:<slug>` API token under the acting owner/admin principal.
func (a *AuthTokenIssuer) IssuePluginToken(ctx context.Context, slug string) (IssuedToken, error) {
	if a == nil || a.Auth == nil {
		return IssuedToken{}, ErrTokenIssuerUnavailable
	}
	normSlug, err := validatePluginTokenSlug(slug)
	if err != nil {
		return IssuedToken{}, err
	}
	p, ok := coreauth.PrincipalFromContext(ctx)
	if !ok || strings.TrimSpace(p.User.ID) == "" {
		return IssuedToken{}, fmt.Errorf("%w: authenticated owner/admin principal required to issue wire token", ErrTokenIssuerUnavailable)
	}
	scope := "ext:manage:" + normSlug
	created, err := a.Auth.CreateAPIToken(ctx, p.User, "supervisor:"+normSlug, []string{scope}, nil)
	if err != nil {
		return IssuedToken{}, err
	}
	if len(created.Token.Scopes) != 1 || created.Token.Scopes[0] != scope {
		_ = a.Auth.RevokeAPIToken(ctx, p.User, created.Token.ID)
		return IssuedToken{}, fmt.Errorf("%w: issued token scope mismatch", ErrTokenIssuerUnavailable)
	}
	a.mu.Lock()
	a.actors[created.Token.ID] = p.User
	a.mu.Unlock()
	return IssuedToken{
		ID:       created.Token.ID,
		RawToken: created.RawToken,
		Scope:    scope,
		IssuedAt: created.Token.CreatedAt,
	}, nil
}

// IssueSystemPluginToken issues a headless least-privilege `ext:manage:<slug>` Wire API token
// during control-plane startup recovery (RestoreFromDisk) without requiring an HTTP user Principal.
// Tokens are strictly bound to the single scope `ext:manage:<slug>`, persisted via core/auth's
// SHA-256 api_tokens store, and recorded in the tamper-evident audit log.
func (a *AuthTokenIssuer) IssueSystemPluginToken(ctx context.Context, slug string) (IssuedToken, error) {
	if a == nil || a.Auth == nil {
		return IssuedToken{}, ErrTokenIssuerUnavailable
	}
	normSlug, err := validatePluginTokenSlug(slug)
	if err != nil {
		return IssuedToken{}, err
	}
	actor, err := a.resolveSystemActor(ctx)
	if err != nil {
		return IssuedToken{}, err
	}
	scope := "ext:manage:" + normSlug
	created, err := a.Auth.CreateAPIToken(ctx, actor, "supervisor:system:"+normSlug, []string{scope}, nil)
	if err != nil {
		return IssuedToken{}, err
	}
	if len(created.Token.Scopes) != 1 || created.Token.Scopes[0] != scope {
		_ = a.Auth.RevokeAPIToken(ctx, actor, created.Token.ID)
		return IssuedToken{}, fmt.Errorf("%w: issued system token scope mismatch", ErrTokenIssuerUnavailable)
	}
	a.mu.Lock()
	a.actors[created.Token.ID] = actor
	a.mu.Unlock()
	if a.Audit != nil {
		a.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      actor.OrgID,
			ActorType:  "system",
			ActorID:    "plugin-supervisor",
			Action:     "ext.supervisor.system_token_issued",
			TargetType: "plugin",
			TargetID:   normSlug,
			Detail: map[string]any{
				"token_id":       created.Token.ID,
				"scope":          scope,
				"owner_actor_id": actor.ID,
				"headless_boot":  true,
			},
		})
	}
	return IssuedToken{
		ID:       created.Token.ID,
		RawToken: created.RawToken,
		Scope:    scope,
		IssuedAt: created.Token.CreatedAt,
	}, nil
}

func (a *AuthTokenIssuer) resolveSystemActor(ctx context.Context) (coreauth.User, error) {
	if a.SystemActorResolver != nil {
		actor, err := a.SystemActorResolver(ctx)
		if err != nil {
			return coreauth.User{}, fmt.Errorf("%w: %v", ErrTokenIssuerUnavailable, err)
		}
		if err := validateSystemIssuerActor(actor); err != nil {
			return coreauth.User{}, err
		}
		return actor, nil
	}
	if a.Pool == nil {
		return coreauth.User{}, fmt.Errorf("%w: database pool required to resolve system actor for headless wire token", ErrTokenIssuerUnavailable)
	}
	orgID := strings.TrimSpace(coreauth.LookupDefaultOrgIDPG(ctx, a.Pool))
	if orgID == "" {
		return coreauth.User{}, fmt.Errorf("%w: no bootstrapped organization available for headless wire token", ErrTokenIssuerUnavailable)
	}
	users, err := a.Auth.ListUsers(ctx, orgID)
	if err != nil {
		return coreauth.User{}, fmt.Errorf("%w: list organization users for headless wire token: %v", ErrTokenIssuerUnavailable, err)
	}
	var fallbackAdmin *coreauth.User
	for i := range users {
		u := users[i]
		if u.Status != coreauth.StatusActive {
			continue
		}
		if u.Role == coreauth.RoleOwner {
			return u, nil
		}
		if u.Role == coreauth.RoleAdmin && fallbackAdmin == nil {
			cp := u
			fallbackAdmin = &cp
		}
	}
	if fallbackAdmin != nil {
		return *fallbackAdmin, nil
	}
	return coreauth.User{}, fmt.Errorf("%w: no active owner/admin available for headless wire token", ErrTokenIssuerUnavailable)
}

func validateSystemIssuerActor(u coreauth.User) error {
	if strings.TrimSpace(u.ID) == "" || strings.TrimSpace(u.OrgID) == "" {
		return fmt.Errorf("%w: system actor missing user/org id", ErrTokenIssuerUnavailable)
	}
	if u.Status != "" && u.Status != coreauth.StatusActive {
		return fmt.Errorf("%w: system actor is not active", ErrTokenIssuerUnavailable)
	}
	if u.Role != coreauth.RoleOwner && u.Role != coreauth.RoleAdmin {
		return fmt.Errorf("%w: system actor must have owner or admin role", ErrTokenIssuerUnavailable)
	}
	return nil
}

// RevokePluginToken revokes a previously issued plugin Wire Token by ID.
func (a *AuthTokenIssuer) RevokePluginToken(ctx context.Context, tokenID string) error {
	if a == nil || a.Auth == nil || strings.TrimSpace(tokenID) == "" {
		return nil
	}
	var actor coreauth.User
	if p, ok := coreauth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.ID) != "" {
		actor = p.User
	}
	a.mu.Lock()
	if stored, ok := a.actors[tokenID]; ok {
		if strings.TrimSpace(actor.ID) == "" {
			actor = stored
		}
		delete(a.actors, tokenID)
	}
	a.mu.Unlock()
	if strings.TrimSpace(actor.ID) == "" {
		return nil
	}
	err := a.Auth.RevokeAPIToken(ctx, actor, tokenID)
	if errors.Is(err, coreauth.ErrNotFound) {
		return nil
	}
	return err
}

// PGSchemaIsolator adapts overlay.Store or pgxpool.Pool to provision and revoke
// kernel-enforced `app_<slug>` PostgreSQL schema credentials.
type PGSchemaIsolator struct {
	Store           *overlay.Store
	Pool            *pgxpool.Pool
	BaseDatabaseURL string
}

var _ SchemaIsolator = (*PGSchemaIsolator)(nil)

// NewPGSchemaIsolator creates a SchemaIsolator backed by overlay.Store and baseDatabaseURL.
func NewPGSchemaIsolator(store *overlay.Store, pool *pgxpool.Pool, baseDatabaseURL string) *PGSchemaIsolator {
	if (store == nil && pool == nil) || strings.TrimSpace(baseDatabaseURL) == "" {
		return nil
	}
	return &PGSchemaIsolator{
		Store:           store,
		Pool:            pool,
		BaseDatabaseURL: strings.TrimSpace(baseDatabaseURL),
	}
}

// ProvisionAppSchemaCredentials ensures `app_<slug>` isolation and rotates its SCRAM-SHA-256 login.
func (p *PGSchemaIsolator) ProvisionAppSchemaCredentials(ctx context.Context, schemaTarget string) (*overlay.AppSchemaCredentials, error) {
	if p == nil || strings.TrimSpace(p.BaseDatabaseURL) == "" {
		return nil, ErrSchemaProvisionUnavailable
	}
	if p.Store != nil {
		return p.Store.ProvisionSchemaCredentials(ctx, p.BaseDatabaseURL, schemaTarget)
	}
	if p.Pool != nil {
		return overlay.ProvisionAppSchemaCredentials(ctx, p.Pool, p.BaseDatabaseURL, schemaTarget)
	}
	return nil, ErrSchemaProvisionUnavailable
}

// RevokeAppSchemaLogin revokes LOGIN (`NOLOGIN`) for `role_app_<slug>` while preserving schema data.
func (p *PGSchemaIsolator) RevokeAppSchemaLogin(ctx context.Context, schemaTarget string) error {
	if p == nil {
		return nil
	}
	if p.Store != nil {
		return p.Store.RevokeSchemaLogin(ctx, schemaTarget)
	}
	if p.Pool != nil {
		return overlay.RevokeAppSchemaLogin(ctx, p.Pool, schemaTarget)
	}
	return nil
}

// WireHubPeerController adapts ext/wire.Hub for watchdog health checks and peer teardown.
type WireHubPeerController struct {
	Hub *extwire.Hub
}

var _ WirePeerController = (*WireHubPeerController)(nil)
var _ WirePeerDrainer = (*WireHubPeerController)(nil)

// NewWireHubPeerController creates a WirePeerController wrapping hub.
func NewWireHubPeerController(hub *extwire.Hub) *WireHubPeerController {
	if hub == nil {
		return nil
	}
	return &WireHubPeerController{Hub: hub}
}

// CheckHealth probes the connected plugin peer over ext/wire v2.
func (w *WireHubPeerController) CheckHealth(ctx context.Context, slug string) extsdk.HealthStatus {
	if w == nil || w.Hub == nil {
		return extsdk.HealthStatus{Healthy: false, State: "unhealthy", Message: "wire hub unavailable"}
	}
	return w.Hub.CheckHealth(ctx, slug)
}

// DisconnectPeer closes the active wire peer for slug, triggering Cordis LIFO Scope disposal.
func (w *WireHubPeerController) DisconnectPeer(slug string) {
	if w == nil || w.Hub == nil {
		return
	}
	if peer, ok := w.Hub.GetPeer(slug); ok && peer != nil {
		_ = peer.Close()
	}
}

// DrainAndDisconnectPeer waits for in-flight RPCs on slug's peer to finish (up to grace)
// before closing the wire transport cleanly.
func (w *WireHubPeerController) DrainAndDisconnectPeer(ctx context.Context, slug string, grace time.Duration) {
	if w == nil || w.Hub == nil {
		return
	}
	peer, ok := w.Hub.GetPeer(slug)
	if !ok || peer == nil {
		return
	}
	if grace <= 0 {
		grace = DefaultGracefulStopTimeout
	}
	if ctx == nil {
		ctx = context.Background()
	}
	drainCtx, cancel := context.WithTimeout(ctx, grace)
	defer cancel()
	_ = peer.Drain(drainCtx)
	_ = peer.Close()
}

// ParseTrustedPublicKeysCSV parses a comma-separated list of base64 Ed25519 public keys,
// logging a warning for malformed entries without aborting startup.
func ParseTrustedPublicKeysCSV(rawCSV string) []ed25519.PublicKey {
	var keys []ed25519.PublicKey
	for _, raw := range strings.Split(strings.TrimSpace(rawCSV), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if pub, err := fitout.ParsePublicKeyBase64(raw); err == nil {
			keys = append(keys, pub)
		} else {
			slog.Warn("ignoring invalid FDBASE_FITOUT_TRUSTED_PUBKEYS entry", "err", err)
		}
	}
	return keys
}

// HostOptions aggregates host control-plane dependencies for constructing a production
// PluginProcessSupervisor without bloating internal/bootstrap/.
type HostOptions struct {
	Cfg               config.Config
	Auth              *coreauth.Service
	Audit             *coreops.AuditService
	WireHub           *extwire.Hub
	OverlayStore      *overlay.Store
	DirectPool        *pgxpool.Pool
	TrustedPublicKeys   []ed25519.PublicKey
	AllowUnsigned       bool
	OnProxyTokenIssued  func(slug, rawToken string)
	OnProxyTokenRevoked func(slug string)
}

// NewFromHost constructs a production-wired PluginProcessSupervisor from host control-plane config.
func NewFromHost(opts HostOptions) *PluginProcessSupervisor {
	pluginsDir := ""
	if strings.TrimSpace(opts.Cfg.DataDir) != "" {
		pluginsDir = opts.Cfg.EffectivePluginsDir()
	}
	requireSig := !opts.AllowUnsigned && (len(opts.TrustedPublicKeys) > 0 || (strings.TrimSpace(opts.Cfg.DeployMode) != "" && opts.Cfg.DeployMode != config.DeployModeBinary))

	var tokIssuer WireTokenIssuer
	if opts.Auth != nil {
		auditSvc := opts.Audit
		if auditSvc == nil && opts.DirectPool != nil {
			auditSvc = coreops.NewAuditService(opts.DirectPool)
		}
		tokIssuer = NewAuthTokenIssuer(opts.Auth).WithPool(opts.DirectPool).WithAudit(auditSvc)
	}
	var schemaIso SchemaIsolator
	directDSN := opts.Cfg.EffectiveDirectDatabaseURL()
	if (opts.OverlayStore != nil || opts.DirectPool != nil) && directDSN != "" {
		schemaIso = NewPGSchemaIsolator(opts.OverlayStore, opts.DirectPool, directDSN)
	}
	var wireCtrl WirePeerController
	if opts.WireHub != nil {
		wireCtrl = NewWireHubPeerController(opts.WireHub)
	}

	return New(Config{
		PluginsDir:             pluginsDir,
		LocalExecEnabled:       opts.Cfg.EffectivePluginLocalExecEnabled(),
		AgentUID:               opts.Cfg.AgentUID,
		AgentGID:               opts.Cfg.AgentGID,
		PluginSupervisorSocket: opts.Cfg.PluginSupervisorSocket,
		AgentSupervisorSocket:  opts.Cfg.AgentSupervisorSocket,
		RequireDualUID:         opts.Cfg.EffectivePluginRequireDualUID(),
		WireURL:                buildLocalWireWSURL(opts.Cfg),
		WireSocketPath:         opts.Cfg.EffectiveWireSocketPath(),
		NetsecProxyURL:         opts.Cfg.EffectiveNetsecProxyURL(),
		OnProxyTokenIssued:     opts.OnProxyTokenIssued,
		OnProxyTokenRevoked:    opts.OnProxyTokenRevoked,
		HostDatabaseURL:        directDSN,
		HostMasterKey:          opts.Cfg.MasterKey,
		TrustedPublicKeys:      opts.TrustedPublicKeys,
		RequireSignature:       requireSig,
		TokenIssuer:            tokIssuer,
		SchemaIsolator:         schemaIso,
		WirePeers:              wireCtrl,
	})
}

func buildLocalWireWSURL(cfg config.Config) string {
	if gw := strings.TrimSpace(cfg.GatewayURL); gw != "" {
		if wsURL, ok := normalizeWireWSURL(gw); ok {
			return wsURL
		}
		slog.Warn("ext/supervisor: ignoring invalid FDBASE_GATEWAY_URL for wire endpoint", "gateway_url", gw)
	}
	if port, ok := normalizeListenPort(cfg.Port); ok {
		return "ws://127.0.0.1:" + port + wireWSEndpointPath
	}
	if pub := strings.TrimSpace(cfg.PublicURL); pub != "" {
		if wsURL, ok := normalizeWireWSURL(pub); ok {
			return wsURL
		}
	}
	return "ws://127.0.0.1:8080" + wireWSEndpointPath
}

func normalizeListenPort(raw string) (string, bool) {
	p := strings.TrimPrefix(strings.TrimSpace(raw), ":")
	if p == "" {
		return "", false
	}
	n, err := strconv.Atoi(p)
	if err != nil || n < 1 || n > 65535 {
		return "", false
	}
	return strconv.Itoa(n), true
}

func normalizeWireWSURL(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, " \t\r\n\x00") {
		return "", false
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil {
		return "", false
	}
	// Reject embedded credentials (userinfo) to prevent credential leakage or host confusion.
	if u.User != nil {
		return "", false
	}
	if strings.TrimSpace(u.Host) == "" || strings.TrimSpace(u.Hostname()) == "" {
		return "", false
	}
	switch strings.ToLower(strings.TrimSpace(u.Scheme)) {
	case "http", "ws":
		u.Scheme = "ws"
	case "https", "wss":
		u.Scheme = "wss"
	default:
		return "", false
	}
	// Reject path traversal segments and strip untrusted query/fragment parameters.
	for _, seg := range strings.Split(u.Path, "/") {
		if seg == ".." {
			return "", false
		}
	}
	if strings.Contains(u.RawPath, "..") {
		return "", false
	}
	u.RawQuery = ""
	u.Fragment = ""
	u.RawPath = ""

	cleanBase := strings.TrimRight(u.Path, "/")
	switch {
	case cleanBase == "" || cleanBase == "/":
		u.Path = wireWSEndpointPath
	case strings.HasSuffix(cleanBase, wireWSEndpointPath):
		u.Path = path.Clean("/" + strings.TrimPrefix(cleanBase, "/"))
	default:
		u.Path = path.Clean("/"+strings.TrimPrefix(cleanBase, "/")) + wireWSEndpointPath
	}
	return u.String(), true
}
