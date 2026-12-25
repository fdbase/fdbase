package auth

import (
	"context"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultAuthCacheTTL is the default in-process L1 cache lifetime for validated sessions,
	// API tokens, and effective space permissions (instantly invalidated on revocation/grant changes).
	DefaultAuthCacheTTL = 30 * time.Second

	// DefaultAuthCacheCapacity caps entries per L1 SIEVE cache (sessions, tokens, space perms).
	DefaultAuthCacheCapacity = 4096

	// DefaultActivityFlushInterval controls how often buffered last_seen_at / last_used_at
	// touches are batch-flushed to PostgreSQL via UNNEST.
	DefaultActivityFlushInterval = 5 * time.Second

	authCacheShardCount           = 16
	defaultActivityBatchThreshold = 128
	maxActivityPendingEntries     = 8192
	noTimestampNS                 = math.MinInt64
)

type tokenHashKey [32]byte

func toTokenHashKey(sum []byte) (tokenHashKey, bool) {
	var k tokenHashKey
	if len(sum) != len(k) {
		return k, false
	}
	copy(k[:], sum)
	return k, true
}

// FrozenPrincipal is an immutable, deep-cloned snapshot of a Principal safe to share
// across concurrent read-only goroutines with zero per-hit heap allocations.
type FrozenPrincipal struct {
	p Principal
}

// FreezePrincipal creates an immutable snapshot of p isolated from any subsequent caller mutations.
func FreezePrincipal(p Principal) FrozenPrincipal {
	return FrozenPrincipal{p: clonePrincipal(p)}
}

// Principal returns the read-only Principal view (zero allocations; callers must not mutate slices/maps).
func (fp FrozenPrincipal) Principal() Principal {
	return fp.p
}

// Clone returns a freshly deep-cloned mutable copy of the underlying Principal.
func (fp FrozenPrincipal) Clone() Principal {
	return clonePrincipal(fp.p)
}

// Attr reads a single attribute from the frozen principal without allocating.
func (fp FrozenPrincipal) Attr(key string) (any, bool) {
	return fp.p.Attr(key)
}

// HasScope reports whether the frozen principal grants scope without allocating.
func (fp FrozenPrincipal) HasScope(scope string) bool {
	return fp.p.HasScope(scope)
}

type cachedSession struct {
	key        tokenHashKey
	sessionID  string
	userID     string
	principal  FrozenPrincipal
	expiresAt  time.Time
	cachedAt   time.Time
	lastSeenNS atomic.Int64
	visited    atomic.Bool

	prev *cachedSession
	next *cachedSession
}

type sessionShard struct {
	mu       sync.RWMutex
	capacity int
	entries  map[tokenHashKey]*cachedSession
	head     *cachedSession
	tail     *cachedSession
	hand     *cachedSession
	byUser   map[string]map[tokenHashKey]struct{}
	byID     map[string]tokenHashKey
}

func (s *sessionShard) init(capacity int) {
	s.capacity = capacity
	s.entries = make(map[tokenHashKey]*cachedSession)
	s.byUser = make(map[string]map[tokenHashKey]struct{})
	s.byID = make(map[string]tokenHashKey)
	s.head = nil
	s.tail = nil
	s.hand = nil
}

func (s *sessionShard) pushFrontLocked(node *cachedSession) {
	node.prev = nil
	node.next = s.head
	if s.head != nil {
		s.head.prev = node
	} else {
		s.tail = node
	}
	s.head = node
}

func (s *sessionShard) removeLocked(node *cachedSession) {
	if s.hand == node {
		s.hand = node.prev
	}
	if node.prev != nil {
		node.prev.next = node.next
	} else {
		s.head = node.next
	}
	if node.next != nil {
		node.next.prev = node.prev
	} else {
		s.tail = node.prev
	}
	node.prev = nil
	node.next = nil

	delete(s.entries, node.key)
	if set := s.byUser[node.userID]; set != nil {
		delete(set, node.key)
		if len(set) == 0 {
			delete(s.byUser, node.userID)
		}
	}
	if node.sessionID != "" {
		if cur, ok := s.byID[node.sessionID]; ok && cur == node.key {
			delete(s.byID, node.sessionID)
		}
	}
}

