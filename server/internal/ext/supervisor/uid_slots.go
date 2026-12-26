package supervisor

import (
	"errors"
	"fmt"
	"strings"
	"sync"
)

const (
	// DefaultDynamicUIDBase is the starting UID for per-plugin dynamic UID isolation (`100000 + slot`).
	DefaultDynamicUIDBase = 100000
	// DefaultDynamicUIDMaxSlots bounds dynamic UID slots to [100000, 104095].
	DefaultDynamicUIDMaxSlots = 4096
)

// ErrDynamicUIDExhausted is returned when all configured dynamic UID slots are in use.
var ErrDynamicUIDExhausted = errors.New("supervisor: dynamic plugin UID slots exhausted")

// DynamicUIDAllocator assigns unique per-plugin UID/GID slots (`base + slot`) so co-tenant
// Tier 2 plugin processes cannot read each other's `/proc/<pid>/environ`, tamper with sibling
// runtime directories (`0700`), or cross-signal each other.
type DynamicUIDAllocator struct {
	base     int
	maxSlots int

	mu        sync.Mutex
	slugSlot  map[string]int
	slotOwner map[int]string
}

// NewDynamicUIDAllocator creates a DynamicUIDAllocator starting at base with maxSlots capacity.
func NewDynamicUIDAllocator(base, maxSlots int) *DynamicUIDAllocator {
	if base <= 0 {
		base = DefaultDynamicUIDBase
	}
	if maxSlots <= 0 {
		maxSlots = DefaultDynamicUIDMaxSlots
	}
	return &DynamicUIDAllocator{
		base:      base,
		maxSlots:  maxSlots,
		slugSlot:  make(map[string]int),
		slotOwner: make(map[int]string),
	}
}

// Allocate returns the dedicated (uid, gid, slot) for plugin slug, reusing any existing
// assignment for the same slug so restarts preserve directory ownership.
func (a *DynamicUIDAllocator) Allocate(slug string) (uid int, gid int, slot int, err error) {
	if a == nil {
		return 0, 0, -1, errors.New("supervisor: dynamic UID allocator is nil")
	}
	norm := strings.TrimSpace(slug)
	if norm == "" {
		return 0, 0, -1, fmt.Errorf("%w: slug is required for dynamic UID allocation", ErrInvalidManifest)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if existing, ok := a.slugSlot[norm]; ok {
		id := a.base + existing
		return id, id, existing, nil
	}
	for s := 0; s < a.maxSlots; s++ {
		if _, taken := a.slotOwner[s]; !taken {
			a.slugSlot[norm] = s
			a.slotOwner[s] = norm
			id := a.base + s
			return id, id, s, nil
		}
	}
	return 0, 0, -1, ErrDynamicUIDExhausted
}

// Lookup returns the allocated (uid, gid, true) for slug if present.
func (a *DynamicUIDAllocator) Lookup(slug string) (int, int, bool) {
	if a == nil {
		return 0, 0, false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.slugSlot[strings.TrimSpace(slug)]
	if !ok {
		return 0, 0, false
	}
	id := a.base + s
	return id, id, true
}

// ContainsUID reports whether uid is currently assigned to an active plugin slot.
func (a *DynamicUIDAllocator) ContainsUID(uid int) bool {
	if a == nil || uid < a.base || uid >= a.base+a.maxSlots {
		return false
	}
	slot := uid - a.base
	a.mu.Lock()
	_, ok := a.slotOwner[slot]
	a.mu.Unlock()
	return ok
}

// Release frees the slot assigned to slug (called on Uninstall).
func (a *DynamicUIDAllocator) Release(slug string) {
	if a == nil {
		return
	}
	norm := strings.TrimSpace(slug)
	a.mu.Lock()
	defer a.mu.Unlock()
	if s, ok := a.slugSlot[norm]; ok {
		delete(a.slugSlot, norm)
		delete(a.slotOwner, s)
	}
}
