package runtime

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	// ErrInvalidRoutePrefix is returned when mounting an empty or non-rooted route prefix.
	ErrInvalidRoutePrefix = errors.New("runtime: route prefix must start with '/'")
	// ErrRouteConflict is returned when two active mounts claim the exact same normalized prefix.
	ErrRouteConflict = errors.New("runtime: route prefix already mounted")
	// ErrRouteForbidden is returned when a plugin attempts to mount a route outside /api/v1/ext/routes/<pluginSlug>.
	ErrRouteForbidden = errors.New("runtime: route prefix outside plugin namespace")
)

type routeEntry struct {
	id         uint64
	pluginSlug string
	prefix     string
	handler    http.Handler
}

type reconnectingEntry struct {
	pluginSlug string
	prefix     string
	until      time.Time
}

type routeTable struct {
	// Sorted by descending len(prefix), then lexicographically, for longest-prefix match.
	entries      []routeEntry
	reconnecting []reconnectingEntry
}

// DynamicRouter is an immutable-snapshot HTTP prefix router backed by atomic.Pointer.
// Read requests execute completely lock-free; unmounting a route swaps in a new snapshot
// so subsequent requests immediately receive HTTP 404 (or HTTP 503 Retry-After during a
// bounded sidecar reconnect window for known plugins).
type DynamicRouter struct {
	mu           sync.Mutex
	nextID       uint64
	byID         map[uint64]routeEntry
	reconnecting map[string]reconnectingEntry
	table        atomic.Pointer[routeTable]
	notFunc      http.Handler
}

// NewDynamicRouter creates an empty DynamicRouter.
func NewDynamicRouter() *DynamicRouter {
	r := &DynamicRouter{
		byID:         make(map[uint64]routeEntry),
		reconnecting: make(map[string]reconnectingEntry),
		notFunc:      http.NotFoundHandler(),
	}
	r.table.Store(&routeTable{})
	return r
}

// Mount attaches h under prefix and returns an opaque mount ID for Unmount.
func (r *DynamicRouter) Mount(pluginSlug, prefix string, h http.Handler) (uint64, error) {
	if h == nil {
		return 0, errors.New("runtime: route handler must not be nil")
	}
	norm, err := normalizePrefix(prefix)
	if err != nil {
		return 0, err
	}
	if slug := strings.TrimSpace(pluginSlug); slug != "" {
		required := "/api/v1/ext/routes/" + slug
		if norm != required && !strings.HasPrefix(norm, required+"/") {
			return 0, fmt.Errorf("%w: plugin %q may only mount under %q, got %q", ErrRouteForbidden, slug, required, norm)
		}
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	for _, existing := range r.byID {
		if existing.prefix == norm {
			return 0, fmt.Errorf("%w: %q (owned by %q)", ErrRouteConflict, norm, existing.pluginSlug)
		}
	}

	r.nextID++
	id := r.nextID
	r.byID[id] = routeEntry{
		id:         id,
		pluginSlug: pluginSlug,
		prefix:     norm,
		handler:    h,
	}
	delete(r.reconnecting, norm)
	r.rebuildLocked()
	return id, nil
}

// MarkReconnecting registers a bounded reconnect grace window on prefix so transient sidecar
// disconnects return `503 Service Unavailable` + `Retry-After: 2` instead of a misleading `404`.
func (r *DynamicRouter) MarkReconnecting(pluginSlug, prefix string, window time.Duration) {
	if r == nil || window <= 0 {
		return
	}
	norm, err := normalizePrefix(prefix)
	if err != nil {
		return
	}
	r.mu.Lock()
	r.reconnecting[norm] = reconnectingEntry{
		pluginSlug: strings.TrimSpace(pluginSlug),
		prefix:     norm,
		until:      time.Now().UTC().Add(window),
	}
	r.rebuildLocked()
	r.mu.Unlock()
}

// ClearReconnecting removes any reconnect grace window for prefix (or all prefixes owned by pluginSlug).
func (r *DynamicRouter) ClearReconnecting(pluginSlug string) {
	if r == nil {
		return
	}
	slug := strings.TrimSpace(pluginSlug)
	r.mu.Lock()
	changed := false
	for k, v := range r.reconnecting {
		if slug == "" || v.pluginSlug == slug || k == "/api/v1/ext/routes/"+slug || k == "/apps/"+slug {
			delete(r.reconnecting, k)
			changed = true
		}
	}
	if changed {
		r.rebuildLocked()
	}
	r.mu.Unlock()
}

// Unmount removes a previously mounted route. It is safe and idempotent.
func (r *DynamicRouter) Unmount(id uint64) {
	if id == 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	if _, ok := r.byID[id]; !ok {
		return
	}
	delete(r.byID, id)
	r.rebuildLocked()
}

// MountedPrefixes returns a sorted list of active mounted route prefixes (including prefixes
// currently in a bounded sidecar reconnect grace window so /apps/<slug> middleware responds 503).
func (r *DynamicRouter) MountedPrefixes() []string {
	tbl := r.table.Load()
	if tbl == nil || (len(tbl.entries) == 0 && len(tbl.reconnecting) == 0) {
		return nil
	}
	seen := make(map[string]struct{}, len(tbl.entries)+len(tbl.reconnecting))
	out := make([]string, 0, len(tbl.entries)+len(tbl.reconnecting))
	for _, e := range tbl.entries {
		seen[e.prefix] = struct{}{}
		out = append(out, e.prefix)
	}
	now := time.Now().UTC()
	for _, rc := range tbl.reconnecting {
		if now.Before(rc.until) {
			if _, ok := seen[rc.prefix]; !ok {
				seen[rc.prefix] = struct{}{}
				out = append(out, rc.prefix)
			}
		}
	}
	sort.Strings(out)
	return out
}

// ServeHTTP dispatches to the longest matching mounted prefix lock-free, responds with
// 503 Retry-After if a known plugin is within its reconnect grace window, or 404 Not Found.
func (r *DynamicRouter) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	tbl := r.table.Load()
	if tbl != nil {
		path := req.URL.Path
		for i := range tbl.entries {
			if matchPathPrefix(path, tbl.entries[i].prefix) {
				tbl.entries[i].handler.ServeHTTP(w, req)
				return
			}
		}
		if len(tbl.reconnecting) > 0 {
			now := time.Now().UTC()
			for i := range tbl.reconnecting {
				rc := tbl.reconnecting[i]
				if now.Before(rc.until) && matchPathPrefix(path, rc.prefix) {
					w.Header().Set("X-Content-Type-Options", "nosniff")
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Retry-After", "2")
					w.WriteHeader(http.StatusServiceUnavailable)
					_ = json.NewEncoder(w).Encode(map[string]string{
						"code":        "PLUGIN_RECONNECTING",
						"error":       "plugin sidecar is temporarily reconnecting; please retry shortly",
						"plugin_slug": rc.pluginSlug,
					})
					return
				}
			}
		}
	}
	r.notFunc.ServeHTTP(w, req)
}