func (s *sessionShard) evictOneLocked() bool {
	o := s.hand
	if o == nil {
		o = s.tail
	}
	for o != nil && o.visited.Load() {
		o.visited.Store(false)
		o = o.prev
		if o == nil {
			o = s.tail
		}
	}
	if o == nil {
		return false
	}
	s.hand = o.prev
	s.removeLocked(o)
	return true
}

type cachedAPIToken struct {
	key        tokenHashKey
	tokenID    string
	userID     string
	principal  FrozenPrincipal
	expiresAt  *time.Time
	cachedAt   time.Time
	lastUsedNS atomic.Int64
	visited    atomic.Bool

	prev *cachedAPIToken
	next *cachedAPIToken
}

type tokenShard struct {
	mu       sync.RWMutex
	capacity int
	entries  map[tokenHashKey]*cachedAPIToken
	head     *cachedAPIToken
	tail     *cachedAPIToken
	hand     *cachedAPIToken
	byUser   map[string]map[tokenHashKey]struct{}
	byID     map[string]tokenHashKey
}

func (s *tokenShard) init(capacity int) {
	s.capacity = capacity
	s.entries = make(map[tokenHashKey]*cachedAPIToken)
	s.byUser = make(map[string]map[tokenHashKey]struct{})
	s.byID = make(map[string]tokenHashKey)
	s.head = nil
	s.tail = nil
	s.hand = nil
}

func (s *tokenShard) pushFrontLocked(node *cachedAPIToken) {
	node.prev = nil
	node.next = s.head
	if s.head != nil {
		s.head.prev = node
	} else {
		s.tail = node
	}
	s.head = node
}

func (s *tokenShard) removeLocked(node *cachedAPIToken) {
	if s.hand == node {
		s.hand = node.prev
	}
	if node.prev != nil {
		node.prev.next = node.next
	} else {
		s.head = node.next
	}
	if node.next != nil {
		node.next.prev = node.prev
	} else {
		s.tail = node.prev
	}
	node.prev = nil
	node.next = nil

	delete(s.entries, node.key)
	if set := s.byUser[node.userID]; set != nil {
		delete(set, node.key)
		if len(set) == 0 {
			delete(s.byUser, node.userID)
		}
	}
	if node.tokenID != "" {
		if cur, ok := s.byID[node.tokenID]; ok && cur == node.key {
			delete(s.byID, node.tokenID)
		}
	}
}

func (s *tokenShard) evictOneLocked() bool {
	o := s.hand
	if o == nil {
		o = s.tail
	}
	for o != nil && o.visited.Load() {
		o.visited.Store(false)
		o = o.prev
		if o == nil {
			o = s.tail
		}
	}
	if o == nil {
		return false
	}
	s.hand = o.prev
	s.removeLocked(o)
	return true
}

type spacePermKey struct {
	userID  string
	spaceID string
}

type cachedSpacePerm struct {
	key      spacePermKey
	orgID    string
	deptID   string
	role     string
	perm     string
	cachedAt time.Time
	userOnly bool // true when populated by EffectiveSpacePerm(userID, spaceID) without caller-supplied User snapshot
	visited  atomic.Bool

	prev *cachedSpacePerm
	next *cachedSpacePerm
}

type permShard struct {
	mu       sync.RWMutex
	capacity int
	entries  map[spacePermKey]*cachedSpacePerm
	head     *cachedSpacePerm
	tail     *cachedSpacePerm
	hand     *cachedSpacePerm
	byUser   map[string]map[spacePermKey]struct{}
	bySpace  map[string]map[spacePermKey]struct{}
}

func (s *permShard) init(capacity int) {
	s.capacity = capacity
	s.entries = make(map[spacePermKey]*cachedSpacePerm)
	s.byUser = make(map[string]map[spacePermKey]struct{})
	s.bySpace = make(map[string]map[spacePermKey]struct{})
	s.head = nil
	s.tail = nil
	s.hand = nil
}

func (s *permShard) pushFrontLocked(node *cachedSpacePerm) {
	node.prev = nil
	node.next = s.head
	if s.head != nil {
		s.head.prev = node
	} else {
		s.tail = node
	}
	s.head = node
}

