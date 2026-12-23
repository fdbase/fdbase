package registry

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	// ErrDuplicateSlug is returned when registering an extension whose slug is already registered.
	ErrDuplicateSlug = errors.New("extension slug already registered")
	// ErrDuplicateID is returned when registering an extension whose global ID is already registered.
	ErrDuplicateID = errors.New("extension id already registered")
	// ErrDuplicateSourceProvider is returned when two extensions claim the same source provider.
	ErrDuplicateSourceProvider = errors.New("source provider already registered")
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
	Slots        []extsdk.SlotType    `json:"slots"`
	Manifest     *extsdk.Manifest     `json:"manifest"`
	Health       extsdk.HealthStatus  `json:"health"`
	RegisteredAt time.Time            `json:"registered_at"`
}

// RegisteredStorage binds a virtual storage contribution to its owning extension.
type RegisteredStorage struct {
	Slug         string
	Contribution extsdk.StorageContribution
	Extension    extsdk.Extension        // nil for manifest-only external plugins
	Impl         extsdk.StorageExtension // nil if non-Go external plugin
}

// RegisteredSource binds a knowledge source contribution to its owning extension.
type RegisteredSource struct {
	Slug         string
	Contribution extsdk.SourceContribution
	Extension    extsdk.Extension       // nil for manifest-only external plugins
	Impl         extsdk.SourceExtension // nil if non-Go external plugin
}

// RegisteredOperator binds a processing/ingestion operator contribution to its owning extension.
type RegisteredOperator struct {
	Slug         string
	Contribution extsdk.OperatorContribution
	Extension    extsdk.Extension         // nil for manifest-only external plugins
	Impl         extsdk.OperatorExtension // nil if non-Go external plugin
}

// RegisteredHarness binds an Agent harness/engine contribution to its owning extension.
type RegisteredHarness struct {
	Slug         string
	Contribution extsdk.HarnessContribution
	Extension    extsdk.Extension        // nil for manifest-only external plugins
	Impl         extsdk.HarnessExtension // nil if non-Go external plugin
}

// RegisteredChannel binds a channel contribution to its owning plugin.
type RegisteredChannel struct {
	Slug         string
	Transport    extsdk.TransportType
	Contribution extsdk.ChannelContribution
	Extension    extsdk.Extension
	Impl         extsdk.ChannelExtension
}

// RegisteredTool binds a tool/MCP/skill contribution to its owning plugin.
type RegisteredTool struct {
	Slug         string
	Contribution extsdk.ToolContribution
	Extension    extsdk.Extension
	Impl         extsdk.ToolExtension
}

// RegisteredPanel binds a ui.panel contribution to its owning extension.
type RegisteredPanel struct {
	Slug      string
	Panel     extsdk.UIPanelContribution
	Extension extsdk.Extension
}

// RegisteredAction binds a ui.action contribution to its owning extension.
type RegisteredAction struct {
	Slug      string
	Action    extsdk.UIActionContribution
	Extension extsdk.Extension
}

// RegisteredApp binds a full-stack app contribution to its owning extension.
type RegisteredApp struct {
	Slug         string
	Contribution extsdk.AppContribution
	Extension    extsdk.Extension
	Impl         extsdk.AppExtension
}

// EventSubscriber binds an extension subscribing to a CloudEvents pattern.
type EventSubscriber struct {
	Slug      string
	Patterns  []string
	Extension extsdk.Extension
	Handler   extsdk.EventHandler // nil if external transport handles delivery
}

type entry struct {
	manifest     *extsdk.Manifest
	ext          extsdk.Extension
	probe        HealthProbe
	health       extsdk.HealthStatus
	registeredAt time.Time
}

// Registry is a concurrency-safe manifest, capability-slot, and lifecycle health registry
// focused on the standalone FDBase plugin ecosystem (sidecar, container, and declarative packs),
// while retaining compatibility with Go extsdk.Extension registrations.
type Registry struct {
	mu              sync.RWMutex
	bySlug          map[string]*entry
	byID            map[string]string // id -> slug
	sourceProviders map[string]string // provider -> slug
}

// New creates an empty Registry.
func New() *Registry {
	return &Registry{
		bySlug:          make(map[string]*entry),
		byID:            make(map[string]string),
		sourceProviders: make(map[string]string),
	}
}

// RegisterManifest validates and registers a standalone external plugin (sidecar, container,
// or declarative pack) directly from its fdbase-extension.json manifest without requiring an
// in-process Go extsdk.Extension wrapper.
func (r *Registry) RegisterManifest(manifest *extsdk.Manifest, probe HealthProbe) error {
	return r.registerEntry(manifest, nil, probe, false)
}

