package runtime

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	// ErrInvalidResolver is returned when registering a nil ResourceResolver.
	ErrInvalidResolver = errors.New("runtime: resource resolver must not be nil")
	// ErrResolverNotFound is returned when no active resolver matches an fdb:// URI.
	ErrResolverNotFound = errors.New("runtime: resource resolver not found")
	// ErrResolverConflict is returned when a plugin attempts to shadow a provider owned by another plugin or host.
	ErrResolverConflict = errors.New("runtime: resource resolver provider already owned")
)

type registeredResolver struct {
	id         uint64
	pluginSlug string
	providers  []string
	resolver   extsdk.ResourceResolver
}

type resolverSnapshot struct {
	version    uint64
	byProvider map[string][]*registeredResolver
	wildcard   []*registeredResolver
	providers  []string
}

// ResolverRegistry is a lock-free atomic.Pointer dispatch table for fdb://<space>/<provider>/...
// ResourceResolvers providing O(1) map lookup by provider name with zero locks on read.
type ResolverRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	version uint64
	byID    map[uint64]*registeredResolver
	order   []uint64
	snap    atomic.Pointer[resolverSnapshot]
}

// NewResolverRegistry creates an empty lock-free ResolverRegistry.
func NewResolverRegistry() *ResolverRegistry {
	rr := &ResolverRegistry{
		byID: make(map[uint64]*registeredResolver),
	}
	rr.snap.Store(&resolverSnapshot{
		byProvider: make(map[string][]*registeredResolver),
	})
	return rr
}

