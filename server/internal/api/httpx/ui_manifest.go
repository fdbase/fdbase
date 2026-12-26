package httpx

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// StandardUISlots returns a fresh copy of the 12 canonical UI Shell slot identifiers (SSOT: pkg/extsdk).
func StandardUISlots() []string {
	return extsdk.StandardUISlots()
}

// IsStandardUISlot reports whether slot is one of the 12 canonical UI Shell slots (SSOT: pkg/extsdk).
func IsStandardUISlot(slot string) bool {
	return extsdk.IsStandardUISlot(slot)
}

// IsAllowedToneIRWidget reports whether widgetType is one of the 14 canonical L1 Tone IR block types (SSOT: pkg/extsdk).
func IsAllowedToneIRWidget(widgetType string) bool {
	return extsdk.IsAllowedToneBlockType(widgetType)
}

// ValidateToneIRDocument parses and validates a raw L1 Tone IR JSON document against the canonical
// pkg/extsdk Tone IR validator (14 blocks, 9 charts, fld_* bindings, depth/count limits, key+value XSS).
func ValidateToneIRDocument(raw []byte) error {
	_, err := extsdk.ValidateToneIRDocument(raw)
	return err
}

// ValidateToneIRProps validates an already-decoded L1 Tone IR map (`tone_ir`, `root`, or `blocks`).
func ValidateToneIRProps(doc map[string]any) error {
	_, err := extsdk.ValidateToneIRProps(doc)
	return err
}

// UIManifestSlotContribution matches the thin UI Shell contract (web/src/api/shell.ts).
type UIManifestSlotContribution struct {
	ID         string         `json:"id"`
	Slot       string         `json:"slot"`
	Extension  string         `json:"extension,omitempty"`
	Title      string         `json:"title,omitempty"`
	TitleZH    string         `json:"title_zh,omitempty"`
	Icon       string         `json:"icon,omitempty"`
	Path       string         `json:"path,omitempty"`
	URIPattern string         `json:"uri_pattern,omitempty"`
	NavKey     string         `json:"nav_key,omitempty"`
	Order          int            `json:"order,omitempty"`
	Capability     string         `json:"capability,omitempty"`
	RenderTier     string         `json:"render_tier,omitempty"`
	EntryURL       string         `json:"entry_url,omitempty"`
	ToneIREndpoint string         `json:"tone_ir_endpoint,omitempty"`
	Meta           map[string]any `json:"meta,omitempty"`
}

