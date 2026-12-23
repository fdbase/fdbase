package httpx

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// standard12UISlotsList enumerates the exact 12 canonical UI Shell slots defined in
// web/src/shell/plugin-registry.ts and docs/ARCHITECTURE.md §2.2.
var standard12UISlotsList = [...]string{
	"nav.workspace",
	"nav.operations",
	"view.route",
	"space.rightPanel",
	"space.previewTab",
	"space.fileBadge",
	"space.fileAction",
	"resource.drawer",
	"hub.toolRenderer",
	"hub.contextProvider",
	"command.provider",
	"settings.opsSection",
}

// StandardUISlots returns a fresh copy of the 12 canonical UI Shell slot identifiers.
func StandardUISlots() []string {
	out := make([]string, len(standard12UISlotsList))
	copy(out, standard12UISlotsList[:])
	return out
}

// IsStandardUISlot reports whether slot is one of the 12 canonical UI Shell slots.
func IsStandardUISlot(slot string) bool {
	switch slot {
	case "nav.workspace",
		"nav.operations",
		"view.route",
		"space.rightPanel",
		"space.previewTab",
		"space.fileBadge",
		"space.fileAction",
		"resource.drawer",
		"hub.toolRenderer",
		"hub.contextProvider",
		"command.provider",
		"settings.opsSection":
		return true
	default:
		return false
	}
}

// IsAllowedToneIRWidget reports whether widgetType is an allowed L1 Tone IR declarative block type.
func IsAllowedToneIRWidget(widgetType string) bool {
	switch widgetType {
	case "AppPage",
		"TabsContainer",
		"SplitMasterDetail",
		"FilterBarBlock",
		"MetricStrip",
		"DataGridBlock",
		"KanbanBlock",
		"ChartBlock",
		"FormBlock",
		"ApprovalActionCard",
		"ExportDocButton",
		"RunAgentButton",
		"DetailCard",
		"CalloutBanner",
		"MarkdownBlock":
		return true
	default:
		return false
	}
}

const maxToneIRDepth = 16

// ValidateToneIRDocument parses and validates a raw L1 Tone IR JSON document (either tree `root`
// format `tone.blocks/v1` or flat `blocks` array format) against allowed widgets, immutable
// `fld_*` bindings, and zero-XSS safety rules.
func ValidateToneIRDocument(raw []byte) error {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("invalid tone ir json: %w", err)
	}
	return ValidateToneIRProps(doc)
}

// ValidateToneIRProps validates an already-decoded L1 Tone IR map (`tone_ir`, `root`, or `blocks`).
func ValidateToneIRProps(doc map[string]any) error {
	if doc == nil {
		return errors.New("tone ir document is nil")
	}
	if nested, ok := doc["tone_ir"]; ok {
		sub, ok := nested.(map[string]any)
		if !ok {
			return errors.New("tone_ir must be a JSON object")
		}
		return ValidateToneIRProps(sub)
	}
	if err := checkToneIRNoXSS(doc, 0); err != nil {
		return err
	}
	if rootRaw, hasRoot := doc["root"]; hasRoot {
		if sv, ok := doc["schema_version"].(string); ok && sv != "" && sv != "tone.blocks/v1" {
			return fmt.Errorf("unsupported tone ir schema_version %q", sv)
		}
		rootObj, ok := rootRaw.(map[string]any)
		if !ok {
			return errors.New("tone ir root must be an object")
		}
		return validateToneIRNode(rootObj, 0)
	}
	if blocksRaw, hasBlocks := doc["blocks"]; hasBlocks {
		arr, ok := blocksRaw.([]any)
		if !ok || len(arr) == 0 {
			return errors.New("tone ir blocks must be a non-empty array")
		}
		for i, item := range arr {
			obj, ok := item.(map[string]any)
			if !ok {
				return fmt.Errorf("tone ir blocks[%d] must be an object", i)
			}
			if err := validateToneIRNode(obj, 0); err != nil {
				return fmt.Errorf("tone ir blocks[%d]: %w", i, err)
			}
		}
		return nil
	}
	return errors.New("tone ir document must define 'root' or 'blocks'")
}

