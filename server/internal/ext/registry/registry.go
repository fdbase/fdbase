package registry

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	// ErrDuplicateSlug is returned when registering an extension whose slug is already registered.
	ErrDuplicateSlug = errors.New("extension slug already registered")
	// ErrDuplicateID is returned when registering an extension whose global ID is already registered.
	ErrDuplicateID = errors.New("extension id already registered")
	// ErrNotFound is returned when looking up or unregistering an unknown extension slug.
	ErrNotFound = errors.New("extension not found")
)

// HealthProbe dynamically queries the live health status of a standalone plugin
// (for example, invoking ReverseWSHub.CheckHealth for a sidecar channel plugin).
type HealthProbe func(ctx context.Context) extsdk.HealthStatus

// EntrySnapshot is a concurrency-safe read-only view of a registered plugin/extension.
type EntrySnapshot struct {
	Slug         string               `json:"slug"`
	ID           string               `json:"id"`
	Version      string               `json:"version"`
	Tier         extsdk.RuntimeTier   `json:"tier"`
	Transport    extsdk.TransportType `json:"transport,omitempty"`
	External     bool                 `json:"external"`
	Slots        []string             `json:"slots"`
	Manifest     *extsdk.ManifestV2   `json:"manifest"`
	Health       extsdk.HealthStatus  `json:"health"`
	RegisteredAt time.Time            `json:"registered_at"`
}

// RegisteredPanel binds a space.rightPanel / space.previewTab UI slot contribution to its owning extension.
type RegisteredPanel struct {
	Slug      string
	Panel     extsdk.UIPanelContribution
	Extension extsdk.Extension
}

// RegisteredAction binds a space.fileAction UI slot contribution to its owning extension.
type RegisteredAction struct {
	Slug      string
	Action    extsdk.UIActionContribution
	Extension extsdk.Extension
}

// EventSubscriber binds an extension subscribing to a CloudEvents pattern.
type EventSubscriber struct {
	Slug      string
	Patterns  []string
	Extension extsdk.Extension
	Handler   extsdk.EventHandler // nil if external transport handles delivery
}

type entry struct {
	manifest     *extsdk.ManifestV2
	ext          extsdk.Extension
	probe        HealthProbe
	health       extsdk.HealthStatus
	registeredAt time.Time
	slots        []string
}

type snapshotEntry struct {
	snap EntrySnapshot
	ext  extsdk.Extension
}

type indexedPanel = indexedPatternItem[RegisteredPanel]
type indexedAction = indexedPatternItem[RegisteredAction]

type wildcardEventEntry struct {
	slug     string
	patterns []string
	ext      extsdk.Extension
	handler  extsdk.EventHandler
}

// registrySnapshot is an immutable, lock-free read-optimized projection of Registry.
type registrySnapshot struct {
	bySlug       map[string]snapshotEntry
	ordered      []EntrySnapshot
	external     []EntrySnapshot
	byTier       map[extsdk.RuntimeTier][]EntrySnapshot
	byCapability map[string][]EntrySnapshot

	panelsByProvider  map[string][]indexedPanel
	wildcardPanels    []indexedPanel
	actionsByProvider map[string][]indexedAction
	wildcardActions   []indexedAction

	exactEventSubs    map[string][]EventSubscriber
	wildcardEventSubs []wildcardEventEntry
}

// Registry is a concurrency-safe ManifestV2, capability, URI-panel/action, and lifecycle health
// registry for standalone external plugins (sidecar, container, declarative) and in-process Go modules.
type Registry struct {
	mu     sync.RWMutex
	bySlug map[string]*entry
	byID   map[string]string // id -> slug
	snap   atomic.Pointer[registrySnapshot]
}

// New creates an empty Registry.
func New() *Registry {
	r := &Registry{
		bySlug: make(map[string]*entry),
		byID:   make(map[string]string),
	}
	r.rebuildSnapshotLocked()
	return r
}

// RegisterManifest validates and registers a standalone external plugin (sidecar, container,
// or declarative pack) directly from its fdbase-extension.json v2 manifest.
func (r *Registry) RegisterManifest(manifest *extsdk.ManifestV2, probe HealthProbe) error {
	return r.registerEntry(manifest, nil, probe, false)
}

