package runtime

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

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
}

// NewUISlotRegistry creates an empty UISlotRegistry.
func NewUISlotRegistry() *UISlotRegistry {
	return &UISlotRegistry{
		byID: make(map[uint64]registeredUISlot),
	}
}

// Register adds a UI slot contribution and returns its registration ID.
func (ur *UISlotRegistry) Register(pluginSlug string, slot extsdk.UISlotContribution) (uint64, error) {
	if slot.PluginSlug == "" {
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