func (s *permShard) removeLocked(node *cachedSpacePerm) {
	if s.hand == node {
		s.hand = node.prev
	}
	if node.prev != nil {
		node.prev.next = node.next
	} else {
		s.head = node.next
	}
	if node.next != nil {
		node.next.prev = node.prev
	} else {
		s.tail = node.prev
	}
	node.prev = nil
	node.next = nil

	delete(s.entries, node.key)
	if set := s.byUser[node.key.userID]; set != nil {
		delete(set, node.key)
		if len(set) == 0 {
			delete(s.byUser, node.key.userID)
		}
	}
	if set := s.bySpace[node.key.spaceID]; set != nil {
		delete(set, node.key)
		if len(set) == 0 {
			delete(s.bySpace, node.key.spaceID)
		}
	}
}

func (s *permShard) evictOneLocked() bool {
	o := s.hand
	if o == nil {
		o = s.tail
	}
	for o != nil && o.visited.Load() {
		o.visited.Store(false)
		o = o.prev
		if o == nil {
			o = s.tail
		}
	}
	if o == nil {
		return false
	}
	s.hand = o.prev
	s.removeLocked(o)
	return true
}

// authCache provides bounded, TTL-enforced, 16-shard SIEVE in-process L1 caching for
// frozen read-only Principals (sessions, API tokens) and effective space permissions
// with lock-free read-hit promotion and O(1) user/space invalidation.
type authCache struct {
	ttl       time.Duration
	capacity  int
	shardMask uint32

	sessShards []sessionShard
	tokShards  []tokenShard
	permShards []permShard
}

func newAuthCache(ttl time.Duration, capacity int) *authCache {
	if capacity <= 0 {
		capacity = DefaultAuthCacheCapacity
	}
	numShards := authCacheShardCount
	if capacity < authCacheShardCount {
		// Preserve exact total capacity bound for tiny unit-test capacities (e.g. 2 or 8).
		numShards = 1
	}

	c := &authCache{
		ttl:        ttl,
		capacity:   capacity,
		shardMask:  uint32(numShards - 1),
		sessShards: make([]sessionShard, numShards),
		tokShards:  make([]tokenShard, numShards),
		permShards: make([]permShard, numShards),
	}
	baseCap := capacity / numShards
	rem := capacity % numShards
	for i := 0; i < numShards; i++ {
		sc := baseCap
		if i < rem {
			sc++
		}
		c.sessShards[i].init(sc)
		c.tokShards[i].init(sc)
		c.permShards[i].init(sc)
	}
	return c
}

func (c *authCache) enabled() bool {
	return c != nil && c.ttl > 0 && c.capacity > 0
}

func (c *authCache) sessionShardFor(key tokenHashKey) *sessionShard {
	return &c.sessShards[uint32(key[0])&c.shardMask]
}

func (c *authCache) tokenShardFor(key tokenHashKey) *tokenShard {
	return &c.tokShards[uint32(key[0])&c.shardMask]
}

func (c *authCache) permShardFor(k spacePermKey) *permShard {
	if c.shardMask == 0 {
		return &c.permShards[0]
	}
	return &c.permShards[hashSpacePermKey(k)&c.shardMask]
}

func hashSpacePermKey(k spacePermKey) uint32 {
	const (
		offset32 = 2166136261
		prime32  = 16777619
	)
	h := uint32(offset32)
	for i := 0; i < len(k.userID); i++ {
		h ^= uint32(k.userID[i])
		h *= prime32
	}
	h ^= 0xff
	h *= prime32
	for i := 0; i < len(k.spaceID); i++ {
		h ^= uint32(k.spaceID[i])
		h *= prime32
	}
	return h
}

func clonePrincipal(p Principal) Principal {
	if len(p.Scopes) > 0 {
		cp := make([]string, len(p.Scopes))
		copy(cp, p.Scopes)
		p.Scopes = cp
	}
	if p.User.DepartmentID != nil {
		d := *p.User.DepartmentID
		p.User.DepartmentID = &d
	}
	if p.User.MonthlyBudgetCents != nil {
		b := *p.User.MonthlyBudgetCents
		p.User.MonthlyBudgetCents = &b
	}
	if len(p.Org.Settings) > 0 {
		raw := make([]byte, len(p.Org.Settings))
		copy(raw, p.Org.Settings)
		p.Org.Settings = raw
	}
	if len(p.Attrs) > 0 {
		p.Attrs = p.CloneAttrs()
	}
	return p
}