// UpsertManifest registers a standalone plugin manifest or atomically replaces an existing
// registration with the same slug (e.g., when a Reverse WS sidecar reconnects with a new version).
func (r *Registry) UpsertManifest(manifest *extsdk.ManifestV2, probe HealthProbe) error {
	return r.registerEntry(manifest, nil, probe, true)
}

// Register validates and registers a Go extsdk.Extension from its ManifestV2.
// Duplicate slugs or IDs are rejected atomically.
func (r *Registry) Register(ext extsdk.Extension) error {
	if ext == nil {
		return errors.New("cannot register nil extension")
	}
	return r.registerEntry(ext.Manifest(), ext, nil, false)
}

func (r *Registry) registerEntry(m *extsdk.ManifestV2, ext extsdk.Extension, probe HealthProbe, replace bool) error {
	if m == nil {
		return errors.New("extension manifest is nil")
	}
	if err := m.Validate(); err != nil {
		return fmt.Errorf("invalid manifest for extension %q: %w", m.Slug, err)
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	prev, exists := r.bySlug[m.Slug]
	if exists && !replace {
		return fmt.Errorf("%w: %q", ErrDuplicateSlug, m.Slug)
	}
	if existingSlug, idExists := r.byID[m.ID]; idExists && (!replace || existingSlug != m.Slug) {
		return fmt.Errorf("%w: %q (owned by %q)", ErrDuplicateID, m.ID, existingSlug)
	}

	if exists && replace {
		delete(r.byID, prev.manifest.ID)
	}

	now := time.Now().UTC()
	slots := make([]string, 0, len(m.Provides))
	for _, p := range m.Provides {
		if p != "" {
			slots = append(slots, p)
		}
	}
	r.bySlug[m.Slug] = &entry{
		manifest: m,
		ext:      ext,
		probe:    probe,
		health: extsdk.HealthStatus{
			Healthy:   true,
			State:     "registered",
			CheckedAt: now,
		},
		registeredAt: now,
		slots:        slots,
	}
	r.byID[m.ID] = m.Slug
	r.rebuildSnapshotLocked()
	return nil
}

// Unregister removes a plugin/extension by slug from the registry and all indices.
func (r *Registry) Unregister(slug string) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	e, exists := r.bySlug[slug]
	if !exists {
		return fmt.Errorf("%w: %q", ErrNotFound, slug)
	}
	delete(r.bySlug, slug)
	delete(r.byID, e.manifest.ID)
	r.rebuildSnapshotLocked()
	return nil
}

func cloneEntrySnapshot(es EntrySnapshot) EntrySnapshot {
	if len(es.Slots) > 0 {
		es.Slots = append([]string(nil), es.Slots...)
	} else {
		es.Slots = []string{}
	}
	return es
}

func cloneEntrySnapshots(src []EntrySnapshot) []EntrySnapshot {
	if len(src) == 0 {
		return nil
	}
	out := make([]EntrySnapshot, len(src))
	for i := range src {
		out[i] = cloneEntrySnapshot(src[i])
	}
	return out
}

// Get returns a snapshot and the optional Go Extension handle (nil for manifest-registered external plugins).
func (r *Registry) Get(slug string) (EntrySnapshot, extsdk.Extension, bool) {
	snap := r.snap.Load()
	se, ok := snap.bySlug[slug]
	if !ok {
		return EntrySnapshot{}, nil, false
	}
	return cloneEntrySnapshot(se.snap), se.ext, true
}

// List returns snapshots of all registered entries sorted deterministically by slug.
func (r *Registry) List() []EntrySnapshot {
	snap := r.snap.Load()
	if len(snap.ordered) == 0 {
		return []EntrySnapshot{}
	}
	return cloneEntrySnapshots(snap.ordered)
}

// ListExternal returns snapshots of standalone external plugins (sidecar, container, declarative),
// excluding in-process builtin modules.
func (r *Registry) ListExternal() []EntrySnapshot {
	snap := r.snap.Load()
	if len(snap.external) == 0 {
		return []EntrySnapshot{}
	}
	return cloneEntrySnapshots(snap.external)
}

// ListByTier returns snapshots of all entries matching the requested RuntimeTier.
func (r *Registry) ListByTier(tier extsdk.RuntimeTier) []EntrySnapshot {
	snap := r.snap.Load()
	return cloneEntrySnapshots(snap.byTier[tier])
}

