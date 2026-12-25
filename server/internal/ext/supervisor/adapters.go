package supervisor

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// AuthTokenIssuer adapts Layer 1 core/auth.Service to issue and revoke single-plugin bound
// `ext:manage:<slug>` API tokens for supervised Tier 2 plugins.
type AuthTokenIssuer struct {
	Auth *coreauth.Service

	mu     sync.Mutex
	actors map[string]coreauth.User // tokenID -> issuing owner/admin actor for clean revocation
}

var _ WireTokenIssuer = (*AuthTokenIssuer)(nil)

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

// IssuePluginToken creates an `ext:manage:<slug>` API token under the acting owner/admin principal.
func (a *AuthTokenIssuer) IssuePluginToken(ctx context.Context, slug string) (IssuedToken, error) {
	if a == nil || a.Auth == nil {
		return IssuedToken{}, ErrTokenIssuerUnavailable
	}
	p, ok := coreauth.PrincipalFromContext(ctx)
	if !ok || strings.TrimSpace(p.User.ID) == "" {
		return IssuedToken{}, fmt.Errorf("%w: authenticated owner/admin principal required to issue wire token", ErrTokenIssuerUnavailable)
	}
	scope := "ext:manage:" + strings.TrimSpace(slug)
	created, err := a.Auth.CreateAPIToken(ctx, p.User, "supervisor:"+slug, []string{scope}, nil)
	if err != nil {
		return IssuedToken{}, err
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
	WireHub           *extwire.Hub
	OverlayStore      *overlay.Store
	DirectPool        *pgxpool.Pool
	TrustedPublicKeys []ed25519.PublicKey
	AllowUnsigned     bool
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
		tokIssuer = NewAuthTokenIssuer(opts.Auth)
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
		PluginsDir:            pluginsDir,
		LocalExecEnabled:      opts.Cfg.EffectivePluginLocalExecEnabled(),
		AgentUID:              opts.Cfg.AgentUID,
		AgentGID:              opts.Cfg.AgentGID,
		AgentSupervisorSocket: opts.Cfg.AgentSupervisorSocket,
		RequireDualUID:        opts.Cfg.EffectiveRequireDualUID(),
		WireURL:               buildLocalWireWSURL(opts.Cfg),
		HostDatabaseURL:       directDSN,
		HostMasterKey:         opts.Cfg.MasterKey,
		TrustedPublicKeys:     opts.TrustedPublicKeys,
		RequireSignature:      requireSig,
		TokenIssuer:           tokIssuer,
		SchemaIsolator:        schemaIso,
		WirePeers:             wireCtrl,
	})
}

func buildLocalWireWSURL(cfg config.Config) string {
	port := strings.TrimSpace(cfg.Port)
	if port != "" {
		return "ws://127.0.0.1:" + port + "/api/v1/ext/wire/ws"
	}
	if pub := strings.TrimSpace(cfg.PublicURL); pub != "" {
		if u, err := url.Parse(pub); err == nil && u.Host != "" {
			scheme := "ws"
			if strings.EqualFold(u.Scheme, "https") {
				scheme = "wss"
			}
			return scheme + "://" + u.Host + "/api/v1/ext/wire/ws"
		}
	}
	return "ws://127.0.0.1:8080/api/v1/ext/wire/ws"
}