// UpsertManifest registers a standalone plugin manifest or atomically replaces an existing
// registration with the same slug (e.g., when a Reverse WS sidecar reconnects with a new version).
func (r *Registry) UpsertManifest(manifest *extsdk.Manifest, probe HealthProbe) error {
	return r.registerEntry(manifest, nil, probe, true)
}

// Register validates and registers a Go extsdk.Extension across all slots declared in its manifest.
// Duplicate slugs, IDs, or source providers are rejected atomically.
func (r *Registry) Register(ext extsdk.Extension) error {
	if ext == nil {
		return errors.New("cannot register nil extension")
	}
	return r.registerEntry(ext.Manifest(), ext, nil, false)
}

func (r *Registry) registerEntry(m *extsdk.Manifest, ext extsdk.Extension, probe HealthProbe, replace bool) error {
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
	for _, src := range m.Contributes.Sources {
		if owner, provExists := r.sourceProviders[src.Provider]; provExists && (!replace || owner != m.Slug) {
			return fmt.Errorf("%w: %q (owned by %q)", ErrDuplicateSourceProvider, src.Provider, owner)
		}
	}

	if exists && replace {
		delete(r.byID, prev.manifest.ID)
		for _, src := range prev.manifest.Contributes.Sources {
			if r.sourceProviders[src.Provider] == m.Slug {
				delete(r.sourceProviders, src.Provider)
			}
		}
	}

	now := time.Now().UTC()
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
	}
	r.byID[m.ID] = m.Slug
	for _, src := range m.Contributes.Sources {
		r.sourceProviders[src.Provider] = m.Slug
	}
	return nil
}

// Unregister removes a plugin/extension by slug from the registry and all slot indices.
func (r *Registry) Unregister(slug string) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	e, exists := r.bySlug[slug]
	if !exists {
		return fmt.Errorf("%w: %q", ErrNotFound, slug)
	}
	delete(r.bySlug, slug)
	delete(r.byID, e.manifest.ID)
	for _, src := range e.manifest.Contributes.Sources {
		if r.sourceProviders[src.Provider] == slug {
			delete(r.sourceProviders, src.Provider)
		}
	}
	return nil
}

// Get returns a snapshot and the optional Go Extension handle (nil for manifest-registered external plugins).
func (r *Registry) Get(slug string) (EntrySnapshot, extsdk.Extension, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()

	e, ok := r.bySlug[slug]
	if !ok {
		return EntrySnapshot{}, nil, false
	}
	return snapshotOf(e), e.ext, true
}

// List returns snapshots of all registered entries sorted deterministically by slug.
func (r *Registry) List() []EntrySnapshot {
	r.mu.RLock()
	defer r.mu.RUnlock()

	out := make([]EntrySnapshot, 0, len(r.bySlug))
	for _, e := range r.bySlug {
		out = append(out, snapshotOf(e))
	}
	sortSnapshots(out)
	return out
}

// ListExternal returns snapshots of standalone external plugins (sidecar, container, declarative),
// excluding in-process builtin modules.
func (r *Registry) ListExternal() []EntrySnapshot {
	r.mu.RLock()
	defer r.mu.RUnlock()

	out := make([]EntrySnapshot, 0, len(r.bySlug))
	for _, e := range r.bySlug {
		if e.manifest.Runtime.Tier == extsdk.TierInProcess {
			continue
		}
		out = append(out, snapshotOf(e))
	}
	sortSnapshots(out)
	return out
}

// ListByTier returns snapshots of all entries matching the requested RuntimeTier.
func (r *Registry) ListByTier(tier extsdk.RuntimeTier) []EntrySnapshot {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []EntrySnapshot
	for _, e := range r.bySlug {
		if e.manifest.Runtime.Tier == tier {
			out = append(out, snapshotOf(e))
		}
	}
	sortSnapshots(out)
	return out
}

// BySlot returns snapshots of all registered entries contributing to the requested orthogonal slot.
func (r *Registry) BySlot(slot extsdk.SlotType) []EntrySnapshot {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []EntrySnapshot
	for _, e := range r.bySlug {
		for _, s := range e.manifest.ContributedSlots() {
			if s == slot {
				out = append(out, snapshotOf(e))
				break
			}
		}
	}
	sortSnapshots(out)
	return out
}