// ByCapability returns snapshots of all registered entries providing the requested v2 capability token.
func (r *Registry) ByCapability(capToken string) []EntrySnapshot {
	snap := r.snap.Load()
	return cloneEntrySnapshots(snap.byCapability[capToken])
}

type indexedPatternItem[T any] struct {
	order   int
	pattern extsdk.CompiledURIPattern
	item    T
}

func matchIndexedPatterns[T any](parsed extsdk.ResourceURI, exact, wild []indexedPatternItem[T]) []T {
	if len(exact) == 0 && len(wild) == 0 {
		return nil
	}
	var out []T
	ei, wi := 0, 0
	for ei < len(exact) || wi < len(wild) {
		if wi >= len(wild) || (ei < len(exact) && exact[ei].order < wild[wi].order) {
			if exact[ei].pattern.Match(parsed) {
				out = append(out, exact[ei].item)
			}
			ei++
		} else {
			if wild[wi].pattern.Match(parsed) {
				out = append(out, wild[wi].item)
			}
			wi++
		}
	}
	return out
}

// PanelsForURI routes a global fdb:// resource URI to all matching space.rightPanel / space.previewTab contributions.
func (r *Registry) PanelsForURI(rawURI string) ([]RegisteredPanel, error) {
	parsed, err := extsdk.ParseURI(rawURI)
	if err != nil {
		return nil, err
	}
	snap := r.snap.Load()
	return matchIndexedPatterns(parsed, snap.panelsByProvider[parsed.Provider], snap.wildcardPanels), nil
}

// ActionsForURI routes a global fdb:// resource URI to all matching space.fileAction contributions.
func (r *Registry) ActionsForURI(rawURI string) ([]RegisteredAction, error) {
	parsed, err := extsdk.ParseURI(rawURI)
	if err != nil {
		return nil, err
	}
	snap := r.snap.Load()
	return matchIndexedPatterns(parsed, snap.actionsByProvider[parsed.Provider], snap.wildcardActions), nil
}

// SubscribersForEvent returns all registered extensions subscribed to the given CloudEvents type.
func (r *Registry) SubscribersForEvent(eventType string) []EventSubscriber {
	if eventType == "" {
		return nil
	}

	snap := r.snap.Load()
	if subs, ok := snap.exactEventSubs[eventType]; ok {
		out := make([]EventSubscriber, len(subs))
		for i := range subs {
			out[i] = subs[i]
			if len(subs[i].Patterns) > 0 {
				out[i].Patterns = append([]string(nil), subs[i].Patterns...)
			}
		}
		return out
	}

	if len(snap.wildcardEventSubs) == 0 {
		return nil
	}
	var out []EventSubscriber
	for i := range snap.wildcardEventSubs {
		w := &snap.wildcardEventSubs[i]
		var matched []string
		for _, pat := range w.patterns {
			if extsdk.MatchEventPattern(pat, eventType) {
				matched = append(matched, pat)
			}
		}
		if len(matched) > 0 {
			out = append(out, EventSubscriber{
				Slug:      w.slug,
				Patterns:  matched,
				Extension: w.ext,
				Handler:   w.handler,
			})
		}
	}
	return out
}

// CheckHealth probes an extension's HealthProbe (for standalone plugins) or ext.Health(ctx)
// without holding the registry lock during the probe, then stores and returns the latest HealthStatus.
func (r *Registry) CheckHealth(ctx context.Context, slug string) (extsdk.HealthStatus, error) {
	r.mu.RLock()
	e, ok := r.bySlug[slug]
	if !ok {
		r.mu.RUnlock()
		return extsdk.HealthStatus{}, fmt.Errorf("%w: %q", ErrNotFound, slug)
	}
	probe := e.probe
	ext := e.ext
	cached := e.health
	r.mu.RUnlock()

	status := probeEntryHealth(ctx, probe, ext, cached)

	r.mu.Lock()
	if current, exists := r.bySlug[slug]; exists && current == e {
		current.health = status
		r.rebuildSnapshotLocked()
	}
	r.mu.Unlock()
	return status, nil
}