func (r *DynamicRouter) rebuildLocked() {
	entries := make([]routeEntry, 0, len(r.byID))
	for _, e := range r.byID {
		entries = append(entries, e)
	}
	sort.Slice(entries, func(i, j int) bool {
		if len(entries[i].prefix) != len(entries[j].prefix) {
			return len(entries[i].prefix) > len(entries[j].prefix)
		}
		return entries[i].prefix < entries[j].prefix
	})
	now := time.Now().UTC()
	reconn := make([]reconnectingEntry, 0, len(r.reconnecting))
	for k, rc := range r.reconnecting {
		if !now.Before(rc.until) {
			delete(r.reconnecting, k)
			continue
		}
		reconn = append(reconn, rc)
	}
	sort.Slice(reconn, func(i, j int) bool {
		if len(reconn[i].prefix) != len(reconn[j].prefix) {
			return len(reconn[i].prefix) > len(reconn[j].prefix)
		}
		return reconn[i].prefix < reconn[j].prefix
	})
	r.table.Store(&routeTable{entries: entries, reconnecting: reconn})
}

func normalizePrefix(prefix string) (string, error) {
	p := strings.TrimSpace(prefix)
	if p == "" || !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("%w: %q", ErrInvalidRoutePrefix, prefix)
	}
	if strings.ContainsAny(p, "\x00\r\n\\") || strings.Contains(p, "//") {
		return "", fmt.Errorf("%w: %q", ErrInvalidRoutePrefix, prefix)
	}
	rem := p[1:]
	for len(rem) > 0 {
		var seg string
		if idx := strings.IndexByte(rem, '/'); idx >= 0 {
			seg = rem[:idx]
			rem = rem[idx+1:]
		} else {
			seg = rem
			rem = ""
		}
		if seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: path traversal not allowed in %q", ErrInvalidRoutePrefix, prefix)
		}
	}
	if p != "/" {
		p = strings.TrimRight(p, "/")
	}
	return p, nil
}

// matchPathPrefix enforces path-segment boundaries so "/api/v1/foo" matches
// "/api/v1/foo" and "/api/v1/foo/bar", but does NOT match "/api/v1/foobar".
func matchPathPrefix(path, prefix string) bool {
	if prefix == "/" {
		return strings.HasPrefix(path, "/")
	}
	if !strings.HasPrefix(path, prefix) {
		return false
	}
	if len(path) == len(prefix) {
		return true
	}
	return path[len(prefix)] == '/'
}