// GetSession returns the frozen cached Principal on L1 hit with zero heap allocations
// and zero write-lock contention (SIEVE visited bit + lock-free activity touch CAS).
func (c *authCache) GetSession(key tokenHashKey, now time.Time) (Principal, string, bool, bool) {
	fp, sid, shouldTouch, ok := c.GetSessionFrozen(key, now)
	if !ok {
		return Principal{}, "", false, false
	}
	return fp.Principal(), sid, shouldTouch, true
}

// GetSessionFrozen returns the immutable FrozenPrincipal view on L1 hit with zero allocations.
func (c *authCache) GetSessionFrozen(key tokenHashKey, now time.Time) (FrozenPrincipal, string, bool, bool) {
	if !c.enabled() {
		return FrozenPrincipal{}, "", false, false
	}

	sh := c.sessionShardFor(key)
	sh.mu.RLock()
	entry, ok := sh.entries[key]
	if !ok {
		sh.mu.RUnlock()
		return FrozenPrincipal{}, "", false, false
	}
	expired := now.Sub(entry.cachedAt) >= c.ttl || !entry.expiresAt.After(now) || entry.principal.p.User.Status != StatusActive
	if !expired {
		if !entry.visited.Load() {
			entry.visited.Store(true)
		}
		shouldTouch := false
		nowNS := now.UnixNano()
		prevNS := entry.lastSeenNS.Load()
		if nowNS-prevNS >= int64(activityTouchInterval) {
			if entry.lastSeenNS.CompareAndSwap(prevNS, nowNS) {
				shouldTouch = true
			}
		}
		fp := entry.principal
		sid := entry.sessionID
		sh.mu.RUnlock()
		return fp, sid, shouldTouch, true
	}
	sh.mu.RUnlock()

	// Lazy expiration under shard write lock.
	sh.mu.Lock()
	if cur, ok := sh.entries[key]; ok {
		if now.Sub(cur.cachedAt) >= c.ttl || !cur.expiresAt.After(now) || cur.principal.p.User.Status != StatusActive {
			sh.removeLocked(cur)
		}
	}
	sh.mu.Unlock()
	return FrozenPrincipal{}, "", false, false
}

func (c *authCache) PutSession(key tokenHashKey, p Principal, expiresAt, lastSeenAt, now time.Time) {
	if !c.enabled() {
		return
	}
	frozen := FreezePrincipal(p)
	sh := c.sessionShardFor(key)
	sh.mu.Lock()
	defer sh.mu.Unlock()

	if sh.capacity <= 0 {
		return
	}
	if existing, ok := sh.entries[key]; ok {
		sh.removeLocked(existing)
	}
	for len(sh.entries) >= sh.capacity {
		if !sh.evictOneLocked() {
			break
		}
	}
	entry := &cachedSession{
		key:       key,
		sessionID: p.SessionID,
		userID:    p.User.ID,
		principal: frozen,
		expiresAt: expiresAt,
		cachedAt:  now,
	}
	entry.lastSeenNS.Store(lastSeenAt.UnixNano())
	sh.pushFrontLocked(entry)
	sh.entries[key] = entry
	if entry.userID != "" {
		if sh.byUser[entry.userID] == nil {
			sh.byUser[entry.userID] = make(map[tokenHashKey]struct{})
		}
		sh.byUser[entry.userID][key] = struct{}{}
	}
	if entry.sessionID != "" {
		sh.byID[entry.sessionID] = key
	}
}

// GetAPIToken returns the frozen cached Principal on L1 hit with zero heap allocations
// and zero write-lock contention.
func (c *authCache) GetAPIToken(key tokenHashKey, now time.Time) (Principal, string, bool, bool) {
	fp, tid, shouldTouch, ok := c.GetAPITokenFrozen(key, now)
	if !ok {
		return Principal{}, "", false, false
	}
	return fp.Principal(), tid, shouldTouch, true
}

