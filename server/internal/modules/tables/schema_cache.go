package tables

import (
	"container/list"
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

const (
	// DefaultSchemaCacheTTL is the in-process LRU TTL for TableWithSchema lookups.
	DefaultSchemaCacheTTL = 30 * time.Second
	// DefaultSchemaCacheCapacity caps cached table schemas in memory.
	DefaultSchemaCacheCapacity = 512
	// EventTableSchemaChanged is the low-frequency platform/ha ControlSignal type
	// broadcast over PG LISTEN/NOTIFY whenever table, field, or view schema mutates.
	EventTableSchemaChanged = "tables.schema.changed"
)

// SchemaInvalidationBus is the minimal platform/ha.ControlBus contract used to
// broadcast and receive cross-replica schema cache invalidations.
type SchemaInvalidationBus interface {
	Publish(ctx context.Context, sig ha.ControlSignal) error
	Subscribe(eventType string, handler ha.SignalHandler) func()
}

type schemaInvalidationPayload struct {
	TableID string `json:"table_id,omitempty"`
	All     bool   `json:"all,omitempty"`
}

type cachedTableSchema struct {
	tableID  string
	schema   TableWithSchema
	cachedAt time.Time
}

type schemaCache struct {
	ttl      time.Duration
	capacity int
	now      func() time.Time

	mu                 sync.Mutex
	items              map[string]*list.Element
	lru                *list.List
	haBus              SchemaInvalidationBus
	haUnsub            func()
	onRemoteInvalidate func(tableID string)
}

func newSchemaCache(ttl time.Duration, capacity int) *schemaCache {
	if capacity <= 0 {
		capacity = DefaultSchemaCacheCapacity
	}
	return &schemaCache{
		ttl:      ttl,
		capacity: capacity,
		now:      func() time.Time { return time.Now().UTC() },
		items:    make(map[string]*list.Element),
		lru:      list.New(),
	}
}

func (c *schemaCache) enabled() bool {
	return c != nil && c.ttl > 0 && c.capacity > 0
}

func (c *schemaCache) Get(tableID string) (TableWithSchema, bool) {
	if !c.enabled() {
		return TableWithSchema{}, false
	}
	id := strings.TrimSpace(tableID)
	if id == "" {
		return TableWithSchema{}, false
	}
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()

	el, ok := c.items[id]
	if !ok {
		return TableWithSchema{}, false
	}
	entry := el.Value.(*cachedTableSchema)
	if now.Sub(entry.cachedAt) >= c.ttl {
		c.lru.Remove(el)
		delete(c.items, id)
		return TableWithSchema{}, false
	}
	c.lru.MoveToFront(el)
	return cloneTableWithSchema(entry.schema), true
}

func (c *schemaCache) Put(tableID string, schema TableWithSchema) {
	if !c.enabled() {
		return
	}
	id := strings.TrimSpace(tableID)
	if id == "" {
		return
	}
	now := c.now()
	cloned := cloneTableWithSchema(schema)

	c.mu.Lock()
	defer c.mu.Unlock()

	if el, ok := c.items[id]; ok {
		entry := el.Value.(*cachedTableSchema)
		entry.schema = cloned
		entry.cachedAt = now
		c.lru.MoveToFront(el)
		return
	}
	for c.lru.Len() >= c.capacity {
		if back := c.lru.Back(); back != nil {
			evicted := back.Value.(*cachedTableSchema)
			c.lru.Remove(back)
			delete(c.items, evicted.tableID)
		} else {
			break
		}
	}
	el := c.lru.PushFront(&cachedTableSchema{
		tableID:  id,
		schema:   cloned,
		cachedAt: now,
	})
	c.items[id] = el
}

func (c *schemaCache) AttachHABroadcaster(bus SchemaInvalidationBus) func() {
	if c == nil {
		return func() {}
	}
	c.mu.Lock()
	if c.haUnsub != nil {
		prev := c.haUnsub
		c.haUnsub = nil
		c.haBus = nil
		c.mu.Unlock()
		prev()
		c.mu.Lock()
	}
	if bus == nil {
		c.mu.Unlock()
		return func() {}
	}
	c.haBus = bus
	unsub := bus.Subscribe(EventTableSchemaChanged, c.handleRemoteInvalidation)
	c.haUnsub = unsub
	c.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			if unsub != nil {
				unsub()
			}
			c.mu.Lock()
			if c.haBus == bus {
				c.haBus = nil
				c.haUnsub = nil
			}
			c.mu.Unlock()
		})
	}
}

func (c *schemaCache) handleRemoteInvalidation(_ context.Context, sig ha.ControlSignal) {
	if c == nil || len(sig.Data) == 0 {
		return
	}
	var payload schemaInvalidationPayload
	if err := json.Unmarshal(sig.Data, &payload); err != nil {
		return
	}
	if payload.All {
		c.invalidateAllLocal()
		return
	}
	if id := strings.TrimSpace(payload.TableID); id != "" {
		c.invalidateLocal(id)
		c.mu.Lock()
		cb := c.onRemoteInvalidate
		c.mu.Unlock()
		if cb != nil {
			cb(id)
		}
	}
}

func (c *schemaCache) broadcastInvalidation(payload schemaInvalidationPayload) {
	if c == nil {
		return
	}
	c.mu.Lock()
	bus := c.haBus
	c.mu.Unlock()
	if bus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = bus.Publish(ctx, ha.ControlSignal{
		Type: EventTableSchemaChanged,
		Data: raw,
	})
}

func (c *schemaCache) invalidateLocal(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[id]; ok {
		c.lru.Remove(el)
		delete(c.items, id)
	}
}

func (c *schemaCache) invalidateAllLocal() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = make(map[string]*list.Element)
	c.lru.Init()
}

func (c *schemaCache) Invalidate(tableID string) {
	if c == nil {
		return
	}
	id := strings.TrimSpace(tableID)
	if id == "" {
		return
	}
	c.invalidateLocal(id)
	c.broadcastInvalidation(schemaInvalidationPayload{TableID: id})
}

func (c *schemaCache) InvalidateAll() {
	if c == nil {
		return
	}
	c.invalidateAllLocal()
	c.broadcastInvalidation(schemaInvalidationPayload{All: true})
}

func (c *schemaCache) Len() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.items)
}

func cloneTableWithSchema(src TableWithSchema) TableWithSchema {
	dst := TableWithSchema{
		Table: src.Table,
	}
	if src.Table.ApprovalLockFields != nil {
		dst.Table.ApprovalLockFields = make([]string, len(src.Table.ApprovalLockFields))
		copy(dst.Table.ApprovalLockFields, src.Table.ApprovalLockFields)
	}
	dst.Fields = make([]Field, len(src.Fields))
	for i, f := range src.Fields {
		cf := f
		if f.Options != nil {
			cf.Options = cloneAnyMapDeep(f.Options)
		}
		dst.Fields[i] = cf
	}
	dst.Views = make([]View, len(src.Views))
	for i, v := range src.Views {
		cv := v
		if v.Config != nil {
			cv.Config = cloneAnyMapDeep(v.Config)
		}
		dst.Views[i] = cv
	}
	return dst
}

func cloneAnyMapDeep(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = cloneAnyValue(v)
	}
	return dst
}

func cloneAnyValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return cloneAnyMapDeep(x)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = cloneAnyValue(elem)
		}
		return out
	case []string:
		out := make([]string, len(x))
		copy(out, x)
		return out
	default:
		return v
	}
}