// UIManifestExtension reports an extension's activation state and advertised capabilities.
type UIManifestExtension struct {
	Slug         string   `json:"slug"`
	Enabled      bool     `json:"enabled"`
	Status       string   `json:"status,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
}

// UIManifestTrustedESMPlugin describes an installed, official Ed25519-signed Tier 1.5 Trusted ESM
// plugin served from the host's immutable content-addressed store.
type UIManifestTrustedESMPlugin struct {
	PluginID         string   `json:"plugin_id"`
	Version          string   `json:"version"`
	SHA256           string   `json:"sha256"`
	Entry            string   `json:"entry"`
	EntryURL         string   `json:"entry_url"`
	Slots            []string `json:"slots"`
	SDKVersion       string   `json:"sdk_version"`
	MobileFallback   string   `json:"mobile_fallback,omitempty"`
	OfficialSigned   bool     `json:"official_signed"`
	EnterpriseSigned bool     `json:"enterprise_signed,omitempty"`
	RenderMode       string   `json:"render_mode"`
}

// UIManifestPayload is returned by GET /api/v1/extensions/ui-manifest and embedded in /api/v1/shell/bootstrap.
type UIManifestPayload struct {
	Version             uint64                       `json:"version"`
	Profile             string                       `json:"profile"`
	ETag                string                       `json:"etag"`
	Capabilities        map[string]bool              `json:"capabilities"`
	AllowedEntryOrigins []string                     `json:"allowed_entry_origins,omitempty"`
	Extensions          []UIManifestExtension        `json:"extensions"`
	Slots               []UIManifestSlotContribution `json:"slots"`
	TrustedESM          []UIManifestTrustedESMPlugin `json:"trusted_esm"`
}

// ResolveAllowedEntryOrigins returns configured origins when provided, or parses comma-separated
// HTTPS origins from FDBASE_ALLOWED_UI_ENTRY_ORIGINS when configured is empty.
func ResolveAllowedEntryOrigins(configured []string) []string {
	if len(configured) > 0 {
		out := make([]string, 0, len(configured))
		for _, raw := range configured {
			if norm, ok := extsdk.NormalizeHTTPSOrigin(raw); ok {
				out = append(out, norm)
			}
		}
		return out
	}
	rawEnv := strings.TrimSpace(os.Getenv("FDBASE_ALLOWED_UI_ENTRY_ORIGINS"))
	if rawEnv == "" {
		return nil
	}
	parts := strings.Split(rawEnv, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if norm, ok := extsdk.NormalizeHTTPSOrigin(p); ok {
			out = append(out, norm)
		}
	}
	return out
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
	// StrictSlots is retained for option compatibility; only the exact 12 standard slots are admitted.
	StrictSlots bool
	// TrustedESM lists installed, Ed25519-verified official Tier 1.5 Trusted ESM plugins.
	TrustedESM []UIManifestTrustedESMPlugin
}

// ValidateUIEntryURL delegates to extsdk.ValidateUIEntryURL (SSOT with Web Shell & conformance).
func ValidateUIEntryURL(raw string, allowedOrigins ...string) (string, bool) {
	return extsdk.ValidateUIEntryURL(raw, allowedOrigins...)
}

// ValidateToneIREndpoint delegates to extsdk.ValidateToneIREndpoint (SSOT with Mobile & conformance).
func ValidateToneIREndpoint(raw, pluginSlug string) (string, bool) {
	return extsdk.ValidateToneIREndpoint(raw, pluginSlug)
}

func cloneSlotMeta(src map[string]any) map[string]any {
	if len(src) == 0 {
		return map[string]any{}
	}
	cp := make(map[string]any, len(src))
	for k, v := range src {
		cp[k] = v
	}
	return cp
}

var etagBufPool = sync.Pool{
	New: func() any {
		b := bytes.NewBuffer(make([]byte, 0, 2048))
		return b
	},
}

func resolveManifestSlotName(slot string, strict bool) (string, bool) {
	return extsdk.ResolveUISlot(slot, strict)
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
	// - refinery is active when explicitly enabled (and profile != minimal) OR when ext-refinery is active in Cordis.
	// - rag_pgvector is active only when pgvector is actually installed and profile != minimal.
	refineryActive := (opts.RefineryEnabled && profile != config.ProfileMinimal && profile != config.ProfileBase) ||
		(opts.Container != nil && opts.Container.IsActive("ext-refinery"))
	ragActive := hasPGVector && profile != config.ProfileMinimal && profile != config.ProfileBase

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
				sortManifestExtensions(extensions)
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
		if len(extensions) > 1 {
			sortManifestExtensions(extensions)
		}
	}

	normAllowedOrigins := ResolveAllowedEntryOrigins(opts.AllowedEntryOrigins)
	if len(normAllowedOrigins) > 1 {
		sort.Strings(normAllowedOrigins)
	}

	var slots []UIManifestSlotContribution
	var version uint64 = 1
	if opts.Container != nil {
		rtManifest := opts.Container.UIManifest(ctx, opts.Principal)
		if rtManifest.Version > 0 {
			version = rtManifest.Version
		}
		totalCap := 0
		var slotKeysBuf [16]string
		var slotKeys []string
		if len(rtManifest.Slots) <= len(slotKeysBuf) {
			slotKeys = slotKeysBuf[:0]
		} else {
			slotKeys = make([]string, 0, len(rtManifest.Slots))
		}
		for k, list := range rtManifest.Slots {
			if _, ok := resolveManifestSlotName(k, opts.StrictSlots); !ok {
				// Fail-closed: drop unknown slot groups completely.
				continue
			}
			slotKeys = append(slotKeys, k)
			totalCap += len(list)
		}
		if len(slotKeys) <= 16 {
			for i := 1; i < len(slotKeys); i++ {
				cur := slotKeys[i]
				j := i - 1
				for j >= 0 && slotKeys[j] > cur {
					slotKeys[j+1] = slotKeys[j]
					j--
				}
				slotKeys[j+1] = cur
			}
		} else {
			sort.Strings(slotKeys)
		}
		slots = make([]UIManifestSlotContribution, 0, totalCap)
		for _, k := range slotKeys {
			for _, c := range rtManifest.Slots[k] {
				canonicalSlot, ok := resolveManifestSlotName(c.Slot, opts.StrictSlots)
				if !ok {
					continue
				}
				entryURL := ""
				if c.Entry != "" && strings.TrimSpace(c.Entry) != "" {
					safeEntry, entryOK := ValidateUIEntryURL(c.Entry, normAllowedOrigins...)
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
				if c.Props != nil {
					if rawSE, exists := c.Props["session_endpoint"]; exists && rawSE != nil {
						se, ok := rawSE.(string)
						if !ok {
							continue
						}
						if strings.TrimSpace(se) != "" {
							if _, valid := extsdk.ValidateUISlotSessionEndpoint(se); !valid {
								// Fail-closed: drop slots with unsafe or external session_endpoint.
								continue
							}
						}
					}
				}
				title := c.Title["en"]
				titleZH := c.Title["zh-CN"]
				if title == "" {
					title = titleZH
				}

				meta := c.Props
				metaCloned := false
				ensureMetaCopy := func() {
					if !metaCloned {
						meta = cloneSlotMeta(meta)
						metaCloned = true
					}
				}

				var (
					navKey          string
					capability      string
					explicitTier    string
					propsRenderMode string
					toneIREndpoint  string
				)
				if meta != nil {
					if nk, ok := meta["nav_key"].(string); ok {
						navKey = nk
					}
					if capName, ok := meta["capability"].(string); ok {
						capability = capName
					}
					if rt, ok := meta["render_tier"].(string); ok {
						explicitTier = strings.TrimSpace(rt)
					}
					if rm, ok := meta["render_mode"].(string); ok {
						propsRenderMode = strings.TrimSpace(rm)
					}
					if rawEP, exists := meta["tone_ir_endpoint"]; exists {
						if rawEP == nil {
							ensureMetaCopy()
							delete(meta, "tone_ir_endpoint")
						} else if epStr, ok := rawEP.(string); ok {
							if safeEP, valid := extsdk.ValidateToneIREndpoint(epStr, c.PluginSlug); valid {
								toneIREndpoint = safeEP
								if safeEP != epStr {
									ensureMetaCopy()
									meta["tone_ir_endpoint"] = safeEP
								}
							} else {
								// Fail-closed: strip unsafe or cross-plugin tone_ir_endpoint and log warning.
								ensureMetaCopy()
								delete(meta, "tone_ir_endpoint")
								slog.Warn("ui_manifest: stripped unsafe tone_ir_endpoint",
									"plugin", c.PluginSlug, "slot_id", c.ID)
							}
						} else {
							ensureMetaCopy()
							delete(meta, "tone_ir_endpoint")
							slog.Warn("ui_manifest: stripped non-string tone_ir_endpoint",
								"plugin", c.PluginSlug, "slot_id", c.ID)
						}
					}
					if rawMF, exists := meta["mobile_fallback"]; exists {
						if rawMF == nil {
							ensureMetaCopy()
							delete(meta, "mobile_fallback")
						} else if normMF, valid := extsdk.ValidateMobileFallback(rawMF); valid {
							ensureMetaCopy()
							meta["mobile_fallback"] = normMF
						} else {
							// Fail-closed: strip non-allowlisted mobile_fallback and log warning.
							ensureMetaCopy()
							delete(meta, "mobile_fallback")
							slog.Warn("ui_manifest: stripped invalid mobile_fallback",
								"plugin", c.PluginSlug, "slot_id", c.ID)
						}
					}
				}

				// Bidirectional render_tier <-> render_mode derivation:
				// - iframe render_mode or /apps/... entry without explicit render_tier -> l2_iframe
				// - tone_ir payload or tone_ir_endpoint without explicit render_tier -> l1_block
				// - fallback to registered ManifestV2.UI.RenderMode (or TrustedESM record) when slot omits RenderMode
				// - l2_iframe / l3_iframe without props.render_mode -> render_mode="iframe"
				effectiveSlotRenderMode := c.RenderMode
				if effectiveSlotRenderMode == "" && opts.ExtRegistry != nil && c.PluginSlug != "" {
					if snap, _, found := opts.ExtRegistry.Get(c.PluginSlug); found && snap.Manifest != nil {
						effectiveSlotRenderMode = snap.Manifest.EffectiveUIRenderMode()
					}
				}
				if effectiveSlotRenderMode == "" && c.PluginSlug != "" {
					for i := range opts.TrustedESM {
						if opts.TrustedESM[i].PluginID == c.PluginSlug {
							effectiveSlotRenderMode = extsdk.RenderModeTrustedESM
							break
						}
					}
				}
				renderTier := extsdk.DeriveSlotRenderTier(explicitTier, propsRenderMode, effectiveSlotRenderMode, entryURL)
				if renderTier == "" && (hasToneIRPayload(meta) || toneIREndpoint != "") {
					renderTier = extsdk.RenderTierL1Block
				}
				if renderTier != "" && explicitTier == "" {
					ensureMetaCopy()
					meta["render_tier"] = renderTier
				}
				if (renderTier == extsdk.RenderTierL2Iframe || renderTier == extsdk.RenderTierL3Iframe) && propsRenderMode == "" {
					ensureMetaCopy()
					meta["render_mode"] = extsdk.PreviewRenderModeIframe
				}

				item := UIManifestSlotContribution{
					ID:             c.ID,
					Slot:           canonicalSlot,
					Extension:      c.PluginSlug,
					Title:          title,
					TitleZH:        titleZH,
					Icon:           c.Icon,
					Path:           c.Path,
					URIPattern:     c.URIPattern,
					NavKey:         navKey,
					Order:          c.Order,
					Capability:     capability,
					RenderTier:     renderTier,
					EntryURL:       entryURL,
					ToneIREndpoint: toneIREndpoint,
					Meta:           meta,
				}
				slots = append(slots, item)
			}
		}
	} else {
		slots = make([]UIManifestSlotContribution, 0)
	}

	trustedESM := make([]UIManifestTrustedESMPlugin, len(opts.TrustedESM))
	copy(trustedESM, opts.TrustedESM)
	if len(trustedESM) > 1 {
		sort.Slice(trustedESM, func(i, j int) bool {
			return trustedESM[i].PluginID < trustedESM[j].PluginID
		})
	}

	etag := computeUIManifestETag(version, profile, hasPGVector, refineryActive, ragActive, opts.Container != nil, normAllowedOrigins, extensions, slots, trustedESM...)

	return UIManifestPayload{
		Version:             version,
		Profile:             profile,
		ETag:                etag,
		Capabilities:        caps,
		AllowedEntryOrigins: normAllowedOrigins,
		Extensions:          extensions,
		Slots:               slots,
		TrustedESM:          trustedESM,
	}
}

func computeUIManifestETag(
	version uint64,
	profile string,
	hasPGVector, refineryActive, ragActive, hasContainer bool,
	allowedEntryOrigins []string,
	extensions []UIManifestExtension,
	slots []UIManifestSlotContribution,
	trustedESM ...UIManifestTrustedESMPlugin,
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

	binary.LittleEndian.PutUint64(numBuf[:], uint64(len(allowedEntryOrigins)))
	buf.Write(numBuf[:])
	for _, ao := range allowedEntryOrigins {
		writeETagString(buf, ao)
	}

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
		writeETagString(buf, s.Path)
		writeETagString(buf, s.URIPattern)
		writeETagString(buf, s.NavKey)
		binary.LittleEndian.PutUint64(numBuf[:], uint64(s.Order))
		buf.Write(numBuf[:])
		writeETagString(buf, s.Capability)
		writeETagString(buf, s.RenderTier)
		writeETagString(buf, s.EntryURL)
		writeETagString(buf, s.ToneIREndpoint)
		if len(s.Meta) > 0 {
			writeETagAnyDeterministic(buf, s.Meta)
		} else {
			buf.WriteByte(0)
		}
	}

	if len(trustedESM) > 0 {
		buf.WriteString("TESM:")
		binary.LittleEndian.PutUint64(numBuf[:], uint64(len(trustedESM)))
		buf.Write(numBuf[:])
		for i := range trustedESM {
			p := &trustedESM[i]
			writeETagString(buf, p.PluginID)
			writeETagString(buf, p.Version)
			writeETagString(buf, p.SHA256)
			writeETagString(buf, p.Entry)
			writeETagString(buf, p.EntryURL)
			writeETagString(buf, p.SDKVersion)
			writeETagString(buf, p.MobileFallback)
			writeETagString(buf, p.RenderMode)
			if p.OfficialSigned {
				buf.WriteByte(1)
			} else {
				buf.WriteByte(0)
			}
			if p.EnterpriseSigned {
				buf.WriteByte(1)
			} else {
				buf.WriteByte(0)
			}
			binary.LittleEndian.PutUint64(numBuf[:], uint64(len(p.Slots)))
			buf.Write(numBuf[:])
			for _, sl := range p.Slots {
				writeETagString(buf, sl)
			}
		}
	}

	sum := sha256.Sum256(buf.Bytes())
	var out [41]byte // `"sha256:` (8) + 32 hex + `"` (1)
	copy(out[0:8], `"sha256:`)
	hex.Encode(out[8:40], sum[:16])
	out[40] = '"'
	return string(out[:])
}

