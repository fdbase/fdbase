package auth

import (
	"container/list"
	"context"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultAuthCacheTTL is the default in-process L1 cache lifetime for validated sessions,
	// API tokens, and effective space permissions (instantly invalidated on revocation/grant changes).
	DefaultAuthCacheTTL = 30 * time.Second

	// DefaultAuthCacheCapacity caps entries per L1 LRU cache (sessions, tokens, space perms).
	DefaultAuthCacheCapacity = 4096

	// DefaultActivityFlushInterval controls how often buffered last_seen_at / last_used_at
	// touches are batch-flushed to PostgreSQL via UNNEST.
	DefaultActivityFlushInterval = 5 * time.Second

	defaultActivityBatchThreshold = 128
	maxActivityPendingEntries     = 8192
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

type cachedSession struct {
	key        tokenHashKey
	sessionID  string
	userID     string
	principal  Principal
	expiresAt  time.Time
	lastSeenAt time.Time
	cachedAt   time.Time
}

type cachedAPIToken struct {
	key        tokenHashKey
	tokenID    string
	userID     string
	principal  Principal
	expiresAt  *time.Time
	lastUsedAt *time.Time
	cachedAt   time.Time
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
}

// authCache provides bounded, TTL-enforced in-process L1 LRU caching for sessions,
// API tokens, and effective space permissions with O(1) user- and space-level invalidation.
type authCache struct {
	ttl      time.Duration
	capacity int

	sessMu     sync.RWMutex
	sessMap    map[tokenHashKey]*list.Element
	sessLRU    *list.List
	sessByUser map[string]map[tokenHashKey]struct{}
	sessByID   map[string]tokenHashKey

	tokMu     sync.RWMutex
	tokMap    map[tokenHashKey]*list.Element
	tokLRU    *list.List
	tokByUser map[string]map[tokenHashKey]struct{}
	tokByID   map[string]tokenHashKey

	permMu      sync.RWMutex
	permMap     map[spacePermKey]*list.Element
	permLRU     *list.List
	permByUser  map[string]map[spacePermKey]struct{}
	permBySpace map[string]map[spacePermKey]struct{}
}

func newAuthCache(ttl time.Duration, capacity int) *authCache {
	if capacity <= 0 {
		capacity = DefaultAuthCacheCapacity
	}
	return &authCache{
		ttl:         ttl,
		capacity:    capacity,
		sessMap:     make(map[tokenHashKey]*list.Element),
		sessLRU:     list.New(),
		sessByUser:  make(map[string]map[tokenHashKey]struct{}),
		sessByID:    make(map[string]tokenHashKey),
		tokMap:      make(map[tokenHashKey]*list.Element),
		tokLRU:      list.New(),
		tokByUser:   make(map[string]map[tokenHashKey]struct{}),
		tokByID:     make(map[string]tokenHashKey),
		permMap:     make(map[spacePermKey]*list.Element),
		permLRU:     list.New(),
		permByUser:  make(map[string]map[spacePermKey]struct{}),
		permBySpace: make(map[string]map[spacePermKey]struct{}),
	}
}

func (c *authCache) enabled() bool {
	return c != nil && c.ttl > 0 && c.capacity > 0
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

func (c *authCache) GetSession(key tokenHashKey, now time.Time) (Principal, string, bool, bool) {
	if !c.enabled() {
		return Principal{}, "", false, false
	}

	c.sessMu.RLock()
	el, ok := c.sessMap[key]
	if !ok {
		c.sessMu.RUnlock()
		return Principal{}, "", false, false
	}
	entry := el.Value.(*cachedSession)
	expired := now.Sub(entry.cachedAt) >= c.ttl || !entry.expiresAt.After(now) || entry.principal.User.Status != StatusActive
	if !expired {
		needTouch := now.Sub(entry.lastSeenAt) >= activityTouchInterval
		needPromote := c.sessLRU.Len() >= c.capacity && el != c.sessLRU.Front()
		if !needTouch && !needPromote {
			p := entry.principal
			sid := entry.sessionID
			c.sessMu.RUnlock()
			return clonePrincipal(p), sid, false, true
		}
	}
	c.sessMu.RUnlock()

	c.sessMu.Lock()
	el, ok = c.sessMap[key]
	if !ok {
		c.sessMu.Unlock()
		return Principal{}, "", false, false
	}
	entry = el.Value.(*cachedSession)
	if now.Sub(entry.cachedAt) >= c.ttl || !entry.expiresAt.After(now) || entry.principal.User.Status != StatusActive {
		c.removeSessionLocked(el)
		c.sessMu.Unlock()
		return Principal{}, "", false, false
	}
	c.sessLRU.MoveToFront(el)
	shouldTouch := false
	if now.Sub(entry.lastSeenAt) >= activityTouchInterval {
		entry.lastSeenAt = now
		shouldTouch = true
	}
	p := entry.principal
	sid := entry.sessionID
	c.sessMu.Unlock()
	return clonePrincipal(p), sid, shouldTouch, true
}

func (c *authCache) PutSession(key tokenHashKey, p Principal, expiresAt, lastSeenAt, now time.Time) {
	if !c.enabled() {
		return
	}
	cloned := clonePrincipal(p)
	c.sessMu.Lock()
	defer c.sessMu.Unlock()

	if el, ok := c.sessMap[key]; ok {
		c.removeSessionLocked(el)
	}
	for c.sessLRU.Len() >= c.capacity {
		if back := c.sessLRU.Back(); back != nil {
			c.removeSessionLocked(back)
		} else {
			break
		}
	}
	entry := &cachedSession{
		key:        key,
		sessionID:  p.SessionID,
		userID:     p.User.ID,
		principal:  cloned,
		expiresAt:  expiresAt,
		lastSeenAt: lastSeenAt,
		cachedAt:   now,
	}
	el := c.sessLRU.PushFront(entry)
	c.sessMap[key] = el
	if entry.userID != "" {
		if c.sessByUser[entry.userID] == nil {
			c.sessByUser[entry.userID] = make(map[tokenHashKey]struct{})
		}
		c.sessByUser[entry.userID][key] = struct{}{}
	}
	if entry.sessionID != "" {
		c.sessByID[entry.sessionID] = key
	}
}

func (c *authCache) removeSessionLocked(el *list.Element) {
	entry := el.Value.(*cachedSession)
	c.sessLRU.Remove(el)
	delete(c.sessMap, entry.key)
	if set := c.sessByUser[entry.userID]; set != nil {
		delete(set, entry.key)
		if len(set) == 0 {
			delete(c.sessByUser, entry.userID)
		}
	}
	if entry.sessionID != "" {
		if cur, ok := c.sessByID[entry.sessionID]; ok && cur == entry.key {
			delete(c.sessByID, entry.sessionID)
		}
	}
}

func (c *authCache) GetAPIToken(key tokenHashKey, now time.Time) (Principal, string, bool, bool) {
	if !c.enabled() {
		return Principal{}, "", false, false
	}

	c.tokMu.RLock()
	el, ok := c.tokMap[key]
	if !ok {
		c.tokMu.RUnlock()
		return Principal{}, "", false, false
	}
	entry := el.Value.(*cachedAPIToken)
	expired := now.Sub(entry.cachedAt) >= c.ttl || (entry.expiresAt != nil && !entry.expiresAt.After(now)) || entry.principal.User.Status != StatusActive
	if !expired {
		needTouch := entry.lastUsedAt == nil || now.Sub(*entry.lastUsedAt) >= activityTouchInterval
		needPromote := c.tokLRU.Len() >= c.capacity && el != c.tokLRU.Front()
		if !needTouch && !needPromote {
			p := entry.principal
			tid := entry.tokenID
			c.tokMu.RUnlock()
			return clonePrincipal(p), tid, false, true
		}
	}
	c.tokMu.RUnlock()

	c.tokMu.Lock()
	el, ok = c.tokMap[key]
	if !ok {
		c.tokMu.Unlock()
		return Principal{}, "", false, false
	}
	entry = el.Value.(*cachedAPIToken)
	if now.Sub(entry.cachedAt) >= c.ttl || (entry.expiresAt != nil && !entry.expiresAt.After(now)) || entry.principal.User.Status != StatusActive {
		c.removeAPITokenLocked(el)
		c.tokMu.Unlock()
		return Principal{}, "", false, false
	}
	c.tokLRU.MoveToFront(el)
	shouldTouch := false
	if entry.lastUsedAt == nil || now.Sub(*entry.lastUsedAt) >= activityTouchInterval {
		t := now
		entry.lastUsedAt = &t
		shouldTouch = true
	}
	p := entry.principal
	tid := entry.tokenID
	c.tokMu.Unlock()
	return clonePrincipal(p), tid, shouldTouch, true
}

func (c *authCache) PutAPIToken(key tokenHashKey, p Principal, expiresAt, lastUsedAt *time.Time, now time.Time) {
	if !c.enabled() {
		return
	}
	cloned := clonePrincipal(p)
	var expCopy, usedCopy *time.Time
	if expiresAt != nil {
		t := *expiresAt
		expCopy = &t
	}
	if lastUsedAt != nil {
		t := *lastUsedAt
		usedCopy = &t
	}
	c.tokMu.Lock()
	defer c.tokMu.Unlock()

	if el, ok := c.tokMap[key]; ok {
		c.removeAPITokenLocked(el)
	}
	for c.tokLRU.Len() >= c.capacity {
		if back := c.tokLRU.Back(); back != nil {
			c.removeAPITokenLocked(back)
		} else {
			break
		}
	}
	entry := &cachedAPIToken{
		key:        key,
		tokenID:    p.TokenID,
		userID:     p.User.ID,
		principal:  cloned,
		expiresAt:  expCopy,
		lastUsedAt: usedCopy,
		cachedAt:   now,
	}
	el := c.tokLRU.PushFront(entry)
	c.tokMap[key] = el
	if entry.userID != "" {
		if c.tokByUser[entry.userID] == nil {
			c.tokByUser[entry.userID] = make(map[tokenHashKey]struct{})
		}
		c.tokByUser[entry.userID][key] = struct{}{}
	}
	if entry.tokenID != "" {
		c.tokByID[entry.tokenID] = key
	}
}

func (c *authCache) removeAPITokenLocked(el *list.Element) {
	entry := el.Value.(*cachedAPIToken)
	c.tokLRU.Remove(el)
	delete(c.tokMap, entry.key)
	if set := c.tokByUser[entry.userID]; set != nil {
		delete(set, entry.key)
		if len(set) == 0 {
			delete(c.tokByUser, entry.userID)
		}
	}
	if entry.tokenID != "" {
		if cur, ok := c.tokByID[entry.tokenID]; ok && cur == entry.key {
			delete(c.tokByID, entry.tokenID)
		}
	}
}

func (c *authCache) GetSpacePerm(userID, spaceID string, now time.Time) (string, bool) {
	if !c.enabled() {
		return "", false
	}
	k := spacePermKey{userID: userID, spaceID: spaceID}

	c.permMu.RLock()
	el, ok := c.permMap[k]
	if !ok {
		c.permMu.RUnlock()
		return "", false
	}
	entry := el.Value.(*cachedSpacePerm)
	if now.Sub(entry.cachedAt) < c.ttl && (c.permLRU.Len() < c.capacity || el == c.permLRU.Front()) {
		perm := entry.perm
		c.permMu.RUnlock()
		return perm, true
	}
	c.permMu.RUnlock()

	c.permMu.Lock()
	defer c.permMu.Unlock()
	el, ok = c.permMap[k]
	if !ok {
		return "", false
	}
	entry = el.Value.(*cachedSpacePerm)
	if now.Sub(entry.cachedAt) >= c.ttl {
		c.removePermLocked(el)
		return "", false
	}
	c.permLRU.MoveToFront(el)
	return entry.perm, true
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

	c.permMu.RLock()
	el, ok := c.permMap[k]
	if !ok {
		c.permMu.RUnlock()
		return "", false
	}
	entry := el.Value.(*cachedSpacePerm)
	if now.Sub(entry.cachedAt) < c.ttl {
		if !entry.userOnly && (entry.orgID != user.OrgID || entry.role != user.Role || entry.deptID != dept) {
			c.permMu.RUnlock()
			return "", false
		}
		if c.permLRU.Len() < c.capacity || el == c.permLRU.Front() {
			perm := entry.perm
			c.permMu.RUnlock()
			return perm, true
		}
	}
	c.permMu.RUnlock()

	c.permMu.Lock()
	defer c.permMu.Unlock()
	el, ok = c.permMap[k]
	if !ok {
		return "", false
	}
	entry = el.Value.(*cachedSpacePerm)
	if now.Sub(entry.cachedAt) >= c.ttl {
		c.removePermLocked(el)
		return "", false
	}
	// If populated with an explicit User snapshot, ensure caller's role/org/dept match.
	if !entry.userOnly && (entry.orgID != user.OrgID || entry.role != user.Role || entry.deptID != dept) {
		return "", false
	}
	c.permLRU.MoveToFront(el)
	return entry.perm, true
}

func (c *authCache) PutSpacePerm(userID, orgID, deptID, role, spaceID, perm string, userOnly bool, now time.Time) {
	if !c.enabled() {
		return
	}
	k := spacePermKey{userID: userID, spaceID: spaceID}
	c.permMu.Lock()
	defer c.permMu.Unlock()

	if el, ok := c.permMap[k]; ok {
		c.removePermLocked(el)
	}
	for c.permLRU.Len() >= c.capacity {
		if back := c.permLRU.Back(); back != nil {
			c.removePermLocked(back)
		} else {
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
	el := c.permLRU.PushFront(entry)
	c.permMap[k] = el
	if c.permByUser[userID] == nil {
		c.permByUser[userID] = make(map[spacePermKey]struct{})
	}
	c.permByUser[userID][k] = struct{}{}
	if c.permBySpace[spaceID] == nil {
		c.permBySpace[spaceID] = make(map[spacePermKey]struct{})
	}
	c.permBySpace[spaceID][k] = struct{}{}
}

func (c *authCache) removePermLocked(el *list.Element) {
	entry := el.Value.(*cachedSpacePerm)
	c.permLRU.Remove(el)
	delete(c.permMap, entry.key)
	if set := c.permByUser[entry.key.userID]; set != nil {
		delete(set, entry.key)
		if len(set) == 0 {
			delete(c.permByUser, entry.key.userID)
		}
	}
	if set := c.permBySpace[entry.key.spaceID]; set != nil {
		delete(set, entry.key)
		if len(set) == 0 {
			delete(c.permBySpace, entry.key.spaceID)
		}
	}
}

func (c *authCache) InvalidateUser(userID string) {
	if c == nil {
		return
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return
	}

	c.sessMu.Lock()
	if set := c.sessByUser[userID]; len(set) > 0 {
		keys := make([]tokenHashKey, 0, len(set))
		for k := range set {
			keys = append(keys, k)
		}
		for _, k := range keys {
			if el, ok := c.sessMap[k]; ok {
				c.removeSessionLocked(el)
			}
		}
	}
	c.sessMu.Unlock()

	c.tokMu.Lock()
	if set := c.tokByUser[userID]; len(set) > 0 {
		keys := make([]tokenHashKey, 0, len(set))
		for k := range set {
			keys = append(keys, k)
		}
		for _, k := range keys {
			if el, ok := c.tokMap[k]; ok {
				c.removeAPITokenLocked(el)
			}
		}
	}
	c.tokMu.Unlock()

	c.permMu.Lock()
	if set := c.permByUser[userID]; len(set) > 0 {
		keys := make([]spacePermKey, 0, len(set))
		for k := range set {
			keys = append(keys, k)
		}
		for _, k := range keys {
			if el, ok := c.permMap[k]; ok {
				c.removePermLocked(el)
			}
		}
	}
	c.permMu.Unlock()
}

func (c *authCache) InvalidateSpace(spaceID string) {
	if c == nil {
		return
	}
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return
	}
	c.permMu.Lock()
	defer c.permMu.Unlock()

	if set := c.permBySpace[spaceID]; len(set) > 0 {
		keys := make([]spacePermKey, 0, len(set))
		for k := range set {
			keys = append(keys, k)
		}
		for _, k := range keys {
			if el, ok := c.permMap[k]; ok {
				c.removePermLocked(el)
			}
		}
	}
}

func (c *authCache) InvalidateSessionHash(key tokenHashKey) {
	if c == nil {
		return
	}
	c.sessMu.Lock()
	defer c.sessMu.Unlock()
	if el, ok := c.sessMap[key]; ok {
		c.removeSessionLocked(el)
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
	c.sessMu.Lock()
	defer c.sessMu.Unlock()
	if key, ok := c.sessByID[sessionID]; ok {
		if el, ok := c.sessMap[key]; ok {
			c.removeSessionLocked(el)
		}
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
	c.tokMu.Lock()
	defer c.tokMu.Unlock()
	if key, ok := c.tokByID[tokenID]; ok {
		if el, ok := c.tokMap[key]; ok {
			c.removeAPITokenLocked(el)
		}
	}
}

func (c *authCache) InvalidateAll() {
	if c == nil {
		return
	}
	c.sessMu.Lock()
	c.sessMap = make(map[tokenHashKey]*list.Element)
	c.sessLRU.Init()
	c.sessByUser = make(map[string]map[tokenHashKey]struct{})
	c.sessByID = make(map[string]tokenHashKey)
	c.sessMu.Unlock()

	c.tokMu.Lock()
	c.tokMap = make(map[tokenHashKey]*list.Element)
	c.tokLRU.Init()
	c.tokByUser = make(map[string]map[tokenHashKey]struct{})
	c.tokByID = make(map[string]tokenHashKey)
	c.tokMu.Unlock()

	c.permMu.Lock()
	c.permMap = make(map[spacePermKey]*list.Element)
	c.permLRU.Init()
	c.permByUser = make(map[string]map[spacePermKey]struct{})
	c.permBySpace = make(map[string]map[spacePermKey]struct{})
	c.permMu.Unlock()
}

func (c *authCache) stats() (sessions, tokens, perms int) {
	if c == nil {
		return 0, 0, 0
	}
	c.sessMu.RLock()
	sessions = len(c.sessMap)
	c.sessMu.RUnlock()
	c.tokMu.RLock()
	tokens = len(c.tokMap)
	c.tokMu.RUnlock()
	c.permMu.RLock()
	perms = len(c.permMap)
	c.permMu.RUnlock()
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