// Storages returns all contributions in the "storage" slot.
func (r *Registry) Storages() []RegisteredStorage {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredStorage
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.StorageExtension)
		for _, c := range e.manifest.Contributes.Storages {
			out = append(out, RegisteredStorage{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl})
		}
	}
	return out
}

// StorageByProvider finds the first registered storage contribution matching provider.
func (r *Registry) StorageByProvider(provider string) (RegisteredStorage, bool) {
	provider = strings.TrimSpace(provider)
	if provider == "" {
		return RegisteredStorage{}, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()

	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.StorageExtension)
		for _, c := range e.manifest.Contributes.Storages {
			if c.Provider == provider {
				return RegisteredStorage{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl}, true
			}
		}
	}
	return RegisteredStorage{}, false
}

// Operators returns all contributions in the "operator" slot.
func (r *Registry) Operators() []RegisteredOperator {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredOperator
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.OperatorExtension)
		for _, c := range e.manifest.Contributes.Operators {
			out = append(out, RegisteredOperator{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl})
		}
	}
	return out
}

// OperatorByID finds the first registered operator contribution matching id.
func (r *Registry) OperatorByID(id string) (RegisteredOperator, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return RegisteredOperator{}, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()

	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.OperatorExtension)
		for _, c := range e.manifest.Contributes.Operators {
			if c.ID == id {
				return RegisteredOperator{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl}, true
			}
		}
	}
	return RegisteredOperator{}, false
}

// Harnesses returns all contributions in the "harness" slot.
func (r *Registry) Harnesses() []RegisteredHarness {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredHarness
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.HarnessExtension)
		for _, c := range e.manifest.Contributes.Harnesses {
			out = append(out, RegisteredHarness{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl})
		}
	}
	return out
}

// HarnessByEngine finds the first registered harness contribution matching engine (case-insensitive).
func (r *Registry) HarnessByEngine(engine string) (RegisteredHarness, bool) {
	engine = strings.TrimSpace(engine)
	if engine == "" {
		return RegisteredHarness{}, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()

	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.HarnessExtension)
		for _, c := range e.manifest.Contributes.Harnesses {
			if strings.EqualFold(c.Engine, engine) {
				return RegisteredHarness{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl}, true
			}
		}
	}
	return RegisteredHarness{}, false
}

// Sources returns all contributions in the "source" slot.
func (r *Registry) Sources() []RegisteredSource {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredSource
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.SourceExtension)
		for _, c := range e.manifest.Contributes.Sources {
			out = append(out, RegisteredSource{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl})
		}
	}
	return out
}

// SourceByProvider looks up the source contribution registered for a specific provider (e.g. "ext:git-kb").
func (r *Registry) SourceByProvider(provider string) (RegisteredSource, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()

	slug, ok := r.sourceProviders[provider]
	if !ok {
		return RegisteredSource{}, false
	}
	e, ok := r.bySlug[slug]
	if !ok {
		return RegisteredSource{}, false
	}
	impl, _ := e.ext.(extsdk.SourceExtension)
	for _, c := range e.manifest.Contributes.Sources {
		if c.Provider == provider {
			return RegisteredSource{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl}, true
		}
	}
	return RegisteredSource{}, false
}

// Channels returns all contributions in the "channel" slot.
func (r *Registry) Channels() []RegisteredChannel {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredChannel
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.ChannelExtension)
		for _, c := range e.manifest.Contributes.Channels {
			out = append(out, RegisteredChannel{
				Slug:         slug,
				Transport:    e.manifest.Runtime.Transport,
				Contribution: c,
				Extension:    e.ext,
				Impl:         impl,
			})
		}
	}
	return out
}

// ChannelByDriver finds the first registered channel contribution matching driver (case-insensitive).
func (r *Registry) ChannelByDriver(driver string) (RegisteredChannel, bool) {
	driver = strings.TrimSpace(driver)
	if driver == "" {
		return RegisteredChannel{}, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()

	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.ChannelExtension)
		for _, c := range e.manifest.Contributes.Channels {
			if strings.EqualFold(c.Driver, driver) {
				return RegisteredChannel{
					Slug:         slug,
					Transport:    e.manifest.Runtime.Transport,
					Contribution: c,
					Extension:    e.ext,
					Impl:         impl,
				}, true
			}
		}
	}
	return RegisteredChannel{}, false
}

// Tools returns all contributions in the "tool" slot.
func (r *Registry) Tools() []RegisteredTool {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredTool
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		impl, _ := e.ext.(extsdk.ToolExtension)
		for _, c := range e.manifest.Contributes.Tools {
			out = append(out, RegisteredTool{Slug: slug, Contribution: c, Extension: e.ext, Impl: impl})
		}
	}
	return out
}

