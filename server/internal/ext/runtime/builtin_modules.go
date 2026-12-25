package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	// ErrBuiltinModuleNotFound is returned when toggling an unknown built-in module slug.
	ErrBuiltinModuleNotFound = errors.New("runtime: built-in module not found")
	// ErrBuiltinModuleCoreLocked is returned when attempting to disable a permanently locked core module.
	ErrBuiltinModuleCoreLocked = errors.New("runtime: core-locked module cannot be disabled")
)

// CapBuiltinModuleController is the typed Cordis capability token exposing the live
// BuiltinModuleController to the HTTP router and P0-3 preset orchestrator without coupling.
var CapBuiltinModuleController = NewToken[*BuiltinModuleController]("core.svc.builtin_module_controller", "v2")

// BuiltinModuleDescriptor defines static metadata and alias resolution for a built-in module.
type BuiltinModuleDescriptor struct {
	Slug       string
	Aliases    []string
	Name       string
	NameZH     string
	Category   string
	CoreLocked bool
}

// BuiltinModuleState represents the persisted and runtime activation state of a built-in module.
type BuiltinModuleState struct {
	Slug       string         `json:"slug"`
	Name       string         `json:"name"`
	NameZH     string         `json:"name_zh,omitempty"`
	Category   string         `json:"category"`
	Enabled    bool           `json:"enabled"`
	CoreLocked bool           `json:"core_locked"`
	Source     string         `json:"source"`
	ConfigJSON map[string]any `json:"config_json,omitempty"`
	UpdatedBy  string         `json:"updated_by,omitempty"`
	UpdatedAt  time.Time      `json:"updated_at"`
}

// BuiltinModuleToggleController is the minimal decoupled interface exported for
// HTTP control-plane handlers and P0-3 preset orchestration (`apply-preset`).
type BuiltinModuleToggleController interface {
	ListBuiltinModules(ctx context.Context) ([]BuiltinModuleState, error)
	SetBuiltinModuleEnabled(ctx context.Context, slug string, enabled bool, actor string) (BuiltinModuleState, error)
}