// GetAPITokenFrozen returns the immutable FrozenPrincipal view on L1 hit with zero allocations.
func (c *authCache) GetAPITokenFrozen(key tokenHashKey, now time.Time) (FrozenPrincipal, string, bool, bool) {
	if !c.enabled() {
		return FrozenPrincipal{}, "", false, false
	}

	sh := c.tokenShardFor(key)
	sh.mu.RLock()
	entry, ok := sh.entries[key]
	if !ok {
		sh.mu.RUnlock()
		return FrozenPrincipal{}, "", false, false
	}
	expired := now.Sub(entry.cachedAt) >= c.ttl || (entry.expiresAt != nil && !entry.expiresAt.After(now)) || entry.principal.p.User.Status != StatusActive
	if !expired {
		if !entry.visited.Load() {
			entry.visited.Store(true)
		}
		shouldTouch := false
		nowNS := now.UnixNano()
		prevNS := entry.lastUsedNS.Load()
		if prevNS == noTimestampNS || nowNS-prevNS >= int64(activityTouchInterval) {
			if entry.lastUsedNS.CompareAndSwap(prevNS, nowNS) {
				shouldTouch = true
			}
		}
		fp := entry.principal
		tid := entry.tokenID
		sh.mu.RUnlock()
		return fp, tid, shouldTouch, true
	}
	sh.mu.RUnlock()

	sh.mu.Lock()
	if cur, ok := sh.entries[key]; ok {
		if now.Sub(cur.cachedAt) >= c.ttl || (cur.expiresAt != nil && !cur.expiresAt.After(now)) || cur.principal.p.User.Status != StatusActive {
			sh.removeLocked(cur)
		}
	}
	sh.mu.Unlock()
	return FrozenPrincipal{}, "", false, false
}

func (c *authCache) PutAPIToken(key tokenHashKey, p Principal, expiresAt, lastUsedAt *time.Time, now time.Time) {
	if !c.enabled() {
		return
	}
	frozen := FreezePrincipal(p)
	var expCopy *time.Time
	if expiresAt != nil {
		t := *expiresAt
		expCopy = &t
	}
	usedNS := int64(noTimestampNS)
	if lastUsedAt != nil {
		usedNS = lastUsedAt.UnixNano()
	}

	sh := c.tokenShardFor(key)
	sh.mu.Lock()
	defer sh.mu.Unlock()

	if sh.capacity <= 0 {
		return
	}
	if existing, ok := sh.entries[key]; ok {
		sh.removeLocked(existing)
	}
	for len(sh.entries) >= sh.capacity {
		if !sh.evictOneLocked() {
			break
		}
	}
	entry := &cachedAPIToken{
		key:       key,
		tokenID:   p.TokenID,
		userID:    p.User.ID,
		principal: frozen,
		expiresAt: expCopy,
		cachedAt:  now,
	}
	entry.lastUsedNS.Store(usedNS)
	sh.pushFrontLocked(entry)
	sh.entries[key] = entry
	if entry.userID != "" {
		if sh.byUser[entry.userID] == nil {
			sh.byUser[entry.userID] = make(map[tokenHashKey]struct{})
		}
		sh.byUser[entry.userID][key] = struct{}{}
	}
	if entry.tokenID != "" {
		sh.byID[entry.tokenID] = key
	}
}

func (c *authCache) GetSpacePerm(userID, spaceID string, now time.Time) (string, bool) {
	if !c.enabled() {
		return "", false
	}
	k := spacePermKey{userID: userID, spaceID: spaceID}
	sh := c.permShardFor(k)

	sh.mu.RLock()
	entry, ok := sh.entries[k]
	if !ok {
		sh.mu.RUnlock()
		return "", false
	}
	if now.Sub(entry.cachedAt) < c.ttl {
		if !entry.visited.Load() {
			entry.visited.Store(true)
		}
		perm := entry.perm
		sh.mu.RUnlock()
		return perm, true
	}
	sh.mu.RUnlock()

	sh.mu.Lock()
	if cur, ok := sh.entries[k]; ok && now.Sub(cur.cachedAt) >= c.ttl {
		sh.removeLocked(cur)
	}
	sh.mu.Unlock()
	return "", false
}

func (c *authCache) GetSpacePermForUser(user User, spaceID string, now time.Time) (string, bool) {
	if !c.enabled() {
		return "", false
	}
	k := spacePermKey{userID: user.ID, spaceID: spaceID}
	dept := ""
	if user.DepartmentID != nil {
		dept = strings.TrimSpace(*user.DepartmentID)
	}

	sh := c.permShardFor(k)
	sh.mu.RLock()
	entry, ok := sh.entries[k]
	if !ok {
		sh.mu.RUnlock()
		return "", false
	}
	if now.Sub(entry.cachedAt) < c.ttl {
		if !entry.userOnly && (entry.orgID != user.OrgID || entry.role != user.Role || entry.deptID != dept) {
			sh.mu.RUnlock()
			return "", false
		}
		if !entry.visited.Load() {
			entry.visited.Store(true)
		}
		perm := entry.perm
		sh.mu.RUnlock()
		return perm, true
	}
	sh.mu.RUnlock()

	sh.mu.Lock()
	if cur, ok := sh.entries[k]; ok && now.Sub(cur.cachedAt) >= c.ttl {
		sh.removeLocked(cur)
	}
	sh.mu.Unlock()
	return "", false
}