// SetHealth updates the tracked health status for an extension (e.g., from Reverse WS heartbeats).
func (r *Registry) SetHealth(slug string, status extsdk.HealthStatus) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	e, ok := r.bySlug[slug]
	if !ok {
		return fmt.Errorf("%w: %q", ErrNotFound, slug)
	}
	if status.CheckedAt.IsZero() {
		status.CheckedAt = time.Now().UTC()
	}
	e.health = status
	r.rebuildSnapshotLocked()
	return nil
}

// CheckAllHealth probes every registered extension and returns a slug -> HealthStatus map.
func (r *Registry) CheckAllHealth(ctx context.Context) map[string]extsdk.HealthStatus {
	type target struct {
		ref    *entry
		probe  HealthProbe
		ext    extsdk.Extension
		cached extsdk.HealthStatus
	}

	r.mu.RLock()
	targets := make(map[string]target, len(r.bySlug))
	for slug, e := range r.bySlug {
		targets[slug] = target{ref: e, probe: e.probe, ext: e.ext, cached: e.health}
	}
	r.mu.RUnlock()

	results := make(map[string]extsdk.HealthStatus, len(targets))
	for slug, t := range targets {
		results[slug] = probeEntryHealth(ctx, t.probe, t.ext, t.cached)
	}

	r.mu.Lock()
	changed := false
	for slug, status := range results {
		if current, ok := r.bySlug[slug]; ok && current == targets[slug].ref {
			current.health = status
			changed = true
		}
	}
	if changed {
		r.rebuildSnapshotLocked()
	}
	r.mu.Unlock()
	return results
}

// HealthSnapshot returns the last known HealthStatus for all registered extensions.
func (r *Registry) HealthSnapshot() map[string]extsdk.HealthStatus {
	snap := r.snap.Load()
	out := make(map[string]extsdk.HealthStatus, len(snap.ordered))
	for _, s := range snap.ordered {
		out[s.Slug] = s.Health
	}
	return out
}

func probeEntryHealth(ctx context.Context, probe HealthProbe, ext extsdk.Extension, cached extsdk.HealthStatus) extsdk.HealthStatus {
	var status extsdk.HealthStatus
	switch {
	case probe != nil:
		status = probe(ctx)
	case ext != nil:
		status = ext.Health(ctx)
	default:
		status = cached
	}
	if status.CheckedAt.IsZero() {
		status.CheckedAt = time.Now().UTC()
	}
	return status
}

func extractPatternProvider(pattern string) (string, bool) {
	rest := strings.TrimPrefix(pattern, extsdk.URIScheme)
	i1 := strings.IndexByte(rest, '/')
	if i1 < 0 {
		return "", false
	}
	r1 := rest[i1+1:]
	i2 := strings.IndexByte(r1, '/')
	if i2 < 0 {
		return "", false
	}
	prov := r1[:i2]
	if prov == "" || strings.IndexByte(prov, '*') >= 0 {
		return "", false
	}
	return prov, true
}