// DefaultBuiltinModuleCatalog returns the canonical ordered inventory of all L1 core-locked
// microkernel primitives and all 19 runtime-toggleable built-in L3 modules.
func DefaultBuiltinModuleCatalog() []BuiltinModuleDescriptor {
	return []BuiltinModuleDescriptor{
		// L1 Immutable Microkernel Core (permanently core_locked)
		{Slug: "auth", Name: "Identity & RBAC", NameZH: "身份与权限微核", Category: "core", CoreLocked: true},
		{Slug: "spaces", Name: "Workspaces & ACL", NameZH: "空间与访问控制", Category: "core", CoreLocked: true},
		{Slug: "gateway", Name: "AI Model Gateway", NameZH: "模型网关与配额", Category: "core", CoreLocked: true},
		{Slug: "approvals", Name: "HITL Approvals & Audit", NameZH: "高危审批与不可篡改审计", Category: "core", CoreLocked: true},
		{Slug: "brand", Name: "Brand & Theme Engine", NameZH: "品牌与主题引擎", Category: "core", CoreLocked: true},
		{Slug: "ops", Name: "Operations & Backup", NameZH: "运维监控与备份", Category: "core", CoreLocked: true},

		// L3 Built-in Data & Foundation Modules (runtime toggleable)
		{Slug: "kb", Aliases: []string{"ext-vfs", "ext-kb"}, Name: "Knowledge Base & VFS", NameZH: "知识库与文件空间", Category: "foundation"},
		{Slug: "tables", Aliases: []string{"ext-tables"}, Name: "Structured Tables", NameZH: "多维数据表", Category: "foundation"},
		{Slug: "ontology", Aliases: []string{"ext-ontology", "mod-ontology"}, Name: "Enterprise Ontology", NameZH: "企业数据本体", Category: "foundation"},
		{Slug: "connectors", Aliases: []string{"ext-connectors", "mod-connectors"}, Name: "Data Connectors", NameZH: "外部数据连接器", Category: "integration"},
		{Slug: "collab", Aliases: []string{"ext-collab"}, Name: "Comments & Collaboration", NameZH: "批注与协作", Category: "foundation"},
		{Slug: "dev-studio", Aliases: []string{"devstudio", "ext-devstudio"}, Name: "Developer Studio", NameZH: "开发工作台", Category: "developer"},
		{Slug: "workflows", Aliases: []string{"ext-workflows"}, Name: "Automation Workflows", NameZH: "自动化工作流", Category: "automation"},
		{Slug: "git-kb", Aliases: []string{"gitkb", "ext-git"}, Name: "Git Knowledge Base", NameZH: "Git 知识库同步", Category: "knowledge"},
		{Slug: "kb-connectors", Aliases: []string{"kbconnectors", "ext-kb-connectors"}, Name: "Knowledge Connectors", NameZH: "外部文档连接器", Category: "knowledge"},
		{Slug: "ext-refinery", Aliases: []string{"refinery"}, Name: "Document Refinery", NameZH: "文档解析精炼", Category: "knowledge"},
		{Slug: "rag-pgvector", Aliases: []string{"ragpgvector", "ext-rag-pgvector"}, Name: "Vector RAG (pgvector)", NameZH: "向量语义检索", Category: "knowledge"},

		// L3 Built-in Workspace & Integration Modules (runtime toggleable)
		{Slug: "conversations", Aliases: []string{"ext-conversations", "hub", "hub-chat"}, Name: "Hub Conversations", NameZH: "AI 会话与协作中枢", Category: "workspace"},
		{Slug: "meetings", Aliases: []string{"ext-meetings"}, Name: "Meetings & Voice", NameZH: "会议纪要与语音转写", Category: "workspace"},
		{Slug: "mod-calendar", Aliases: []string{"calendar", "ext-calendar"}, Name: "Calendar & Scheduling", NameZH: "日历与日程", Category: "workspace"},
		{Slug: "projects", Aliases: []string{"ext-projects"}, Name: "Projects", NameZH: "项目协作", Category: "workspace"},
		{Slug: "agent-rooms", Aliases: []string{"agentrooms", "ext-agentrooms"}, Name: "Agent Rooms", NameZH: "多智能体房间", Category: "workspace"},
		{Slug: "channels", Aliases: []string{"ext-channels"}, Name: "IM Channels", NameZH: "外部 IM 通道", Category: "integration"},
		{Slug: "cloud-assets", Aliases: []string{"cloudassets", "ext-cloudassets"}, Name: "Cloud Assets Sync", NameZH: "云盘资产同步", Category: "integration"},
		{Slug: "samples", Aliases: []string{"ext-samples"}, Name: "Starter Samples", NameZH: "行业示例模板", Category: "workspace"},
	}
}

// BuiltinModuleController manages runtime enable/disable state for built-in L3 modules,
// persists state in PostgreSQL `instance_plugin_states` & `instance_runtime_settings`
// (never executing DROP TABLE), coordinates Cordis Container activation/deactivation and
// idempotent single-module migrations, and broadcasts ui_manifest_changed notifications.
type BuiltinModuleController struct {
	pool      *pgxpool.Pool
	catalog   []BuiltinModuleDescriptor
	bySlug    map[string]BuiltinModuleDescriptor
	aliasMap  map[string]string
	container *Container
	migrateFn func(ctx context.Context, slug string) error

	mu           sync.Mutex
	states       map[string]BuiltinModuleState
	activePreset string
	nextChangeID uint64
	onChange     map[uint64]func()

	disabledSnap atomic.Pointer[map[string]bool]
}

var _ BuiltinModuleToggleController = (*BuiltinModuleController)(nil)

// BuiltinModuleControllerConfig configures a BuiltinModuleController.
type BuiltinModuleControllerConfig struct {
	Pool      *pgxpool.Pool
	Container *Container
	MigrateFn func(ctx context.Context, slug string) error
	Catalog   []BuiltinModuleDescriptor
}