func (c *authCache) PutSpacePerm(userID, orgID, deptID, role, spaceID, perm string, userOnly bool, now time.Time) {
	if !c.enabled() {
		return
	}
	k := spacePermKey{userID: userID, spaceID: spaceID}
	sh := c.permShardFor(k)
	sh.mu.Lock()
	defer sh.mu.Unlock()

	if sh.capacity <= 0 {
		return
	}
	if existing, ok := sh.entries[k]; ok {
		sh.removeLocked(existing)
	}
	for len(sh.entries) >= sh.capacity {
		if !sh.evictOneLocked() {
			break
		}
	}
	entry := &cachedSpacePerm{
		key:      k,
		orgID:    orgID,
		deptID:   deptID,
		role:     role,
		perm:     perm,
		cachedAt: now,
		userOnly: userOnly,
	}
	sh.pushFrontLocked(entry)
	sh.entries[k] = entry
	if sh.byUser[userID] == nil {
		sh.byUser[userID] = make(map[spacePermKey]struct{})
	}
	sh.byUser[userID][k] = struct{}{}
	if sh.bySpace[spaceID] == nil {
		sh.bySpace[spaceID] = make(map[spacePermKey]struct{})
	}
	sh.bySpace[spaceID][k] = struct{}{}
}

func (c *authCache) InvalidateUser(userID string) {
	if c == nil {
		return
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return
	}

	for i := range c.sessShards {
		sh := &c.sessShards[i]
		sh.mu.Lock()
		if set := sh.byUser[userID]; len(set) > 0 {
			keys := make([]tokenHashKey, 0, len(set))
			for k := range set {
				keys = append(keys, k)
			}
			for _, k := range keys {
				if node, ok := sh.entries[k]; ok {
					sh.removeLocked(node)
				}
			}
		}
		sh.mu.Unlock()
	}

	for i := range c.tokShards {
		sh := &c.tokShards[i]
		sh.mu.Lock()
		if set := sh.byUser[userID]; len(set) > 0 {
			keys := make([]tokenHashKey, 0, len(set))
			for k := range set {
				keys = append(keys, k)
			}
			for _, k := range keys {
				if node, ok := sh.entries[k]; ok {
					sh.removeLocked(node)
				}
			}
		}
		sh.mu.Unlock()
	}

	for i := range c.permShards {
		sh := &c.permShards[i]
		sh.mu.Lock()
		if set := sh.byUser[userID]; len(set) > 0 {
			keys := make([]spacePermKey, 0, len(set))
			for k := range set {
				keys = append(keys, k)
			}
			for _, k := range keys {
				if node, ok := sh.entries[k]; ok {
					sh.removeLocked(node)
				}
			}
		}
		sh.mu.Unlock()
	}
}

func (c *authCache) InvalidateSpace(spaceID string) {
	if c == nil {
		return
	}
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return
	}
	for i := range c.permShards {
		sh := &c.permShards[i]
		sh.mu.Lock()
		if set := sh.bySpace[spaceID]; len(set) > 0 {
			keys := make([]spacePermKey, 0, len(set))
			for k := range set {
				keys = append(keys, k)
			}
			for _, k := range keys {
				if node, ok := sh.entries[k]; ok {
					sh.removeLocked(node)
				}
			}
		}
		sh.mu.Unlock()
	}
}

func (c *authCache) InvalidateSessionHash(key tokenHashKey) {
	if c == nil {
		return
	}
	sh := c.sessionShardFor(key)
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if node, ok := sh.entries[key]; ok {
		sh.removeLocked(node)
	}
}

func (c *authCache) InvalidateSessionID(sessionID string) {
	if c == nil {
		return
	}
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return
	}
	for i := range c.sessShards {
		sh := &c.sessShards[i]
		sh.mu.Lock()
		if key, ok := sh.byID[sessionID]; ok {
			if node, ok := sh.entries[key]; ok {
				sh.removeLocked(node)
			}
			sh.mu.Unlock()
			return
		}
		sh.mu.Unlock()
	}
}