func validateToneIRNode(node map[string]any, depth int) error {
	if depth > maxToneIRDepth {
		return fmt.Errorf("tone ir nesting depth exceeds %d", maxToneIRDepth)
	}
	typ, _ := node["type"].(string)
	if !IsAllowedToneIRWidget(typ) {
		return fmt.Errorf("disallowed tone ir widget type %q", typ)
	}
	if binding, ok := node["binding"].(map[string]any); ok {
		if err := validateToneIRBindings(binding); err != nil {
			return err
		}
	}
	if action, ok := node["action"].(map[string]any); ok {
		if err := validateToneIRBindings(action); err != nil {
			return err
		}
	}
	if childrenRaw, hasChildren := node["children"]; hasChildren {
		children, ok := childrenRaw.([]any)
		if !ok {
			return errors.New("tone ir children must be an array")
		}
		for _, ch := range children {
			chObj, ok := ch.(map[string]any)
			if !ok {
				return errors.New("tone ir child must be an object")
			}
			if err := validateToneIRNode(chObj, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateToneIRBindings(obj map[string]any) error {
	for k, v := range obj {
		switch {
		case strings.HasSuffix(k, "field_key"):
			if s, ok := v.(string); ok && s != "" && !strings.HasPrefix(s, "fld_") {
				return fmt.Errorf("tone ir %s %q must use immutable fld_* key", k, s)
			}
		case k == "filter_fields" || k == "context_fields" || k == "field_keys":
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					if s, ok := item.(string); ok && s != "" && !strings.HasPrefix(s, "fld_") {
						return fmt.Errorf("tone ir %s entry %q must use immutable fld_* key", k, s)
					}
				}
			}
		case k == "columns" || k == "metrics" || k == "form_fields":
			if arr, ok := v.([]any); ok {
				for _, item := range arr {
					if m, ok := item.(map[string]any); ok {
						if fk, ok := m["field_key"].(string); ok && fk != "" && !strings.HasPrefix(fk, "fld_") {
							return fmt.Errorf("tone ir %s field_key %q must use immutable fld_* key", k, fk)
						}
					}
				}
			}
		}
	}
	return nil
}

func checkToneIRNoXSS(v any, depth int) error {
	if depth > maxToneIRDepth+8 {
		return errors.New("tone ir depth limit exceeded")
	}
	switch x := v.(type) {
	case string:
		if hasUnsafeHTMLOrScheme(x) {
			return errors.New("tone ir contains disallowed script/XSS payload")
		}
	case map[string]any:
		for _, mv := range x {
			if err := checkToneIRNoXSS(mv, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for _, av := range x {
			if err := checkToneIRNoXSS(av, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func hasUnsafeHTMLOrScheme(s string) bool {
	if len(s) < 7 {
		return false
	}
	if strings.IndexByte(s, '<') < 0 && strings.IndexByte(s, ':') < 0 && strings.IndexByte(s, '=') < 0 {
		return false
	}
	lower := strings.ToLower(s)
	return strings.Contains(lower, "<script") ||
		strings.Contains(lower, "<iframe") ||
		strings.Contains(lower, "javascript:") ||
		strings.Contains(lower, "vbscript:") ||
		strings.Contains(lower, "onerror=") ||
		strings.Contains(lower, "onload=")
}

// UIManifestSlotContribution matches the thin UI Shell contract (web/src/api/shell.ts).
type UIManifestSlotContribution struct {
	ID         string         `json:"id"`
	Slot       string         `json:"slot"`
	Extension  string         `json:"extension,omitempty"`
	Title      string         `json:"title,omitempty"`
	TitleZH    string         `json:"title_zh,omitempty"`
	Icon       string         `json:"icon,omitempty"`
	NavKey     string         `json:"nav_key,omitempty"`
	Order      int            `json:"order,omitempty"`
	Capability string         `json:"capability,omitempty"`
	RenderTier string         `json:"render_tier,omitempty"`
	EntryURL   string         `json:"entry_url,omitempty"`
	Meta       map[string]any `json:"meta,omitempty"`
}

// UIManifestExtension reports an extension's activation state and advertised capabilities.
type UIManifestExtension struct {
	Slug         string   `json:"slug"`
	Enabled      bool     `json:"enabled"`
	Status       string   `json:"status,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
}

// UIManifestPayload is returned by GET /api/v1/extensions/ui-manifest and embedded in /api/v1/shell/bootstrap.
type UIManifestPayload struct {
	Version      uint64                       `json:"version"`
	Profile      string                       `json:"profile"`
	ETag         string                       `json:"etag"`
	Capabilities map[string]bool              `json:"capabilities"`
	Extensions   []UIManifestExtension        `json:"extensions"`
	Slots        []UIManifestSlotContribution `json:"slots"`
}

// UIManifestOptions carries host runtime state for computing a dynamic, RBAC-filtered UIManifestPayload.
type UIManifestOptions struct {
	Profile             string
	Container           *extruntime.Container
	ExtRegistry         *registry.Registry
	HasPGVector         bool
	RefineryEnabled     bool
	Principal           extsdk.Principal
	AllowedEntryOrigins []string
	// StrictSlots rejects even deprecated legacy aliases (e.g. "sidebar.nav"), admitting only the exact 12 standard slots.
	StrictSlots bool
}

// ValidateUIEntryURL validates L2/L3 plugin iframe entry_url values against a strict allowlist:
// same-origin relative paths under /apps/ or /api/v1/ext/, or explicitly allowlisted HTTPS origins.
// Rejects javascript:, data:, blob:, vbscript:, file:, protocol-relative //, path traversal, and arbitrary origins.
// Optimized for zero heap allocations on the common relative-path fast path.
func ValidateUIEntryURL(raw string, allowedOrigins ...string) (string, bool) {
	n := len(raw)
	if n == 0 {
		return "", false
	}
	// Reject leading/trailing ASCII whitespace without allocating.
	if raw[0] <= 0x20 || raw[n-1] <= 0x20 {
		return "", false
	}
	for i := 0; i < n; i++ {
		c := raw[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return "", false
		}
		if c == '%' && i+2 < n {
			b1 := raw[i+1] | 0x20
			b2 := raw[i+2] | 0x20
			if (raw[i+1] == '2' && b2 == 'e') || (raw[i+1] == '5' && b2 == 'c') || (raw[i+1] == '0' && raw[i+2] == '0') || (b1 == '2' && b2 == 'e') {
				return "", false
			}
		}
	}

	if raw[0] == '/' {
		if n >= 2 && raw[1] == '/' {
			return "", false
		}
		pathPart := raw
		if q := strings.IndexAny(raw, "?#"); q >= 0 {
			pathPart = raw[:q]
		}
		if !strings.HasPrefix(pathPart, "/apps/") && !strings.HasPrefix(pathPart, "/api/v1/ext/") {
			return "", false
		}
		// Reject "." or ".." path segments without allocating.
		for i := 0; i < len(pathPart); {
			slash := strings.IndexByte(pathPart[i:], '/')
			var seg string
			if slash < 0 {
				seg = pathPart[i:]
				i = len(pathPart)
			} else {
				seg = pathPart[i : i+slash]
				i += slash + 1
			}
			if seg == ".." || seg == "." {
				return "", false
			}
		}
		return raw, true
	}

	if len(allowedOrigins) == 0 {
		return "", false
	}
	parsed, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil || parsed.Host == "" {
		return "", false
	}
	for _, ao := range allowedOrigins {
		au, aErr := url.Parse(strings.TrimSpace(ao))
		if aErr != nil || !strings.EqualFold(au.Scheme, "https") || au.User != nil || au.Host == "" {
			continue
		}
		if strings.EqualFold(au.Host, parsed.Host) {
			return raw, true
		}
	}
	return "", false
}

var etagBufPool = sync.Pool{
	New: func() any {
		b := bytes.NewBuffer(make([]byte, 0, 2048))
		return b
	},
}

func resolveManifestSlotName(slot string, strict bool) (string, bool) {
	if IsStandardUISlot(slot) {
		return slot, true
	}
	if !strict && slot == "sidebar.nav" {
		return "nav.workspace", true
	}
	return "", false
}

func hasToneIRPayload(props map[string]any) bool {
	if props == nil {
		return false
	}
	if _, ok := props["tone_ir"]; ok {
		return true
	}
	if _, ok := props["root"]; ok {
		return true
	}
	if _, ok := props["blocks"]; ok {
		return true
	}
	return false
}

// BuildUIManifest assembles the live UI slot & capability manifest with a deterministic SHA-256 ETag.
// Enforces fail-closed 12-slot allowlisting, L2 iframe entry_url allowlisting, and L1 Tone IR validation.
func BuildUIManifest(ctx context.Context, opts UIManifestOptions) UIManifestPayload {
	profile := config.NormalizeProfile(opts.Profile)
	hasPGVector := opts.HasPGVector
	if !hasPGVector && opts.Container != nil && opts.Container.HasPGCapability("pg.extension:vector") {
		hasPGVector = true
	}

	// Strict zero-coupling capability flags:
	// - fts & native_tools are always available on pure PG17.
	// - refinery is active only when configured/enabled and profile != minimal.
	// - rag_pgvector is active only when pgvector is actually installed and profile != minimal.
	refineryActive := opts.RefineryEnabled && profile != config.ProfileMinimal
	ragActive := hasPGVector && profile != config.ProfileMinimal

	caps := map[string]bool{
		"fts":              true,
		"native_tools":     true,
		"pgvector":         hasPGVector,
		"refinery":         refineryActive,
		"ext-refinery":     refineryActive,
		"rag_pgvector":     ragActive,
		"ext-rag-pgvector": ragActive,
		"semantic_chunks":  ragActive,
		"wire_v2":          true,
		"cordis_container": opts.Container != nil,
	}

	var extensions []UIManifestExtension
	if opts.ExtRegistry == nil {
		if opts.Container != nil {
			active := opts.Container.ActivePlugins()
			extensions = make([]UIManifestExtension, len(active))
			for i, slug := range active {
				extensions[i] = UIManifestExtension{
					Slug:    slug,
					Enabled: true,
					Status:  "active",
				}
			}
			if len(extensions) > 1 {
				sort.Slice(extensions, func(i, j int) bool {
					return extensions[i].Slug < extensions[j].Slug
				})
			}
		} else {
			extensions = make([]UIManifestExtension, 0)
		}
	} else {
		regList := opts.ExtRegistry.List()
		extBySlug := make(map[string]UIManifestExtension, len(regList))
		for _, snap := range regList {
			status := "ready"
			if snap.Health.State != "" {
				status = snap.Health.State
			}
			extCaps := make([]string, len(snap.Slots))
			for i, sl := range snap.Slots {
				extCaps[i] = string(sl)
			}
			extBySlug[snap.Slug] = UIManifestExtension{
				Slug:         snap.Slug,
				Enabled:      true,
				Status:       status,
				Capabilities: extCaps,
			}
		}
		if opts.Container != nil {
			for _, slug := range opts.Container.ActivePlugins() {
				if _, exists := extBySlug[slug]; !exists {
					extBySlug[slug] = UIManifestExtension{
						Slug:    slug,
						Enabled: true,
						Status:  "active",
					}
				}
			}
		}
		extensions = make([]UIManifestExtension, 0, len(extBySlug))
		for _, e := range extBySlug {
			extensions = append(extensions, e)
		}
		sort.Slice(extensions, func(i, j int) bool {
			return extensions[i].Slug < extensions[j].Slug
		})
	}

	var slots []UIManifestSlotContribution
	var version uint64 = 1
	if opts.Container != nil {
		rtManifest := opts.Container.UIManifest(ctx, opts.Principal)
		if rtManifest.Version > 0 {
			version = rtManifest.Version
		}
		totalCap := 0
		slotKeys := make([]string, 0, len(rtManifest.Slots))
		for k, list := range rtManifest.Slots {
			if _, ok := resolveManifestSlotName(k, opts.StrictSlots); !ok {
				// Fail-closed: drop unknown slot groups completely.
				continue
			}
			slotKeys = append(slotKeys, k)
			totalCap += len(list)
		}
		sort.Strings(slotKeys)
		slots = make([]UIManifestSlotContribution, 0, totalCap)
		for _, k := range slotKeys {
			for _, c := range rtManifest.Slots[k] {
				canonicalSlot, ok := resolveManifestSlotName(c.Slot, opts.StrictSlots)
				if !ok {
					continue
				}
				entryURL := ""
				if c.Entry != "" && strings.TrimSpace(c.Entry) != "" {
					safeEntry, entryOK := ValidateUIEntryURL(c.Entry, opts.AllowedEntryOrigins...)
					if !entryOK {
						// Drop unsafe entry_url slots completely so untrusted schemes/origins never reach the Web Shell.
						continue
					}
					entryURL = safeEntry
				}
				if hasToneIRPayload(c.Props) {
					if err := ValidateToneIRProps(c.Props); err != nil {
						// Fail-closed: drop malformed or XSS-tainted L1 Tone IR slots.
						continue
					}
				}
				title := c.Title["en"]
				titleZH := c.Title["zh-CN"]
				if title == "" {
					title = titleZH
				}
				item := UIManifestSlotContribution{
					ID:        c.ID,
					Slot:      canonicalSlot,
					Extension: c.PluginSlug,
					Title:     title,
					TitleZH:   titleZH,
					Icon:      c.Icon,
					Order:     c.Order,
					EntryURL:  entryURL,
					Meta:      c.Props,
				}
				if c.Props != nil {
					if nk, ok := c.Props["nav_key"].(string); ok {
						item.NavKey = nk
					}
					if capName, ok := c.Props["capability"].(string); ok {
						item.Capability = capName
					}
					if rt, ok := c.Props["render_tier"].(string); ok {
						item.RenderTier = rt
					}
				}
				slots = append(slots, item)
			}
		}
	} else {
		slots = make([]UIManifestSlotContribution, 0)
	}

	etag := computeUIManifestETag(version, profile, hasPGVector, refineryActive, ragActive, opts.Container != nil, extensions, slots)

	return UIManifestPayload{
		Version:      version,
		Profile:      profile,
		ETag:         etag,
		Capabilities: caps,
		Extensions:   extensions,
		Slots:        slots,
	}
}

func computeUIManifestETag(
	version uint64,
	profile string,
	hasPGVector, refineryActive, ragActive, hasContainer bool,
	extensions []UIManifestExtension,
	slots []UIManifestSlotContribution,
) string {
	buf := etagBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer func() {
		if buf.Cap() <= 64*1024 {
			etagBufPool.Put(buf)
		}
	}()

	var numBuf [8]byte
	binary.LittleEndian.PutUint64(numBuf[:], version)
	buf.Write(numBuf[:])
	writeETagString(buf, profile)

	var flags [4]byte
	if hasPGVector {
		flags[0] = 1
	}
	if refineryActive {
		flags[1] = 1
	}
	if ragActive {
		flags[2] = 1
	}
	if hasContainer {
		flags[3] = 1
	}
	buf.Write(flags[:])

	binary.LittleEndian.PutUint64(numBuf[:], uint64(len(extensions)))
	buf.Write(numBuf[:])
	for i := range extensions {
		e := &extensions[i]
		writeETagString(buf, e.Slug)
		if e.Enabled {
			buf.WriteByte(1)
		} else {
			buf.WriteByte(0)
		}
		writeETagString(buf, e.Status)
		binary.LittleEndian.PutUint64(numBuf[:], uint64(len(e.Capabilities)))
		buf.Write(numBuf[:])
		for _, capStr := range e.Capabilities {
			writeETagString(buf, capStr)
		}
	}

	binary.LittleEndian.PutUint64(numBuf[:], uint64(len(slots)))
	buf.Write(numBuf[:])
	for i := range slots {
		s := &slots[i]
		writeETagString(buf, s.ID)
		writeETagString(buf, s.Slot)
		writeETagString(buf, s.Extension)
		writeETagString(buf, s.Title)
		writeETagString(buf, s.TitleZH)
		writeETagString(buf, s.Icon)
		writeETagString(buf, s.NavKey)
		binary.LittleEndian.PutUint64(numBuf[:], uint64(s.Order))
		buf.Write(numBuf[:])
		writeETagString(buf, s.Capability)
		writeETagString(buf, s.RenderTier)
		writeETagString(buf, s.EntryURL)
		if len(s.Meta) > 0 {
			writeETagAnyDeterministic(buf, s.Meta)
		} else {
			buf.WriteByte(0)
		}
	}

	sum := sha256.Sum256(buf.Bytes())
	var out [41]byte // `"sha256:` (8) + 32 hex + `"` (1)
	copy(out[0:8], `"sha256:`)
	hex.Encode(out[8:40], sum[:16])
	out[40] = '"'
	return string(out[:])
}

func writeETagString(buf *bytes.Buffer, s string) {
	var lenBuf [4]byte
	binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(s)))
	buf.Write(lenBuf[:])
	if len(s) > 0 {
		buf.WriteString(s)
	}
}

func writeETagAnyDeterministic(buf *bytes.Buffer, v any) {
	switch x := v.(type) {
	case nil:
		buf.WriteByte('N')
	case string:
		buf.WriteByte('S')
		writeETagString(buf, x)
	case bool:
		buf.WriteByte('B')
		if x {
			buf.WriteByte(1)
		} else {
			buf.WriteByte(0)
		}
	case int:
		buf.WriteByte('I')
		var b [24]byte
		buf.Write(strconv.AppendInt(b[:0], int64(x), 10))
	case float64:
		buf.WriteByte('F')
		var b [32]byte
		buf.Write(strconv.AppendFloat(b[:0], x, 'g', -1, 64))
	case []string:
		buf.WriteString("[s")
		for _, item := range x {
			writeETagString(buf, item)
		}
		buf.WriteByte(']')
	case []any:
		buf.WriteByte('[')
		for _, item := range x {
			writeETagAnyDeterministic(buf, item)
		}
		buf.WriteByte(']')
	case map[string]any:
		buf.WriteByte('{')
		if len(x) <= 8 {
			var keysBuf [8]string
			keys := keysBuf[:0]
			for k := range x {
				keys = append(keys, k)
			}
			// Insertion sort on stack for small maps (zero heap allocs).
			for i := 1; i < len(keys); i++ {
				cur := keys[i]
				j := i - 1
				for j >= 0 && keys[j] > cur {
					keys[j+1] = keys[j]
					j--
				}
				keys[j+1] = cur
			}
			for _, k := range keys {
				writeETagString(buf, k)
				writeETagAnyDeterministic(buf, x[k])
			}
		} else {
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				writeETagString(buf, k)
				writeETagAnyDeterministic(buf, x[k])
			}
		}
		buf.WriteByte('}')
	default:
		if raw, err := json.Marshal(x); err == nil {
			buf.WriteByte('J')
			buf.Write(raw)
		}
	}
}

// ETagMatches reports whether the HTTP If-None-Match header matches etag (supporting weak/quoted lists and "*").
// Scans comma-separated tokens in-place with zero heap allocations.
func ETagMatches(ifNoneMatch, etag string) bool {
	inm := strings.TrimSpace(ifNoneMatch)
	if inm == "" || etag == "" {
		return false
	}
	if inm == "*" {
		return true
	}
	target := normETagToken(etag)
	rem := inm
	for len(rem) > 0 {
		var part string
		if idx := strings.IndexByte(rem, ','); idx >= 0 {
			part = rem[:idx]
			rem = rem[idx+1:]
		} else {
			part = rem
			rem = ""
		}
		if normETagToken(part) == target {
			return true
		}
	}
	return false
}

func normETagToken(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && (s[0] == 'W' || s[0] == 'w') && s[1] == '/' {
		s = strings.TrimSpace(s[2:])
	}
	return s
}

// AuthenticateOptional resolves the caller auth.Principal from an HTTP request (context, Bearer token,
// or session cookie) without rejecting unauthenticated requests.
func AuthenticateOptional(r *http.Request, authSvc *auth.Service) (auth.Principal, bool) {
	if r == nil {
		return auth.Principal{}, false
	}
	if p, ok := auth.PrincipalFromContext(r.Context()); ok {
		return p, true
	}
	if authSvc == nil {
		return auth.Principal{}, false
	}
	if bearer := ExtractBearerToken(r); bearer != "" {
		if p, err := authSvc.AuthenticateAPIToken(r.Context(), bearer); err == nil {
			return p, true
		}
	}
	if c, err := r.Cookie(auth.SessionCookieName); err == nil {
		if raw := strings.TrimSpace(c.Value); raw != "" {
			if p, err := authSvc.AuthenticateSession(r.Context(), raw); err == nil {
				return p, true
			}
		}
	}
	return auth.Principal{}, false
}

// ExtsdkPrincipalFromAuth projects an optional auth.Principal into extsdk.Principal for Cordis RBAC filtering.
func ExtsdkPrincipalFromAuth(p auth.Principal, authed bool, authEnabled bool) extsdk.Principal {
	if authed {
		scopes := append([]string(nil), p.Scopes...)
		if len(scopes) == 0 && p.AuthMethod == auth.AuthMethodCookie {
			scopes = []string{"*"}
		}
		return extsdk.Principal{
			UserID: p.User.ID,
			OrgID:  p.Org.ID,
			Role:   p.User.Role,
			Scopes: scopes,
		}
	}
	if !authEnabled {
		return extsdk.Principal{
			UserID: "local-dev",
			OrgID:  DefaultOrgID,
			Role:   auth.RoleOwner,
			Scopes: []string{"*"},
		}
	}
	return extsdk.Principal{
		Role: extsdk.RoleViewer,
	}
}
