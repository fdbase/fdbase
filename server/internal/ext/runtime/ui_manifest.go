package runtime

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// EventUIManifestChanged is the CloudEvents v1.0 event type emitted whenever runtime
// module toggles or plugin lifecycle changes invalidate the dynamic UI manifest.
const EventUIManifestChanged = "ext.ui_manifest.changed"

// UIManifestChangeEvent describes an invalidation broadcast delivered to live SSE clients.
type UIManifestChangeEvent struct {
	Slug      string    `json:"slug,omitempty"`
	Enabled   bool      `json:"enabled"`
	Version   uint64    `json:"version"`
	Reason    string    `json:"reason,omitempty"`
	Timestamp time.Time `json:"timestamp"`
}

// UIManifest is the dynamically assembled, RBAC-filtered UI slot catalog returned by
// GET /api/v1/extensions/ui-manifest with a deterministic content fingerprint ETag.
type UIManifest struct {
	Version     uint64                                 `json:"version"`
	ETag        string                                 `json:"etag"`
	GeneratedAt time.Time                              `json:"generated_at"`
	Slots       map[string][]extsdk.UISlotContribution `json:"slots"`
}

type registeredUISlot struct {
	id   uint64
	slot extsdk.UISlotContribution
}

// UISlotRegistry maintains live plugin UI slot contributions and computes RBAC-filtered manifests.
type UISlotRegistry struct {
	mu      sync.RWMutex
	nextID  uint64
	version uint64
	byID    map[uint64]registeredUISlot

	subMu sync.Mutex
	subs  map[chan UIManifestChangeEvent]struct{}
}

// NewUISlotRegistry creates an empty UISlotRegistry.
func NewUISlotRegistry() *UISlotRegistry {
	return &UISlotRegistry{
		byID: make(map[uint64]registeredUISlot),
		subs: make(map[chan UIManifestChangeEvent]struct{}),
	}
}

// Version returns the current monotonically increasing UI manifest version.
func (ur *UISlotRegistry) Version() uint64 {
	ur.mu.RLock()
	defer ur.mu.RUnlock()
	return ur.version
}

// BumpVersion advances the UI manifest version to immediately invalidate ETag caches
// even when a toggled module contributes zero static UI slots.
func (ur *UISlotRegistry) BumpVersion() uint64 {
	ur.mu.Lock()
	ur.version++
	v := ur.version
	ur.mu.Unlock()
	return v
}

// Subscribe registers a non-blocking subscriber channel for live ui_manifest_changed events.
func (ur *UISlotRegistry) Subscribe() (<-chan UIManifestChangeEvent, func()) {
	ch := make(chan UIManifestChangeEvent, 16)
	ur.subMu.Lock()
	if ur.subs == nil {
		ur.subs = make(map[chan UIManifestChangeEvent]struct{})
	}
	ur.subs[ch] = struct{}{}
	ur.subMu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			ur.subMu.Lock()
			delete(ur.subs, ch)
			close(ch)
			ur.subMu.Unlock()
		})
	}
	return ch, cancel
}

// NotifyChange broadcasts a UIManifestChangeEvent to all active SSE subscribers without blocking.
func (ur *UISlotRegistry) NotifyChange(ev UIManifestChangeEvent) {
	if ev.Timestamp.IsZero() {
		ev.Timestamp = time.Now().UTC()
	}
	ur.subMu.Lock()
	for ch := range ur.subs {
		select {
		case ch <- ev:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- ev:
			default:
			}
		}
	}
	ur.subMu.Unlock()
}

// Register adds a UI slot contribution and returns its registration ID.
func (ur *UISlotRegistry) Register(pluginSlug string, slot extsdk.UISlotContribution) (uint64, error) {
	if pluginSlug != "" {
		slot.PluginSlug = pluginSlug
	}
	if err := slot.Validate(); err != nil {
		return 0, err
	}

	ur.mu.Lock()
	defer ur.mu.Unlock()

	ur.nextID++
	ur.version++
	id := ur.nextID
	ur.byID[id] = registeredUISlot{id: id, slot: slot}
	return id, nil
}

// Unregister removes a UI slot contribution. Safe and idempotent.
func (ur *UISlotRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	ur.mu.Lock()
	defer ur.mu.Unlock()

	if _, ok := ur.byID[id]; !ok {
		return
	}
	delete(ur.byID, id)
	ur.version++
}

// Build constructs an RBAC/scope-filtered UIManifest with a deterministic SHA-256 content ETag.
func (ur *UISlotRegistry) Build(_ context.Context, principal extsdk.Principal) UIManifest {
	ur.mu.RLock()
	version := ur.version
	items := make([]extsdk.UISlotContribution, 0, len(ur.byID))
	for _, entry := range ur.byID {
		s := entry.slot
		if !principal.HasMinRole(s.RequiredRole) {
			continue
		}
		if len(s.RequiredScopes) > 0 && !principal.HasAllScopes(s.RequiredScopes) {
			continue
		}
		items = append(items, s)
	}
	ur.mu.RUnlock()

	sort.Slice(items, func(i, j int) bool {
		if items[i].Slot != items[j].Slot {
			return items[i].Slot < items[j].Slot
		}
		if items[i].Order != items[j].Order {
			return items[i].Order < items[j].Order
		}
		if items[i].PluginSlug != items[j].PluginSlug {
			return items[i].PluginSlug < items[j].PluginSlug
		}
		return items[i].ID < items[j].ID
	})

	slots := make(map[string][]extsdk.UISlotContribution)
	for _, item := range items {
		slots[item.Slot] = append(slots[item.Slot], item)
	}

	// Deterministic fingerprint over the sorted filtered items so ETag is stable for 304 caching
	// and changes whenever the visible slot set changes.
	raw, _ := json.Marshal(items)
	sum := sha256.Sum256(raw)
	etag := `"sha256:` + hex.EncodeToString(sum[:16]) + `"`

	return UIManifest{
		Version:     version,
		ETag:        etag,
		GeneratedAt: time.Now().UTC(),
		Slots:       slots,
	}
}