func (c *authCache) InvalidateAPITokenID(tokenID string) {
	if c == nil {
		return
	}
	tokenID = strings.TrimSpace(tokenID)
	if tokenID == "" {
		return
	}
	for i := range c.tokShards {
		sh := &c.tokShards[i]
		sh.mu.Lock()
		if key, ok := sh.byID[tokenID]; ok {
			if node, ok := sh.entries[key]; ok {
				sh.removeLocked(node)
			}
			sh.mu.Unlock()
			return
		}
		sh.mu.Unlock()
	}
}

func (c *authCache) InvalidateAll() {
	if c == nil {
		return
	}
	for i := range c.sessShards {
		sh := &c.sessShards[i]
		sh.mu.Lock()
		sh.init(sh.capacity)
		sh.mu.Unlock()
	}
	for i := range c.tokShards {
		sh := &c.tokShards[i]
		sh.mu.Lock()
		sh.init(sh.capacity)
		sh.mu.Unlock()
	}
	for i := range c.permShards {
		sh := &c.permShards[i]
		sh.mu.Lock()
		sh.init(sh.capacity)
		sh.mu.Unlock()
	}
}

func (c *authCache) stats() (sessions, tokens, perms int) {
	if c == nil {
		return 0, 0, 0
	}
	for i := range c.sessShards {
		sh := &c.sessShards[i]
		sh.mu.RLock()
		sessions += len(sh.entries)
		sh.mu.RUnlock()
	}
	for i := range c.tokShards {
		sh := &c.tokShards[i]
		sh.mu.RLock()
		tokens += len(sh.entries)
		sh.mu.RUnlock()
	}
	for i := range c.permShards {
		sh := &c.permShards[i]
		sh.mu.RLock()
		perms += len(sh.entries)
		sh.mu.RUnlock()
	}
	return sessions, tokens, perms
}

// activityBatcher coalesces auth_sessions.last_seen_at and api_tokens.last_used_at writes
// off the hot read path and flushes them in batched UNNEST UPDATE statements with graceful shutdown.
type activityBatcher struct {
	pool          *pgxpool.Pool
	flushInterval time.Duration
	flushHook     func(ctx context.Context, sessions map[string]time.Time, tokens map[string]time.Time) error

	mu              sync.Mutex
	pendingSessions map[string]time.Time
	pendingTokens   map[string]time.Time
	running         bool
	closed          bool
	wakeCh          chan struct{}
	stopCh          chan struct{}
	wg              sync.WaitGroup
}

func newActivityBatcher(pool *pgxpool.Pool, flushInterval time.Duration) *activityBatcher {
	if flushInterval <= 0 {
		flushInterval = DefaultActivityFlushInterval
	}
	return &activityBatcher{
		pool:            pool,
		flushInterval:   flushInterval,
		pendingSessions: make(map[string]time.Time),
		pendingTokens:   make(map[string]time.Time),
		wakeCh:          make(chan struct{}, 1),
		stopCh:          make(chan struct{}),
	}
}