// PanelsForURI routes a global fdb:// resource URI to all matching ui.panel contributions.
func (r *Registry) PanelsForURI(rawURI string) ([]RegisteredPanel, error) {
	parsed, err := extsdk.ParseURI(rawURI)
	if err != nil {
		return nil, err
	}

	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredPanel
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		if e.manifest.Contributes.UI == nil {
			continue
		}
		for _, panel := range e.manifest.Contributes.UI.Panels {
			matched, err := parsed.MatchPattern(panel.URIPattern)
			if err == nil && matched {
				out = append(out, RegisteredPanel{
					Slug:      slug,
					Panel:     panel,
					Extension: e.ext,
				})
			}
		}
	}
	return out, nil
}

// ActionsForURI routes a global fdb:// resource URI to all matching ui.action contributions.
func (r *Registry) ActionsForURI(rawURI string) ([]RegisteredAction, error) {
	parsed, err := extsdk.ParseURI(rawURI)
	if err != nil {
		return nil, err
	}

	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredAction
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		if e.manifest.Contributes.UI == nil {
			continue
		}
		for _, act := range e.manifest.Contributes.UI.Actions {
			matched, err := parsed.MatchPattern(act.Target)
			if err == nil && matched {
				out = append(out, RegisteredAction{
					Slug:      slug,
					Action:    act,
					Extension: e.ext,
				})
			}
		}
	}
	return out, nil
}

// Apps returns all contributions in the "app" slot.
func (r *Registry) Apps() []RegisteredApp {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []RegisteredApp
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		if e.manifest.Contributes.App == nil {
			continue
		}
		impl, _ := e.ext.(extsdk.AppExtension)
		out = append(out, RegisteredApp{
			Slug:         slug,
			Contribution: *e.manifest.Contributes.App,
			Extension:    e.ext,
			Impl:         impl,
		})
	}
	return out
}

// SubscribersForEvent returns all registered extensions subscribed to the given CloudEvents type.
func (r *Registry) SubscribersForEvent(eventType string) []EventSubscriber {
	if eventType == "" {
		return nil
	}

	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []EventSubscriber
	for _, slug := range r.sortedSlugsLocked() {
		e := r.bySlug[slug]
		if e.manifest.Events == nil || len(e.manifest.Events.Subscribes) == 0 {
			continue
		}
		var matchedPatterns []string
		for _, pat := range e.manifest.Events.Subscribes {
			if extsdk.MatchEventPattern(pat, eventType) {
				matchedPatterns = append(matchedPatterns, pat)
			}
		}
		if len(matchedPatterns) > 0 {
			handler, _ := e.ext.(extsdk.EventHandler)
			out = append(out, EventSubscriber{
				Slug:      slug,
				Patterns:  matchedPatterns,
				Extension: e.ext,
				Handler:   handler,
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
	for slug, status := range results {
		if current, ok := r.bySlug[slug]; ok && current == targets[slug].ref {
			current.health = status
		}
	}
	r.mu.Unlock()
	return results
}

// HealthSnapshot returns the last known HealthStatus for all registered extensions.
func (r *Registry) HealthSnapshot() map[string]extsdk.HealthStatus {
	r.mu.RLock()
	defer r.mu.RUnlock()

	out := make(map[string]extsdk.HealthStatus, len(r.bySlug))
	for slug, e := range r.bySlug {
		out[slug] = e.health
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

func (r *Registry) sortedSlugsLocked() []string {
	slugs := make([]string, 0, len(r.bySlug))
	for slug := range r.bySlug {
		slugs = append(slugs, slug)
	}
	sort.Strings(slugs)
	return slugs
}

func sortSnapshots(out []EntrySnapshot) {
	sort.Slice(out, func(i, j int) bool {
		return out[i].Slug < out[j].Slug
	})
}

func snapshotOf(e *entry) EntrySnapshot {
	return EntrySnapshot{
		Slug:         e.manifest.Slug,
		ID:           e.manifest.ID,
		Version:      e.manifest.Version,
		Tier:         e.manifest.Runtime.Tier,
		Transport:    e.manifest.Runtime.Transport,
		External:     e.manifest.Runtime.Tier != extsdk.TierInProcess,
		Slots:        e.manifest.ContributedSlots(),
		Manifest:     e.manifest,
		Health:       e.health,
		RegisteredAt: e.registeredAt,
	}
}