// Register binds r to one or more canonical fdb:// provider keys (e.g. "tables", "meetings",
// "ext:meetings", "vfs", "kb"). Passing an empty providers slice registers r as a wildcard
// fallback resolver evaluated only when provider-keyed resolvers do not match.
func (rr *ResolverRegistry) Register(pluginSlug string, providers []string, r extsdk.ResourceResolver) (uint64, error) {
	if r == nil {
		return 0, ErrInvalidResolver
	}

	seen := make(map[string]struct{}, len(providers))
	normProviders := make([]string, 0, len(providers))
	for _, p := range providers {
		norm := strings.ToLower(strings.TrimSpace(p))
		if norm == "" {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		normProviders = append(normProviders, norm)
	}

	rr.mu.Lock()
	defer rr.mu.Unlock()

	if pluginSlug != "" {
		for _, p := range normProviders {
			for _, existing := range rr.byID {
				if existing.pluginSlug == pluginSlug {
					continue
				}
				for _, ep := range existing.providers {
					if ep == p {
						return 0, fmt.Errorf("%w: %q (owned by %q)", ErrResolverConflict, p, existing.pluginSlug)
					}
				}
			}
		}
	}

	rr.nextID++
	id := rr.nextID
	rr.byID[id] = &registeredResolver{
		id:         id,
		pluginSlug: pluginSlug,
		providers:  normProviders,
		resolver:   r,
	}
	rr.order = append(rr.order, id)
	rr.publishLocked()
	return id, nil
}

// Unregister removes a previously registered ResourceResolver. Safe and idempotent.
func (rr *ResolverRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	rr.mu.Lock()
	defer rr.mu.Unlock()

	if _, ok := rr.byID[id]; !ok {
		return
	}
	delete(rr.byID, id)
	for i, oid := range rr.order {
		if oid == id {
			rr.order = append(rr.order[:i], rr.order[i+1:]...)
			break
		}
	}
	rr.publishLocked()
}

// Resolve dispatches uri to the matching ResourceResolver in O(1) map lookup time without locks.
// If a matching resolver returns a non-nil error (other than ErrResolverNotFound), that error
// (such as authorization denial) is propagated immediately.
func (rr *ResolverRegistry) Resolve(
	ctx context.Context,
	principal extsdk.Principal,
	uri extsdk.ResourceURI,
) (*extsdk.ResolvedResource, error) {
	snap := rr.snap.Load()
	providerKey := uri.Provider
	// Fast path: most canonical URIs already carry lowercase provider names (0 allocs).
	candidates := snap.byProvider[providerKey]
	if len(candidates) == 0 && providerKey != "" {
		lower := strings.ToLower(strings.TrimSpace(providerKey))
		if lower != providerKey {
			candidates = snap.byProvider[lower]
		}
		if len(candidates) == 0 {
			if strings.HasPrefix(lower, "ext:") {
				bare := strings.TrimPrefix(lower, "ext:")
				for _, c := range snap.byProvider[bare] {
					if c.pluginSlug != "" {
						candidates = append(candidates, c)
					}
				}
			} else {
				candidates = snap.byProvider["ext:"+lower]
			}
		}
	}

	for _, cand := range candidates {
		if !cand.resolver.CanResolve(uri) {
			// Also allow matching when the URI omits or includes the `ext:` prefix alias.
			altURI := uri
			lower := strings.ToLower(strings.TrimSpace(uri.Provider))
			if strings.HasPrefix(lower, "ext:") {
				altURI.Provider = strings.TrimPrefix(lower, "ext:")
			} else if lower != "" {
				altURI.Provider = "ext:" + lower
			}
			if altURI.Provider == uri.Provider || !cand.resolver.CanResolve(altURI) {
				continue
			}
		}
		res, err := cand.resolver.ResolveResource(ctx, principal, uri)
		if err != nil {
			if errors.Is(err, ErrResolverNotFound) {
				continue
			}
			return nil, err
		}
		if res != nil {
			return res, nil
		}
	}

	for _, cand := range snap.wildcard {
		if !cand.resolver.CanResolve(uri) {
			continue
		}
		res, err := cand.resolver.ResolveResource(ctx, principal, uri)
		if err != nil {
			if errors.Is(err, ErrResolverNotFound) {
				continue
			}
			return nil, err
		}
		if res != nil {
			return res, nil
		}
	}

	return nil, ErrResolverNotFound
}

// HasProvider reports whether at least one active resolver handles provider (lock-free).
func (rr *ResolverRegistry) HasProvider(provider string) bool {
	snap := rr.snap.Load()
	if len(snap.byProvider[provider]) > 0 {
		return true
	}
	norm := strings.ToLower(strings.TrimSpace(provider))
	if norm == "" {
		return false
	}
	if len(snap.byProvider[norm]) > 0 {
		return true
	}
	if strings.HasPrefix(norm, "ext:") {
		bare := strings.TrimPrefix(norm, "ext:")
		for _, c := range snap.byProvider[bare] {
			if c.pluginSlug != "" {
				return true
			}
		}
		return false
	}
	return len(snap.byProvider["ext:"+norm]) > 0
}

// Providers returns the sorted list of explicitly registered fdb:// provider keys (lock-free).
func (rr *ResolverRegistry) Providers() []string {
	snap := rr.snap.Load()
	out := make([]string, len(snap.providers))
	copy(out, snap.providers)
	return out
}

// Version returns the monotonically increasing snapshot version (lock-free).
func (rr *ResolverRegistry) Version() uint64 {
	return rr.snap.Load().version
}

func (rr *ResolverRegistry) publishLocked() {
	rr.version++
	byProvider := make(map[string][]*registeredResolver, len(rr.byID))
	var wildcard []*registeredResolver

	for _, id := range rr.order {
		e, ok := rr.byID[id]
		if !ok {
			continue
		}
		if len(e.providers) == 0 {
			wildcard = append(wildcard, e)
			continue
		}
		for _, p := range e.providers {
			byProvider[p] = append(byProvider[p], e)
		}
	}

	providers := make([]string, 0, len(byProvider))
	for p := range byProvider {
		providers = append(providers, p)
	}
	sort.Strings(providers)

	rr.snap.Store(&resolverSnapshot{
		version:    rr.version,
		byProvider: byProvider,
		wildcard:   wildcard,
		providers:  providers,
	})
}