func (r *Registry) rebuildSnapshotLocked() {
	n := len(r.bySlug)
	slugs := make([]string, 0, n)
	for slug := range r.bySlug {
		slugs = append(slugs, slug)
	}
	sort.Strings(slugs)

	snap := &registrySnapshot{
		bySlug:            make(map[string]snapshotEntry, n),
		ordered:           make([]EntrySnapshot, 0, n),
		external:          make([]EntrySnapshot, 0, n),
		byTier:            make(map[extsdk.RuntimeTier][]EntrySnapshot),
		byCapability:      make(map[string][]EntrySnapshot),
		panelsByProvider:  make(map[string][]indexedPanel),
		actionsByProvider: make(map[string][]indexedAction),
		exactEventSubs:    make(map[string][]EventSubscriber),
	}

	type eventCandidate struct {
		slug     string
		patterns []string
		ext      extsdk.Extension
		handler  extsdk.EventHandler
	}
	var allEventCandidates []eventCandidate
	exactEventKeys := make(map[string]struct{})
	panelOrder := 0
	actionOrder := 0

	for _, slug := range slugs {
		e := r.bySlug[slug]
		es := snapshotOf(e)
		snap.bySlug[slug] = snapshotEntry{snap: es, ext: e.ext}
		snap.ordered = append(snap.ordered, es)
		if e.manifest.Runtime.Tier != extsdk.TierInProcess {
			snap.external = append(snap.external, es)
		}
		snap.byTier[e.manifest.Runtime.Tier] = append(snap.byTier[e.manifest.Runtime.Tier], es)
		for _, capToken := range e.slots {
			snap.byCapability[capToken] = append(snap.byCapability[capToken], es)
		}

		for _, uiSlot := range e.manifest.UISlots {
			pat := strings.TrimSpace(uiSlot.URIPattern)
			if pat == "" {
				continue
			}
			compiled, err := extsdk.CompileURIPattern(pat)
			if err != nil {
				continue
			}
			switch uiSlot.Slot {
			case extsdk.UISlotSpaceRightPanel, extsdk.UISlotSpacePreviewTab:
				panelOrder++
				ip := indexedPanel{
					order:   panelOrder,
					pattern: compiled,
					item: RegisteredPanel{
						Slug: slug,
						Panel: extsdk.UIPanelContribution{
							ID:         uiSlot.ID,
							URIPattern: pat,
							Entry:      uiSlot.Entry,
							Title:      uiSlot.Title,
						},
						Extension: e.ext,
					},
				}
				if prov, exact := extractPatternProvider(pat); exact {
					snap.panelsByProvider[prov] = append(snap.panelsByProvider[prov], ip)
				} else {
					snap.wildcardPanels = append(snap.wildcardPanels, ip)
				}
			case extsdk.UISlotSpaceFileAction:
				actionOrder++
				ia := indexedAction{
					order:   actionOrder,
					pattern: compiled,
					item: RegisteredAction{
						Slug: slug,
						Action: extsdk.UIActionContribution{
							ID:     uiSlot.ID,
							Target: pat,
							Label:  uiSlot.Title,
							Icon:   uiSlot.Icon,
						},
						Extension: e.ext,
					},
				}
				if prov, exact := extractPatternProvider(pat); exact {
					snap.actionsByProvider[prov] = append(snap.actionsByProvider[prov], ia)
				} else {
					snap.wildcardActions = append(snap.wildcardActions, ia)
				}
			}
		}

		if e.manifest.Events != nil && len(e.manifest.Events.Subscribes) > 0 {
			handler, _ := e.ext.(extsdk.EventHandler)
			allEventCandidates = append(allEventCandidates, eventCandidate{
				slug:     slug,
				patterns: e.manifest.Events.Subscribes,
				ext:      e.ext,
				handler:  handler,
			})
			var wildPats []string
			for _, pat := range e.manifest.Events.Subscribes {
				if pat == "*" || strings.HasSuffix(pat, ".*") {
					wildPats = append(wildPats, pat)
				} else {
					exactEventKeys[pat] = struct{}{}
				}
			}
			if len(wildPats) > 0 {
				snap.wildcardEventSubs = append(snap.wildcardEventSubs, wildcardEventEntry{
					slug:     slug,
					patterns: wildPats,
					ext:      e.ext,
					handler:  handler,
				})
			}
		}
	}

	// Precompute full subscriber lists for every declared exact event type (including matching wildcards)
	// so SubscribersForEvent runs in O(1) lock-free lookup on known exact events.
	for evtType := range exactEventKeys {
		var subs []EventSubscriber
		for i := range allEventCandidates {
			cand := &allEventCandidates[i]
			var matched []string
			for _, pat := range cand.patterns {
				if extsdk.MatchEventPattern(pat, evtType) {
					matched = append(matched, pat)
				}
			}
			if len(matched) > 0 {
				subs = append(subs, EventSubscriber{
					Slug:      cand.slug,
					Patterns:  matched,
					Extension: cand.ext,
					Handler:   cand.handler,
				})
			}
		}
		if len(subs) > 0 {
			snap.exactEventSubs[evtType] = subs
		}
	}

	r.snap.Store(snap)
}

func snapshotOf(e *entry) EntrySnapshot {
	slots := append([]string(nil), e.slots...)
	if slots == nil {
		slots = []string{}
	}
	return EntrySnapshot{
		Slug:         e.manifest.Slug,
		ID:           e.manifest.ID,
		Version:      e.manifest.Version,
		Tier:         e.manifest.Runtime.Tier,
		Transport:    e.manifest.Runtime.Transport,
		External:     e.manifest.Runtime.Tier != extsdk.TierInProcess,
		Slots:        slots,
		Manifest:     e.manifest,
		Health:       e.health,
		RegisteredAt: e.registeredAt,
	}
}