func (b *activityBatcher) TouchSession(sessionID string, at time.Time) {
	if b == nil || sessionID == "" {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	if prev, ok := b.pendingSessions[sessionID]; !ok || at.After(prev) {
		if len(b.pendingSessions) < maxActivityPendingEntries || ok {
			b.pendingSessions[sessionID] = at
		}
	}
	shouldWake := len(b.pendingSessions)+len(b.pendingTokens) >= defaultActivityBatchThreshold
	b.ensureWorkerLocked()
	b.mu.Unlock()

	if shouldWake {
		select {
		case b.wakeCh <- struct{}{}:
		default:
		}
	}
}

func (b *activityBatcher) TouchAPIToken(tokenID string, at time.Time) {
	if b == nil || tokenID == "" {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	if prev, ok := b.pendingTokens[tokenID]; !ok || at.After(prev) {
		if len(b.pendingTokens) < maxActivityPendingEntries || ok {
			b.pendingTokens[tokenID] = at
		}
	}
	shouldWake := len(b.pendingSessions)+len(b.pendingTokens) >= defaultActivityBatchThreshold
	b.ensureWorkerLocked()
	b.mu.Unlock()

	if shouldWake {
		select {
		case b.wakeCh <- struct{}{}:
		default:
		}
	}
}

func (b *activityBatcher) ensureWorkerLocked() {
	if b.running || (b.pool == nil && b.flushHook == nil) {
		return
	}
	b.running = true
	b.wg.Add(1)
	go b.loop()
}

func (b *activityBatcher) loop() {
	defer b.wg.Done()
	ticker := time.NewTicker(b.flushInterval)
	defer ticker.Stop()

	idleTicks := 0
	for {
		select {
		case <-b.stopCh:
			return
		case <-b.wakeCh:
			idleTicks = 0
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = b.Flush(ctx)
			cancel()
		case <-ticker.C:
			if b.pendingCount() == 0 {
				idleTicks++
				if idleTicks >= 2 {
					b.mu.Lock()
					if len(b.pendingSessions) == 0 && len(b.pendingTokens) == 0 {
						b.running = false
						b.mu.Unlock()
						return
					}
					b.mu.Unlock()
					idleTicks = 0
				}
				continue
			}
			idleTicks = 0
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = b.Flush(ctx)
			cancel()
		}
	}
}

func (b *activityBatcher) pendingCount() int {
	b.mu.Lock()
	n := len(b.pendingSessions) + len(b.pendingTokens)
	b.mu.Unlock()
	return n
}

// Flush drains all buffered last_seen_at / last_used_at updates into PG17 via UNNEST.
func (b *activityBatcher) Flush(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	if len(b.pendingSessions) == 0 && len(b.pendingTokens) == 0 {
		b.mu.Unlock()
		return nil
	}
	sessBatch := b.pendingSessions
	tokBatch := b.pendingTokens
	b.pendingSessions = make(map[string]time.Time)
	b.pendingTokens = make(map[string]time.Time)
	b.mu.Unlock()

	if b.flushHook != nil {
		if err := b.flushHook(ctx, sessBatch, tokBatch); err != nil {
			b.requeue(sessBatch, tokBatch)
			return err
		}
		return nil
	}
	if b.pool == nil {
		return nil
	}

	var firstErr error
	if len(sessBatch) > 0 {
		ids := make([]string, 0, len(sessBatch))
		times := make([]time.Time, 0, len(sessBatch))
		for id, ts := range sessBatch {
			ids = append(ids, id)
			times = append(times, ts)
		}
		if _, err := b.pool.Exec(ctx, `
			UPDATE auth_sessions AS s
			SET last_seen_at = GREATEST(s.last_seen_at, v.ts)
			FROM UNNEST($1::uuid[], $2::timestamptz[]) AS v(id, ts)
			WHERE s.id = v.id
		`, ids, times); err != nil {
			firstErr = err
			b.requeue(sessBatch, nil)
		}
	}

	if len(tokBatch) > 0 {
		ids := make([]string, 0, len(tokBatch))
		times := make([]time.Time, 0, len(tokBatch))
		for id, ts := range tokBatch {
			ids = append(ids, id)
			times = append(times, ts)
		}
		if _, err := b.pool.Exec(ctx, `
			UPDATE api_tokens AS t
			SET last_used_at = COALESCE(GREATEST(t.last_used_at, v.ts), v.ts)
			FROM UNNEST($1::uuid[], $2::timestamptz[]) AS v(id, ts)
			WHERE t.id = v.id
		`, ids, times); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			b.requeue(nil, tokBatch)
		}
	}

	return firstErr
}

func (b *activityBatcher) requeue(sessBatch, tokBatch map[string]time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, ts := range sessBatch {
		if prev, ok := b.pendingSessions[id]; !ok || ts.After(prev) {
			if len(b.pendingSessions) < maxActivityPendingEntries || ok {
				b.pendingSessions[id] = ts
			}
		}
	}
	for id, ts := range tokBatch {
		if prev, ok := b.pendingTokens[id]; !ok || ts.After(prev) {
			if len(b.pendingTokens) < maxActivityPendingEntries || ok {
				b.pendingTokens[id] = ts
			}
		}
	}
}

// Close stops the background flusher and synchronously flushes any buffered timestamps.
func (b *activityBatcher) Close(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	close(b.stopCh)
	b.mu.Unlock()

	b.wg.Wait()
	if ctx == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
	}
	return b.Flush(ctx)
}