func sortManifestExtensions(extensions []UIManifestExtension) {
	if len(extensions) <= 16 {
		for i := 1; i < len(extensions); i++ {
			cur := extensions[i]
			j := i - 1
			for j >= 0 && extensions[j].Slug > cur.Slug {
				extensions[j+1] = extensions[j]
				j--
			}
			extensions[j+1] = cur
		}
		return
	}
	sort.Slice(extensions, func(i, j int) bool {
		return extensions[i].Slug < extensions[j].Slug
	})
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
	case int64:
		buf.WriteByte('I')
		var b [24]byte
		buf.Write(strconv.AppendInt(b[:0], x, 10))
	case uint64:
		buf.WriteByte('U')
		var b [24]byte
		buf.Write(strconv.AppendUint(b[:0], x, 10))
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
		if len(x) <= 16 {
			var keysBuf [16]string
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
	if rawAuth := strings.TrimSpace(r.Header.Get("Authorization")); len(rawAuth) >= 6 && strings.EqualFold(rawAuth[:6], "Bearer") && (len(rawAuth) == 6 || rawAuth[6] == ' ' || rawAuth[6] == '\t') {
		bearer := strings.TrimSpace(rawAuth[6:])
		if bearer == "" {
			return auth.Principal{}, false
		}
		if p, err := authSvc.AuthenticateAPIToken(r.Context(), bearer); err == nil {
			return p, true
		}
		// Never silently fall back to a session cookie when a Bearer header was explicitly presented and failed.
		return auth.Principal{}, false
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
			Attrs:  p.CloneAttrs(),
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