// NewBuiltinModuleController constructs a BuiltinModuleController.
func NewBuiltinModuleController(cfg BuiltinModuleControllerConfig) *BuiltinModuleController {
	catalog := cfg.Catalog
	if len(catalog) == 0 {
		catalog = DefaultBuiltinModuleCatalog()
	}
	bySlug := make(map[string]BuiltinModuleDescriptor, len(catalog))
	aliasMap := make(map[string]string, len(catalog)*3)
	states := make(map[string]BuiltinModuleState, len(catalog))
	now := time.Now().UTC()
	for _, desc := range catalog {
		slug := strings.ToLower(strings.TrimSpace(desc.Slug))
		desc.Slug = slug
		bySlug[slug] = desc
		aliasMap[slug] = slug
		for _, a := range desc.Aliases {
			if norm := strings.ToLower(strings.TrimSpace(a)); norm != "" {
				aliasMap[norm] = slug
			}
		}
		states[slug] = BuiltinModuleState{
			Slug:       slug,
			Name:       desc.Name,
			NameZH:     desc.NameZH,
			Category:   desc.Category,
			Enabled:    desc.CoreLocked,
			CoreLocked: desc.CoreLocked,
			Source:     sourceForDescriptor(desc),
			ConfigJSON: map[string]any{},
			UpdatedAt:  now,
		}
	}
	ctrl := &BuiltinModuleController{
		pool:      cfg.Pool,
		catalog:   catalog,
		bySlug:    bySlug,
		aliasMap:  aliasMap,
		container: cfg.Container,
		migrateFn: cfg.MigrateFn,
		states:    states,
		onChange:  make(map[uint64]func()),
	}
	ctrl.publishDisabledSnapshotLocked()
	return ctrl
}

func sourceForDescriptor(desc BuiltinModuleDescriptor) string {
	if desc.CoreLocked {
		return "core"
	}
	return "profile"
}

// BindRuntime attaches the live Cordis Container and single-module migrator after core startup.
func (c *BuiltinModuleController) BindRuntime(container *Container, migrateFn func(ctx context.Context, slug string) error) {
	c.mu.Lock()
	c.container = container
	if migrateFn != nil {
		c.migrateFn = migrateFn
	}
	c.mu.Unlock()
}

// ResolveSlug normalizes a slug or alias (e.g. "gitkb", "calendar", "ext-vfs", "hub")
// into its canonical built-in module slug.
func (c *BuiltinModuleController) ResolveSlug(raw string) (string, bool) {
	if c == nil {
		return "", false
	}
	key := strings.ToLower(strings.TrimSpace(raw))
	if key == "" {
		return "", false
	}
	slug, ok := c.aliasMap[key]
	return slug, ok
}

// OnChange registers a synchronous callback invoked after any module enable/disable mutation.
// Returns an idempotent unsubscribe function.
func (c *BuiltinModuleController) OnChange(fn func()) func() {
	if c == nil || fn == nil {
		return func() {}
	}
	c.mu.Lock()
	c.nextChangeID++
	id := c.nextChangeID
	c.onChange[id] = fn
	c.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			delete(c.onChange, id)
			c.mu.Unlock()
		})
	}
}

// IsModuleEnabled reports whether slug (or alias) is currently enabled (lock-free).
func (c *BuiltinModuleController) IsModuleEnabled(rawSlug string) bool {
	if c == nil {
		return true
	}
	slug, ok := c.ResolveSlug(rawSlug)
	if !ok {
		return false
	}
	if desc, exists := c.bySlug[slug]; exists && desc.CoreLocked {
		return true
	}
	snap := c.disabledSnap.Load()
	if snap == nil {
		return true
	}
	return !(*snap)[slug]
}

// DisabledModuleSlugs returns a read-only lock-free snapshot map of currently disabled L3 module slugs.
func (c *BuiltinModuleController) DisabledModuleSlugs() map[string]bool {
	if c == nil {
		return nil
	}
	snap := c.disabledSnap.Load()
	if snap == nil {
		return nil
	}
	return *snap
}

