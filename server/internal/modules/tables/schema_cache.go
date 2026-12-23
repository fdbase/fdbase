package tables

import (
	"container/list"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultSchemaCacheTTL is the in-process LRU TTL for TableWithSchema lookups.
	DefaultSchemaCacheTTL = 30 * time.Second
	// DefaultSchemaCacheCapacity caps cached table schemas in memory.
	DefaultSchemaCacheCapacity = 512
)

type cachedTableSchema struct {
	tableID  string
	schema   TableWithSchema
	cachedAt time.Time
}

type schemaCache struct {
	ttl      time.Duration
	capacity int
	now      func() time.Time

	mu    sync.Mutex
	items map[string]*list.Element
	lru   *list.List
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

func (c *schemaCache) Invalidate(tableID string) {
	if c == nil {
		return
	}
	id := strings.TrimSpace(tableID)
	if id == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[id]; ok {
		c.lru.Remove(el)
		delete(c.items, id)
	}
}

func (c *schemaCache) InvalidateAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = make(map[string]*list.Element)
	c.lru.Init()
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
