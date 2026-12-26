// Package connkit provides reusable reliability, security, and sync-state-machine primitives
// for FDBase external connectors (KB, Cloud Drive, Bitable, PM, ERP):
//   - Singleflight OAuth2 TokenCache backed by host.credential.refresh or custom refreshers
//   - Adaptive per-tenant QPS rate limiter + full-jitter Retry-After backoff
//   - Pinned-snapshot ASC keyset cursor engine with configurable lookback window
//   - TTL + writable-field SHA-256 AntiLoopGuard (replacing permanent Markdown origin tags)
//   - HITL ApprovalID + bounded idempotency WritebackGuard
//   - Streaming O(1)-memory CAS attachment uploader
package connkit

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// DefaultRefreshMargin triggers proactive OAuth2 refresh before access token expiry.
const DefaultRefreshMargin = 60 * time.Second

// TokenSet represents a cached OAuth2 access token and optional rotated refresh token.
type TokenSet struct {
	AccessToken  string
	TokenType    string
	RefreshToken string
	ExpiresAt    time.Time
	Scope        string
}

// TokenRefresher obtains a fresh TokenSet for key (e.g. credentialID or tenantID).
type TokenRefresher func(ctx context.Context, key string, force bool) (TokenSet, error)

// TokenCache deduplicates concurrent OAuth2 refreshes via singleflight, caches short-lived
// access tokens in memory, and optionally notifies callers when a refresh_token is rotated.
type TokenCache struct {
	refresher     TokenRefresher
	refreshMargin time.Duration
	now           func() time.Time
	onRotate      func(key, newRefreshToken string)

	mu     sync.RWMutex
	tokens map[string]TokenSet

	sfMu     sync.Mutex
	inFlight map[string]*sfCall
}

type sfCall struct {
	done chan struct{}
	val  TokenSet
	err  error
}

// TokenCacheOption configures TokenCache.
type TokenCacheOption func(*TokenCache)

// WithRefreshMargin sets how early before ExpiresAt a cached token is proactively refreshed.
func WithRefreshMargin(d time.Duration) TokenCacheOption {
	return func(tc *TokenCache) {
		if d >= 0 {
			tc.refreshMargin = d
		}
	}
}

// WithTokenClock overrides time.Now for deterministic tests.
func WithTokenClock(now func() time.Time) TokenCacheOption {
	return func(tc *TokenCache) {
		if now != nil {
			tc.now = now
		}
	}
}

// WithRefreshTokenRotationHook registers a callback invoked whenever an upstream OAuth2
// provider returns a rotated refresh_token so callers never lose rotated credentials.
func WithRefreshTokenRotationHook(fn func(key, newRefreshToken string)) TokenCacheOption {
	return func(tc *TokenCache) {
		tc.onRotate = fn
	}
}

// NewTokenCache builds a singleflight-protected OAuth2 TokenCache.
func NewTokenCache(refresher TokenRefresher, opts ...TokenCacheOption) *TokenCache {
	tc := &TokenCache{
		refresher:     refresher,
		refreshMargin: DefaultRefreshMargin,
		now:           func() time.Time { return time.Now().UTC() },
		tokens:        make(map[string]TokenSet),
		inFlight:      make(map[string]*sfCall),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(tc)
		}
	}
	return tc
}

// NewHostCredentialRefresher adapts wireclient.Client.HostCredentialRefresh into a TokenRefresher.
// The plugin never sees client_secret or refresh_token; only short-lived access tokens cross Wire v2.
func NewHostCredentialRefresher(client *wireclient.Client, runToken string) TokenRefresher {
	return func(ctx context.Context, credentialID string, force bool) (TokenSet, error) {
		if client == nil {
			return TokenSet{}, errors.New("connkit: wireclient is nil")
		}
		res, err := client.HostCredentialRefresh(ctx, extsdk.WireHostCredentialRefreshParams{
			RunToken:     runToken,
			CredentialID: strings.TrimSpace(credentialID),
			ForceRefresh: force,
		})
		if err != nil {
			return TokenSet{}, err
		}
		return TokenSet{
			AccessToken: res.AccessToken,
			TokenType:   res.TokenType,
			ExpiresAt:   res.ExpiresAt,
			Scope:       res.Scope,
		}, nil
	}
}

// Get returns a valid access token for key, coalescing concurrent refreshes via singleflight.
func (tc *TokenCache) Get(ctx context.Context, key string) (TokenSet, error) {
	return tc.get(ctx, key, false)
}

// ForceRefresh invalidates the cached token for key and fetches a fresh one via singleflight.
func (tc *TokenCache) ForceRefresh(ctx context.Context, key string) (TokenSet, error) {
	return tc.get(ctx, key, true)
}

// Invalidate removes key from the in-memory cache.
func (tc *TokenCache) Invalidate(key string) {
	tc.mu.Lock()
	delete(tc.tokens, key)
	tc.mu.Unlock()
}

func (tc *TokenCache) get(ctx context.Context, key string, force bool) (TokenSet, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return TokenSet{}, errors.New("connkit: token cache key is empty")
	}
	if !force {
		tc.mu.RLock()
		cached, ok := tc.tokens[key]
		tc.mu.RUnlock()
		if ok && cached.AccessToken != "" && tc.now().Add(tc.refreshMargin).Before(cached.ExpiresAt) {
			return cached, nil
		}
	}
	if tc.refresher == nil {
		return TokenSet{}, errors.New("connkit: token refresher is nil")
	}

	tc.sfMu.Lock()
	if call, running := tc.inFlight[key]; running {
		tc.sfMu.Unlock()
		select {
		case <-ctx.Done():
			return TokenSet{}, ctx.Err()
		case <-call.done:
			return call.val, call.err
		}
	}
	call := &sfCall{done: make(chan struct{})}
	tc.inFlight[key] = call
	tc.sfMu.Unlock()

	val, err := tc.refresher(ctx, key, force)
	if err == nil {
		tc.mu.Lock()
		prev := tc.tokens[key]
		if val.RefreshToken == "" && prev.RefreshToken != "" {
			val.RefreshToken = prev.RefreshToken
		}
		rotated := val.RefreshToken != "" && val.RefreshToken != prev.RefreshToken
		tc.tokens[key] = val
		tc.mu.Unlock()
		if rotated && tc.onRotate != nil {
			tc.onRotate(key, val.RefreshToken)
		}
	}

	call.val = val
	call.err = err
	close(call.done)

	tc.sfMu.Lock()
	delete(tc.inFlight, key)
	tc.sfMu.Unlock()

	return val, err
}