// LoadOrSeed loads persisted module states from PostgreSQL `instance_plugin_states`.
// When the table is empty (first boot), it seeds all toggleable built-in modules from
// profileDefaults (`source='profile'`) and records activeProfile in `instance_runtime_settings`.
// When rows already exist, persisted DB states take precedence over FDBASE_PROFILE.
func (c *BuiltinModuleController) LoadOrSeed(ctx context.Context, activeProfile string, profileDefaults map[string]bool) (map[string]bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	now := time.Now().UTC()
	existing := make(map[string]BuiltinModuleState)

	if c.pool != nil {
		rows, err := c.pool.Query(ctx, `
			SELECT slug, enabled, config_json, source, COALESCE(updated_by, ''), updated_at
			FROM instance_plugin_states
		`)
		if err != nil {
			return nil, fmt.Errorf("load instance_plugin_states: %w", err)
		}
		for rows.Next() {
			var (
				slug      string
				enabled   bool
				cfgRaw    []byte
				source    string
				updatedBy string
				updatedAt time.Time
			)
			if scanErr := rows.Scan(&slug, &enabled, &cfgRaw, &source, &updatedBy, &updatedAt); scanErr != nil {
				rows.Close()
				return nil, fmt.Errorf("scan instance_plugin_states: %w", scanErr)
			}
			canonical, ok := c.ResolveSlug(slug)
			if !ok {
				continue
			}
			desc := c.bySlug[canonical]
			cfgMap := map[string]any{}
			if len(cfgRaw) > 0 {
				_ = json.Unmarshal(cfgRaw, &cfgMap)
			}
			if desc.CoreLocked {
				enabled = true
			}
			existing[canonical] = BuiltinModuleState{
				Slug:       canonical,
				Name:       desc.Name,
				NameZH:     desc.NameZH,
				Category:   desc.Category,
				Enabled:    enabled,
				CoreLocked: desc.CoreLocked,
				Source:     strings.TrimSpace(source),
				ConfigJSON: cfgMap,
				UpdatedBy:  updatedBy,
				UpdatedAt:  updatedAt.UTC(),
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, fmt.Errorf("iterate instance_plugin_states: %w", err)
		}
		rows.Close()

		var presetID string
		err = c.pool.QueryRow(ctx, `SELECT active_preset_id FROM instance_runtime_settings WHERE id = 1`).Scan(&presetID)
		if err == nil {
			c.activePreset = strings.TrimSpace(presetID)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("load instance_runtime_settings: %w", err)
		}
	}

	seededAny := false
	for _, desc := range c.catalog {
		if desc.CoreLocked {
			c.states[desc.Slug] = BuiltinModuleState{
				Slug:       desc.Slug,
				Name:       desc.Name,
				NameZH:     desc.NameZH,
				Category:   desc.Category,
				Enabled:    true,
				CoreLocked: true,
				Source:     "core",
				ConfigJSON: map[string]any{},
				UpdatedAt:  now,
			}
			continue
		}
		if st, ok := existing[desc.Slug]; ok {
			if st.Source == "" {
				st.Source = "profile"
			}
			c.states[desc.Slug] = st
			continue
		}
		enabled := profileDefaults[desc.Slug]
		st := BuiltinModuleState{
			Slug:       desc.Slug,
			Name:       desc.Name,
			NameZH:     desc.NameZH,
			Category:   desc.Category,
			Enabled:    enabled,
			CoreLocked: false,
			Source:     "profile",
			ConfigJSON: map[string]any{},
			UpdatedBy:  "system",
			UpdatedAt:  now,
		}
		c.states[desc.Slug] = st
		if c.pool != nil {
			if err := c.upsertStateDB(ctx, st); err != nil {
				return nil, fmt.Errorf("seed instance_plugin_states (%s): %w", desc.Slug, err)
			}
			seededAny = true
		}
	}

	if c.pool != nil && (seededAny || len(existing) == 0) {
		if _, err := c.pool.Exec(ctx, `
			INSERT INTO instance_runtime_settings (id, active_preset_id, active_profile, updated_by, updated_at)
			VALUES (1, '', $1, 'system', NOW())
			ON CONFLICT (id) DO NOTHING
		`, strings.TrimSpace(activeProfile)); err != nil {
			return nil, fmt.Errorf("seed instance_runtime_settings: %w", err)
		}
	}

	c.publishDisabledSnapshotLocked()
	return c.enabledMapLocked(), nil
}

// ListBuiltinModules returns the ordered inventory of all built-in modules and their live states.
func (c *BuiltinModuleController) ListBuiltinModules(_ context.Context) ([]BuiltinModuleState, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]BuiltinModuleState, 0, len(c.catalog))
	for _, desc := range c.catalog {
		st := c.states[desc.Slug]
		st.ConfigJSON = cloneAnyMap(st.ConfigJSON)
		out = append(out, st)
	}
	return out, nil
}

// ActivePreset returns the currently recorded active preset ID (empty if none applied).
func (c *BuiltinModuleController) ActivePreset(ctx context.Context) (string, error) {
	if c == nil {
		return "", nil
	}
	c.mu.Lock()
	cached := c.activePreset
	pool := c.pool
	c.mu.Unlock()
	if pool == nil {
		return cached, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var presetID string
	err := pool.QueryRow(ctx, `SELECT active_preset_id FROM instance_runtime_settings WHERE id = 1`).Scan(&presetID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("read active_preset_id: %w", err)
	}
	c.mu.Lock()
	c.activePreset = strings.TrimSpace(presetID)
	c.mu.Unlock()
	return strings.TrimSpace(presetID), nil
}

// SetActivePreset records the applied preset ID in `instance_runtime_settings`.
func (c *BuiltinModuleController) SetActivePreset(ctx context.Context, presetID, actor string) error {
	if c == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	presetID = strings.TrimSpace(presetID)
	actor = strings.TrimSpace(actor)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pool != nil {
		if _, err := c.pool.Exec(ctx, `
			INSERT INTO instance_runtime_settings (id, active_preset_id, active_profile, updated_by, updated_at)
			VALUES (1, $1, '', $2, NOW())
			ON CONFLICT (id) DO UPDATE SET
				active_preset_id = EXCLUDED.active_preset_id,
				updated_by = EXCLUDED.updated_by,
				updated_at = NOW()
		`, presetID, actor); err != nil {
			return fmt.Errorf("persist active_preset_id: %w", err)
		}
	}
	c.activePreset = presetID
	return nil
}

// SetBuiltinModuleEnabled toggles a built-in L3 module on or off at runtime with `source="manual"`.
func (c *BuiltinModuleController) SetBuiltinModuleEnabled(ctx context.Context, rawSlug string, enabled bool, actor string) (BuiltinModuleState, error) {
	return c.SetBuiltinModuleEnabledWithSource(ctx, rawSlug, enabled, actor, "manual")
}

// SetBuiltinModuleEnabledWithSource toggles a built-in L3 module on or off at runtime,
// running idempotent single-module migration on enable, activating/deactivating the Cordis
// plugin without ever dropping tables, persisting state to `instance_plugin_states`,
// hot-swapping HTTP route gates, and invalidating/broadcasting `ui_manifest_changed`.
func (c *BuiltinModuleController) SetBuiltinModuleEnabledWithSource(ctx context.Context, rawSlug string, enabled bool, actor, source string) (BuiltinModuleState, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	slug, ok := c.ResolveSlug(rawSlug)
	if !ok {
		return BuiltinModuleState{}, fmt.Errorf("%w: %q", ErrBuiltinModuleNotFound, rawSlug)
	}
	desc := c.bySlug[slug]
	if desc.CoreLocked {
		if !enabled {
			return BuiltinModuleState{}, fmt.Errorf("%w: %q", ErrBuiltinModuleCoreLocked, slug)
		}
		c.mu.Lock()
		st := c.states[slug]
		c.mu.Unlock()
		st.ConfigJSON = cloneAnyMap(st.ConfigJSON)
		return st, nil
	}

	actor = strings.TrimSpace(actor)
	if actor == "" {
		actor = "system"
	}
	source = strings.TrimSpace(source)
	if source == "" {
		source = "manual"
	}

	c.mu.Lock()
	prev := c.states[slug]
	container := c.container
	migrateFn := c.migrateFn

	if enabled {
		if migrateFn != nil {
			if err := migrateFn(ctx, slug); err != nil {
				c.mu.Unlock()
				return BuiltinModuleState{}, fmt.Errorf("migrate built-in module %q: %w", slug, err)
			}
		}
		if container != nil && !container.IsActive(slug) {
			if err := container.ActivatePlugin(ctx, slug); err != nil {
				c.mu.Unlock()
				return BuiltinModuleState{}, fmt.Errorf("activate built-in module %q: %w", slug, err)
			}
		}
	} else {
		if container != nil && container.IsActive(slug) {
			if err := container.DeactivatePlugin(ctx, slug); err != nil {
				c.mu.Unlock()
				return BuiltinModuleState{}, fmt.Errorf("deactivate built-in module %q: %w", slug, err)
			}
		}
	}

	now := time.Now().UTC()
	next := BuiltinModuleState{
		Slug:       slug,
		Name:       desc.Name,
		NameZH:     desc.NameZH,
		Category:   desc.Category,
		Enabled:    enabled,
		CoreLocked: false,
		Source:     source,
		ConfigJSON: cloneAnyMap(prev.ConfigJSON),
		UpdatedBy:  actor,
		UpdatedAt:  now,
	}

	if c.pool != nil {
		if err := c.upsertStateDB(ctx, next); err != nil {
			// Roll back runtime plugin state so in-memory & DB stay strictly consistent.
			if container != nil {
				if enabled && !prev.Enabled {
					_ = container.DeactivatePlugin(ctx, slug)
				} else if !enabled && prev.Enabled {
					_ = container.ActivatePlugin(ctx, slug)
				}
			}
			c.mu.Unlock()
			return BuiltinModuleState{}, fmt.Errorf("persist instance_plugin_states (%s): %w", slug, err)
		}
	}

	c.states[slug] = next
	// Keep any cascade-drained dependents synchronized in memory and DB when deactivating.
	if !enabled && container != nil {
		for _, other := range c.catalog {
			if other.CoreLocked || other.Slug == slug {
				continue
			}
			if st := c.states[other.Slug]; st.Enabled && !container.IsActive(other.Slug) {
				st.Enabled = false
				st.Source = source
				st.UpdatedBy = actor
				st.UpdatedAt = now
				c.states[other.Slug] = st
				if c.pool != nil {
					_ = c.upsertStateDB(ctx, st)
				}
			}
		}
	}

	c.publishDisabledSnapshotLocked()
	callbacks := make([]func(), 0, len(c.onChange))
	for _, fn := range c.onChange {
		callbacks = append(callbacks, fn)
	}
	c.mu.Unlock()

	for _, fn := range callbacks {
		fn()
	}

	reason := "module_disabled"
	if enabled {
		reason = "module_enabled"
	}
	if container != nil {
		container.NotifyUIManifestChanged(ctx, slug, enabled, reason)
	}

	next.ConfigJSON = cloneAnyMap(next.ConfigJSON)
	return next, nil
}

func (c *BuiltinModuleController) upsertStateDB(ctx context.Context, st BuiltinModuleState) error {
	cfgBytes, err := json.Marshal(nonNilMap(st.ConfigJSON))
	if err != nil {
		cfgBytes = []byte("{}")
	}
	_, err = c.pool.Exec(ctx, `
		INSERT INTO instance_plugin_states (slug, enabled, config_json, source, updated_by, updated_at)
		VALUES ($1, $2, $3::jsonb, $4, $5, $6)
		ON CONFLICT (slug) DO UPDATE SET
			enabled     = EXCLUDED.enabled,
			config_json = EXCLUDED.config_json,
			source      = EXCLUDED.source,
			updated_by  = EXCLUDED.updated_by,
			updated_at  = EXCLUDED.updated_at
	`, st.Slug, st.Enabled, string(cfgBytes), st.Source, st.UpdatedBy, st.UpdatedAt.UTC())
	return err
}

func (c *BuiltinModuleController) publishDisabledSnapshotLocked() {
	disabled := make(map[string]bool)
	for _, desc := range c.catalog {
		if desc.CoreLocked {
			continue
		}
		if st, ok := c.states[desc.Slug]; !ok || !st.Enabled {
			disabled[desc.Slug] = true
		}
	}
	c.disabledSnap.Store(&disabled)
}

func (c *BuiltinModuleController) enabledMapLocked() map[string]bool {
	out := make(map[string]bool, len(c.catalog))
	for _, desc := range c.catalog {
		if desc.CoreLocked {
			continue
		}
		if st, ok := c.states[desc.Slug]; ok && st.Enabled {
			out[desc.Slug] = true
		}
	}
	return out
}

// KnownToggleableSlugs returns the sorted list of all runtime-toggleable L3 module slugs.
func (c *BuiltinModuleController) KnownToggleableSlugs() []string {
	if c == nil {
		return nil
	}
	out := make([]string, 0, len(c.catalog))
	for _, d := range c.catalog {
		if !d.CoreLocked {
			out = append(out, d.Slug)
		}
	}
	sort.Strings(out)
	return out
}

func nonNilMap(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

func cloneAnyMap(m map[string]any) map[string]any {
	if len(m) == 0 {
		return map[string]any{}
	}
	cp := make(map[string]any, len(m))
	for k, v := range m {
		cp[k] = v
	}
	return cp
}
