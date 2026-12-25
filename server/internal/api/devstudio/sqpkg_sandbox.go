package devstudio

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
)

func (h *Handler) handleSQPKGExport(w http.ResponseWriter, r *http.Request) {
	if h.DevStudio == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "dev-studio module unavailable")
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	sp, err := h.Store.GetSpaceBySlug(r.Context(), httpx.CurrentOrgID(r.Context()), slug)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, sp.ID, auth.PermRead); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	pkg := moddevstudio.SQPKGPackage{
		Manifest: moddevstudio.SQPKGManifest{
			SchemaVersion: moddevstudio.SQPKGSchemaVersionV1,
			Slug:          sp.Slug,
			Name:          sp.Name,
			Version:       "1.0.0",
			Description:   sp.Description,
			License:       "Apache-2.0",
			ExportedAt:    time.Now().UTC(),
		},
		SpaceSkeleton: []string{"docs", "inbox", "templates"},
		MemoryMD:      fmt.Sprintf("# %s\n\nDeclarative SQPKG export for space `%s`.\n", sp.Name, sp.Slug),
		Tables:        []moddevstudio.SQPKGTableSchema{},
		ToneBlocks:    []moddevstudio.ToneBlocksDocument{},
		Skills:        []moddevstudio.SQPKGSkillFile{},
	}

	if h.Tables != nil {
		if tbls, tErr := h.Tables.ListTables(r.Context(), httpx.CurrentOrgID(r.Context()), sp.ID); tErr == nil {
			for _, t := range tbls {
				tws, gErr := h.Tables.GetTableWithSchema(r.Context(), t.ID)
				if gErr != nil {
					continue
				}
				fields := make([]moddevstudio.SQPKGTableFieldSchema, 0, len(tws.Fields))
				for _, f := range tws.Fields {
					fields = append(fields, moddevstudio.SQPKGTableFieldSchema{
						FieldKey:      f.FieldKey,
						Name:          f.Name,
						Type:          f.Type,
						AIBlockPreset: f.AIBlockPreset,
						Sensitive:     f.Sensitive,
						Options:       f.Options,
					})
				}
				pkg.Tables = append(pkg.Tables, moddevstudio.SQPKGTableSchema{
					Slug:        t.Slug,
					Name:        t.Name,
					Description: t.Description,
					Fields:      fields,
				})
			}
		}
	}

	if h.KBVFS != nil {
		if rawMem, _, mErr := h.KBVFS.ReadFile(r.Context(), sp.Slug, "MEMORY.md"); mErr == nil && strings.TrimSpace(string(rawMem)) != "" {
			pkg.MemoryMD = string(rawMem)
		}
	}

	if skills, sErr := h.DevStudio.ListSkills(r.Context(), moddevstudio.ListSkillsFilter{OrgID: httpx.CurrentOrgID(r.Context()), SpaceID: sp.ID}); sErr == nil {
		for _, sk := range skills {
			pkg.Skills = append(pkg.Skills, moddevstudio.SQPKGSkillFile{
				Slug:    sk.Slug,
				Content: sk.ContentMD,
			})
		}
	}

	if apps, aErr := h.DevStudio.ListApps(r.Context(), moddevstudio.ListAppsFilter{OrgID: httpx.CurrentOrgID(r.Context()), SpaceID: sp.ID, Kind: moddevstudio.AppKindViewApp}); aErr == nil {
		for _, app := range apps {
			if app.Manifest == nil {
				continue
			}
			var tbMap map[string]any
			if tbRaw, ok := app.Manifest["tone_blocks"]; ok && tbRaw != nil {
				if m, ok := tbRaw.(map[string]any); ok {
					tbMap = m
				}
			} else if rawBlocks, hasBlocks := app.Manifest["blocks"]; hasBlocks {
				// Normalize L1BlockComposer top-level { schemaVersion, title, blocks } into canonical tone.blocks/v1 IR.
				tbMap = normalizeL1ComposerManifestToToneBlocks(app.Slug, app.Name, app.Manifest, rawBlocks)
			}
			if tbMap == nil {
				continue
			}
			if doc, vErr := moddevstudio.ValidateToneBlocksMap(tbMap); vErr == nil && doc != nil {
				pkg.ToneBlocks = append(pkg.ToneBlocks, *doc)
			}
		}
	}

	// Also include space automation workflows as declarative JSON files inside workflows/*.json.
	if wfSvc := h.workflows(); wfSvc != nil {
		if wfs, wErr := wfSvc.ListSpaceWorkflowsForExport(r.Context(), httpx.CurrentOrgID(r.Context()), sp.ID); wErr == nil && len(wfs) > 0 {
			if pkg.ExtraFiles == nil {
				pkg.ExtraFiles = map[string]string{}
			}
			for i, wf := range wfs {
				wfExport := map[string]any{
					"name":                     wf.Name,
					"description":              wf.Description,
					"run_as_service_principal": wf.RunAsServicePrincipal,
					"trigger_type":             wf.TriggerType,
					"trigger_config":           wf.TriggerConfig,
					"steps":                    wf.Steps,
					"enabled":                  wf.Enabled,
					"schedule":                 wf.Schedule,
				}
				if wf.Graph != nil {
					if gb, gErr := json.Marshal(wf.Graph); gErr == nil {
						gt := strings.TrimSpace(string(gb))
						if gt != "" && gt != "null" && gt != "{}" {
							wfExport["schema_version"] = 2
							wfExport["graph"] = wf.Graph
						}
					}
				} else if wf.SchemaVersion == 2 {
					wfExport["schema_version"] = 2
				}
				if wf.PublishedAsTool {
					wfExport["published_as_tool"] = true
					if wf.ToolSchema != nil {
						wfExport["tool_schema"] = wf.ToolSchema
					}
				}
				if rawWF, mErr := json.MarshalIndent(wfExport, "", "  "); mErr == nil {
					pkg.ExtraFiles[fmt.Sprintf("workflows/workflow_%d.json", i+1)] = string(rawWF)
				}
			}
		}
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.sqpkg.zip"`, sp.Slug))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if err := h.DevStudio.ExportSQPKG(r.Context(), pkg, w); err != nil {
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) handleSQPKGImport(w http.ResponseWriter, r *http.Request) {
	if h.DevStudio == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "dev-studio module unavailable")
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	sp, err := h.Store.GetSpaceBySlug(r.Context(), httpx.CurrentOrgID(r.Context()), slug)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, sp.ID, auth.PermWrite); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	var zipBytes []byte
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if parseErr := r.ParseMultipartForm(moddevstudio.MaxSQPKGArchiveBytes + 1<<20); parseErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid multipart upload: "+parseErr.Error())
			return
		}
		f, _, formErr := r.FormFile("file")
		if formErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "missing multipart field 'file'")
			return
		}
		defer f.Close()
		zipBytes, err = io.ReadAll(io.LimitReader(f, moddevstudio.MaxSQPKGArchiveBytes+1))
	} else {
		zipBytes, err = io.ReadAll(io.LimitReader(r.Body, moddevstudio.MaxSQPKGArchiveBytes+1))
	}
	if err != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read SQPKG archive: "+err.Error())
		return
	}
	if int64(len(zipBytes)) > moddevstudio.MaxSQPKGArchiveBytes {
		httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "SQPKG archive exceeds 20 MiB limit")
		return
	}

	pkg, err := h.DevStudio.ValidateAndImportSQPKG(r.Context(), zipBytes)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if wfValErr := validateSQPKGWorkflowFiles(h.workflows(), pkg.ExtraFiles); wfValErr != nil {
		httpx.WriteRawErr(w, wfValErr)
		return
	}

	orgID := httpx.CurrentOrgID(r.Context())
	actorID := httpx.CurrentUserID(r.Context())
	warnings := make([]string, 0)

	// 1. Materialize space skeleton directories.
	dirsCreated := 0
	if len(pkg.SpaceSkeleton) > 0 {
		if h.KBVFS == nil {
			warnings = append(warnings, fmt.Sprintf("vfs unavailable: skipped %d skeleton directories", len(pkg.SpaceSkeleton)))
		} else {
			_, _ = h.KBVFS.EnsureSpaceRootForMount(sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
			for _, dir := range pkg.SpaceSkeleton {
				if dErr := h.KBVFS.CreateFolder(r.Context(), sp.Slug, dir); dErr != nil {
					warnings = append(warnings, fmt.Sprintf("skeleton dir %q: %v", dir, dErr))
					continue
				}
				dirsCreated++
			}
		}
	}

	// 2. Materialize MEMORY.md and declarative extra files into the space VFS/KB.
	filesImported := 0
	writeDeclarativeFile := func(relPath, content string) error {
		mimeType := "text/plain; charset=utf-8"
		switch strings.ToLower(path.Ext(relPath)) {
		case ".md", ".markdown":
			mimeType = "text/markdown; charset=utf-8"
		case ".json":
			mimeType = "application/json; charset=utf-8"
		case ".yaml", ".yml":
			mimeType = "text/yaml; charset=utf-8"
		}
		if h.KBVFS != nil {
			_, err := h.KBVFS.WriteFile(r.Context(), sp.Slug, relPath, []byte(content), mimeType, actorID)
			return err
		}
		return errors.New("vfs service unavailable")
	}
	if strings.TrimSpace(pkg.MemoryMD) != "" {
		if wErr := writeDeclarativeFile("MEMORY.md", pkg.MemoryMD); wErr != nil {
			warnings = append(warnings, fmt.Sprintf("MEMORY.md: %v", wErr))
		} else {
			filesImported++
		}
	}
	if len(pkg.ExtraFiles) > 0 {
		extraPaths := make([]string, 0, len(pkg.ExtraFiles))
		for rel := range pkg.ExtraFiles {
			extraPaths = append(extraPaths, rel)
		}
		sort.Strings(extraPaths)
		for _, rel := range extraPaths {
			if wErr := writeDeclarativeFile(rel, pkg.ExtraFiles[rel]); wErr != nil {
				warnings = append(warnings, fmt.Sprintf("file %q: %v", rel, wErr))
				continue
			}
			filesImported++
		}
	}

	// 3. Materialize multi-dimensional tables into the space.
	tablesImported := 0
	if len(pkg.Tables) > 0 {
		if h.Tables == nil {
			warnings = append(warnings, fmt.Sprintf("tables service unavailable: skipped %d table(s)", len(pkg.Tables)))
		} else {
			for _, tbl := range pkg.Tables {
				tblSlug := strings.TrimSpace(tbl.Slug)
				if tblSlug == "" {
					warnings = append(warnings, "table missing slug (skipped)")
					continue
				}
				if _, gErr := h.Tables.GetTableBySlug(r.Context(), sp.ID, tblSlug); gErr == nil {
					warnings = append(warnings, fmt.Sprintf("table %q already exists in space %q (skipped)", tblSlug, sp.Slug))
					continue
				} else if !errors.Is(gErr, contracts.ErrSynergyNotFound) {
					warnings = append(warnings, fmt.Sprintf("table %q lookup failed: %v", tblSlug, gErr))
					continue
				}
				fields := make([]contracts.TableBridgeAddFieldInput, 0, len(tbl.Fields))
				for i, f := range tbl.Fields {
					pos := i
					fields = append(fields, contracts.TableBridgeAddFieldInput{
						FieldKey:      f.FieldKey,
						Name:          f.Name,
						Type:          f.Type,
						AIBlockPreset: f.AIBlockPreset,
						Options:       f.Options,
						Position:      &pos,
						Sensitive:     f.Sensitive,
					})
				}
				tblName := strings.TrimSpace(tbl.Name)
				if tblName == "" {
					tblName = tblSlug
				}
				if _, cErr := h.Tables.CreateTable(r.Context(), contracts.TableBridgeCreateInput{
					OrgID:       orgID,
					SpaceID:     sp.ID,
					SpaceSlug:   sp.Slug,
					Slug:        tblSlug,
					Name:        tblName,
					Description: tbl.Description,
					CreatedBy:   actorID,
					Fields:      fields,
				}); cErr != nil {
					warnings = append(warnings, fmt.Sprintf("table %q: %v", tblSlug, cErr))
					continue
				}
				tablesImported++
			}
		}
	}

	// 4. Materialize L1 Tone Blocks apps into Dev Studio.
	appsImported := 0
	for i, tb := range pkg.ToneBlocks {
		appSlug := sanitizeSQPKGAppSlug(tb.ID, pkg.Manifest.Slug, i+1)
		appName := strings.TrimSpace(tb.Title)
		if appName == "" {
			appName = appSlug
		}
		tbRaw, mErr := json.Marshal(tb)
		if mErr != nil {
			warnings = append(warnings, fmt.Sprintf("tone_block %q marshal failed: %v", tb.ID, mErr))
			continue
		}
		var tbMap map[string]any
		if uErr := json.Unmarshal(tbRaw, &tbMap); uErr != nil {
			warnings = append(warnings, fmt.Sprintf("tone_block %q decode failed: %v", tb.ID, uErr))
			continue
		}
		if _, gErr := h.DevStudio.GetApp(r.Context(), orgID, appSlug); gErr == nil {
			warnings = append(warnings, fmt.Sprintf("app %q already exists in org (skipped)", appSlug))
			continue
		}
		ver := strings.TrimSpace(pkg.Manifest.Version)
		if ver == "" {
			ver = "1.0.0"
		}
		regApp, rErr := h.DevStudio.RegisterApp(r.Context(), moddevstudio.RegisterAppInput{
			OrgID:         orgID,
			SpaceID:       sp.ID,
			Slug:          appSlug,
			Name:          appName,
			Kind:          moddevstudio.AppKindViewApp,
			IsolationMode: moddevstudio.IsolationModeNone,
			Manifest: map[string]any{
				"initial_version": ver,
				"sqpkg_slug":      pkg.Manifest.Slug,
				"tone_blocks":     tbMap,
			},
		})
		if rErr != nil {
			warnings = append(warnings, fmt.Sprintf("app %q: %v", appSlug, rErr))
			continue
		}
		if _, pErr := h.DevStudio.PublishRelease(r.Context(), regApp.ID, ver, map[string]any{
			"source":      "sqpkg",
			"sqpkg_slug":  pkg.Manifest.Slug,
			"tone_blocks": tbMap,
		}); pErr != nil {
			warnings = append(warnings, fmt.Sprintf("app %q publish %s: %v", appSlug, ver, pErr))
		}
		appsImported++
	}

	// 5. Materialize vetted AI SKILL.md entries (never swallow errors silently).
	skillsImported := 0
	for _, sk := range pkg.Skills {
		if _, sErr := h.DevStudio.InstallSkill(r.Context(), moddevstudio.InstallSkillInput{
			OrgID:   orgID,
			SpaceID: sp.ID,
			Slug:    sk.Slug,
			Name:    sk.Slug,
			Version: pkg.Manifest.Version,
			Content: sk.Content,
		}); sErr != nil {
			warnings = append(warnings, fmt.Sprintf("skill %q: %v", sk.Slug, sErr))
			continue
		}
		skillsImported++
	}

	filesChecked := 0
	if pkg.Audit != nil {
		filesChecked = pkg.Audit.FilesInspected
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"imported":              true,
		"safe":                  true,
		"package_name":          pkg.Manifest.Name,
		"slug":                  pkg.Manifest.Slug,
		"version":               pkg.Manifest.Version,
		"files_checked":         filesChecked,
		"files_imported":        filesImported,
		"skeleton_dirs_created": dirsCreated,
		"tables_imported":       tablesImported,
		"skills_imported":       skillsImported,
		"apps_imported":         appsImported,
		"warnings":              warnings,
		"binary_files_blocked":  0,
		"audit":                 pkg.Audit,
		"summary": fmt.Sprintf(
			"Imported pure-declarative SQPKG %s@%s (%d files inspected, %d files/%d dirs/%d tables/%d skills/%d apps materialized, 0 binaries)",
			pkg.Manifest.Slug, pkg.Manifest.Version, filesChecked, filesImported, dirsCreated, tablesImported, skillsImported, appsImported,
		),
	})
}

const appAssetTokenQueryParam = "__fdbase_asset"
const appAssetTokenTTL = 10 * time.Minute

var reLocalHTMLAssetAttr = regexp.MustCompile(`(?i)(\b(?:src|href)\s*=\s*["'])\./([^"'?#]+)(\?[^"']*)?(["'])`)
var reNonSlugChars = regexp.MustCompile(`[^a-z0-9_-]+`)

type appAssetTokenPayload struct {
	OrgID   string `json:"o"`
	Slug    string `json:"s"`
	Version string `json:"v"`
	Exp     int64  `json:"e"`
}

type appAssetTokenSigner struct {
	key []byte
}

// NewAppAssetTokenSigner creates a signer for opaque-origin sandbox microapp subresource tokens.
func NewAppAssetTokenSigner() *appAssetTokenSigner { return newAppAssetTokenSigner() }

func (s *appAssetTokenSigner) Issue(orgID, slug, version string) string {
	return s.issue(orgID, slug, version)
}

func (s *appAssetTokenSigner) Verify(token, expectedSlug string) (orgID, version string, ok bool) {
	return s.verify(token, expectedSlug)
}

// InjectAssetTokenIntoHTML rewrites relative asset URLs in HTML to carry the signed sandbox token.
func InjectAssetTokenIntoHTML(content []byte, token string) []byte {
	return injectAssetTokenIntoHTML(content, token)
}

func newAppAssetTokenSigner() *appAssetTokenSigner {
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	return &appAssetTokenSigner{key: key}
}

func (s *appAssetTokenSigner) issue(orgID, slug, version string) string {
	if s == nil || len(s.key) == 0 {
		return ""
	}
	payloadBytes, err := json.Marshal(appAssetTokenPayload{
		OrgID:   orgID,
		Slug:    slug,
		Version: version,
		Exp:     time.Now().UTC().Add(appAssetTokenTTL).Unix(),
	})
	if err != nil {
		return ""
	}
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write(payloadBytes)
	sig := mac.Sum(nil)
	return base64.RawURLEncoding.EncodeToString(payloadBytes) + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func (s *appAssetTokenSigner) verify(token, expectedSlug string) (orgID, version string, ok bool) {
	if s == nil || len(s.key) == 0 {
		return "", "", false
	}
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 {
		return "", "", false
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", "", false
	}
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", "", false
	}
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write(payloadBytes)
	expectedSig := mac.Sum(nil)
	if !hmac.Equal(gotSig, expectedSig) {
		return "", "", false
	}
	var p appAssetTokenPayload
	if err := json.Unmarshal(payloadBytes, &p); err != nil {
		return "", "", false
	}
	if p.Slug != expectedSlug || p.Exp <= time.Now().UTC().Unix() {
		return "", "", false
	}
	return p.OrgID, p.Version, true
}

func isAppHTMLAssetPath(relPath string) bool {
	trimmed := strings.Trim(strings.TrimSpace(relPath), "/")
	if trimmed == "" {
		return true
	}
	ext := strings.ToLower(path.Ext(trimmed))
	return ext == ".html" || ext == ".htm"
}

func injectAssetTokenIntoHTML(content []byte, token string) []byte {
	if token == "" || len(content) == 0 {
		return content
	}
	rewritten := reLocalHTMLAssetAttr.ReplaceAllStringFunc(string(content), func(match string) string {
		if strings.Contains(match, appAssetTokenQueryParam+"=") {
			return match
		}
		sub := reLocalHTMLAssetAttr.FindStringSubmatch(match)
		if len(sub) != 5 {
			return match
		}
		prefix, rel, query, quote := sub[1], sub[2], sub[3], sub[4]
		if query == "" {
			return prefix + "./" + rel + "?" + appAssetTokenQueryParam + "=" + token + quote
		}
		return prefix + "./" + rel + query + "&" + appAssetTokenQueryParam + "=" + token + quote
	})
	return []byte(rewritten)
}

func normalizeL1ComposerManifestToToneBlocks(slug, name string, manifest map[string]any, rawBlocks any) map[string]any {
	blocksSlice, ok := rawBlocks.([]any)
	if !ok || len(blocksSlice) == 0 {
		return nil
	}
	title := name
	if t, ok := manifest["title"].(string); ok && strings.TrimSpace(t) != "" {
		title = strings.TrimSpace(t)
	}
	if title == "" {
		title = slug
	}
	normBlocks := make([]map[string]any, 0, len(blocksSlice))
	for i, item := range blocksSlice {
		bm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		bType, _ := bm["type"].(string)
		if strings.TrimSpace(bType) == "" {
			continue
		}
		bID, _ := bm["id"].(string)
		if strings.TrimSpace(bID) == "" {
			bID = fmt.Sprintf("blk_%d", i+1)
		}
		node := map[string]any{
			"id":   bID,
			"type": bType,
		}
		if bt, ok := bm["title"].(string); ok && strings.TrimSpace(bt) != "" {
			node["title"] = strings.TrimSpace(bt)
		}
		props := map[string]any{}
		for k, v := range bm {
			switch k {
			case "id", "type", "title", "binding", "chart", "action", "children", "props":
				if k != "id" && k != "type" && k != "title" {
					node[k] = v
				}
			default:
				props[k] = v
			}
		}
		if len(props) > 0 {
			if existingProps, ok := node["props"].(map[string]any); ok {
				for pk, pv := range props {
					existingProps[pk] = pv
				}
			} else {
				node["props"] = props
			}
		}
		// L1BlockComposer static blocks (MetricStrip, DataGridBlock, etc.) may omit a live table binding;
		// synthesize a valid placeholder fld_* binding so canonical tone.blocks/v1 validation succeeds.
		if _, hasBinding := node["binding"]; !hasBinding {
			switch moddevstudio.ToneBlockType(bType) {
			case moddevstudio.BlockMetricStrip,
				moddevstudio.BlockChartBlock,
				moddevstudio.BlockDataGridBlock,
				moddevstudio.BlockFilterBarBlock,
				moddevstudio.BlockFormBlock:
				node["binding"] = map[string]any{
					"table_id":   slug,
					"field_keys": []string{fmt.Sprintf("fld_static_%d", i+1)},
				}
			case moddevstudio.BlockKanbanBlock:
				node["binding"] = map[string]any{
					"table_id":           slug,
					"group_by_field_key": fmt.Sprintf("fld_stage_%d", i+1),
				}
			}
		}
		normBlocks = append(normBlocks, node)
	}
	if len(normBlocks) == 0 {
		return nil
	}
	return map[string]any{
		"schema_version": moddevstudio.ToneBlocksSchemaVersionV1,
		"id":             slug,
		"title":          title,
		"blocks":         normBlocks,
	}
}

func sanitizeSQPKGAppSlug(blockID, pkgSlug string, idx int) string {
	raw := strings.ToLower(strings.TrimSpace(blockID))
	if raw == "" {
		raw = fmt.Sprintf("%s-app-%d", strings.ToLower(strings.TrimSpace(pkgSlug)), idx)
	}
	clean := strings.Trim(reNonSlugChars.ReplaceAllString(raw, "-"), "-_")
	if clean == "" || (clean[0] < 'a' || clean[0] > 'z') {
		clean = fmt.Sprintf("app-%d-%s", idx, clean)
		clean = strings.TrimRight(clean, "-_")
	}
	if len(clean) > 48 {
		clean = strings.TrimRight(clean[:48], "-_")
	}
	return clean
}

// validateSQPKGWorkflowFiles validates any Workflow v2 DAG (`schema_version: 2` or `graph`) files
// bundled under `workflows/*.json` inside a `.sqpkg` archive while keeping legacy v1 workflows 100% compatible.
func validateSQPKGWorkflowFiles(bridge contracts.WorkflowExportBridge, extraFiles map[string]string) error {
	if len(extraFiles) == 0 {
		return nil
	}
	paths := make([]string, 0)
	for rel := range extraFiles {
		lower := strings.ToLower(strings.TrimSpace(rel))
		if strings.HasPrefix(lower, "workflows/") && strings.HasSuffix(lower, ".json") {
			paths = append(paths, rel)
		}
	}
	sort.Strings(paths)

	var graphValidator contracts.WorkflowGraphValidator
	if bridge != nil {
		graphValidator, _ = bridge.(contracts.WorkflowGraphValidator)
	}

	for _, rel := range paths {
		raw := strings.TrimSpace(extraFiles[rel])
		if raw == "" {
			continue
		}
		var doc struct {
			SchemaVersion int             `json:"schema_version"`
			Graph         json.RawMessage `json:"graph"`
		}
		if err := json.Unmarshal([]byte(raw), &doc); err != nil {
			return fmt.Errorf("%w: invalid workflow JSON at %q: %v", moddevstudio.ErrUnsafeSQPKG, rel, err)
		}
		graphTrimmed := strings.TrimSpace(string(doc.Graph))
		hasGraph := graphTrimmed != "" && graphTrimmed != "null" && graphTrimmed != "{}"
		if doc.SchemaVersion != 2 && !hasGraph {
			// Legacy v1 workflow (steps[] only): pass through unchanged.
			continue
		}
		if !hasGraph {
			return fmt.Errorf("%w: workflow %q declares schema_version=2 without graph", moddevstudio.ErrUnsafeSQPKG, rel)
		}
		if graphValidator != nil {
			if err := graphValidator.ValidateWorkflowGraphJSON(doc.Graph); err != nil {
				return fmt.Errorf("%w: workflow %q failed v2 graph validation: %v", moddevstudio.ErrUnsafeSQPKG, rel, err)
			}
			continue
		}
		if err := validateSQPKGWorkflowGraphFallback(doc.Graph); err != nil {
			return fmt.Errorf("%w: workflow %q failed v2 graph validation: %v", moddevstudio.ErrUnsafeSQPKG, rel, err)
		}
	}
	return nil
}

// validateSQPKGWorkflowGraphFallback enforces core Workflow v2 DAG invariants (node count, unique IDs,
// non-empty types, edge endpoints, no self-loops, acyclicity) when no Workflows bridge validator is attached.
func validateSQPKGWorkflowGraphFallback(raw json.RawMessage) error {
	var g struct {
		Nodes []struct {
			ID       string `json:"id"`
			Type     string `json:"type"`
			ParentID string `json:"parent_id"`
		} `json:"nodes"`
		Edges []struct {
			Source string `json:"source"`
			Target string `json:"target"`
		} `json:"edges"`
	}
	if err := json.Unmarshal(raw, &g); err != nil {
		return fmt.Errorf("malformed workflow v2 graph: %w", err)
	}
	if len(g.Nodes) == 0 {
		return errors.New("graph must contain at least one node")
	}
	if len(g.Nodes) > 100 {
		return fmt.Errorf("graph has %d nodes, exceeding max 100", len(g.Nodes))
	}
	parentOf := make(map[string]string, len(g.Nodes))
	inDeg := make(map[string]int, len(g.Nodes))
	adj := make(map[string][]string, len(g.Nodes))
	for i, n := range g.Nodes {
		id := strings.TrimSpace(n.ID)
		if id == "" || strings.TrimSpace(n.Type) == "" {
			return fmt.Errorf("nodes[%d] requires non-empty id and type", i)
		}
		if _, dup := parentOf[id]; dup {
			return fmt.Errorf("duplicate node id %q", id)
		}
		parentOf[id] = strings.TrimSpace(n.ParentID)
		inDeg[id] = 0
	}
	for i, e := range g.Edges {
		src, dst := strings.TrimSpace(e.Source), strings.TrimSpace(e.Target)
		if _, ok := parentOf[src]; !ok {
			return fmt.Errorf("edges[%d] unknown source %q", i, src)
		}
		if _, ok := parentOf[dst]; !ok {
			return fmt.Errorf("edges[%d] unknown target %q", i, dst)
		}
		if src == dst {
			return fmt.Errorf("self-loop on node %q", src)
		}
		if parentOf[src] == parentOf[dst] {
			adj[src] = append(adj[src], dst)
			inDeg[dst]++
		}
	}
	queue := make([]string, 0, len(inDeg))
	for id, d := range inDeg {
		if d == 0 {
			queue = append(queue, id)
		}
	}
	visited := 0
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		visited++
		for _, nxt := range adj[cur] {
			inDeg[nxt]--
			if inDeg[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}
	if visited != len(inDeg) {
		return fmt.Errorf("workflow graph contains a cycle among %d node(s)", len(inDeg)-visited)
	}
	return nil
}

func (h *Handler) handleAppSandboxAsset(tokens *appAssetTokenSigner) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.DevStudio == nil {
			httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "dev-studio module unavailable")
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		relPath := chi.URLParam(r, "*")

		var (
			orgID           string
			userAuthed      bool
			expectedVersion string
		)
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(r.Context()); ok {
				orgID = p.Org.ID
				userAuthed = true
			} else if tok := strings.TrimSpace(r.URL.Query().Get(appAssetTokenQueryParam)); tok != "" && !isAppHTMLAssetPath(relPath) {
				tokOrg, tokVer, valid := tokens.verify(tok, slug)
				if !valid {
					httpx.WriteJSONStatusError(w, http.StatusUnauthorized, "authentication required")
					return
				}
				orgID = tokOrg
				expectedVersion = tokVer
			} else {
				httpx.WriteJSONStatusError(w, http.StatusUnauthorized, "authentication required")
				return
			}
		}

		// Detect raw path traversal segments (including encoded %2e%2e) before chi normalizes.
		escaped := strings.ToLower(r.URL.EscapedPath())
		if strings.Contains(escaped, "%2e%2e") || strings.Contains(escaped, "..") || strings.Contains(escaped, "%5c") {
			httpx.WriteRawErr(w, fmt.Errorf("%w: path traversal forbidden", moddevstudio.ErrInvalidInput))
			return
		}

		content, contentType, headers, err := h.DevStudio.ResolveAppAssetForOrg(r.Context(), orgID, slug, relPath)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		activeVersion := headers["X-FDBase-App-Version"]
		if expectedVersion != "" && activeVersion != expectedVersion {
			httpx.WriteJSONStatusError(w, http.StatusUnauthorized, "asset token version mismatch")
			return
		}

		isHTML := strings.HasPrefix(strings.ToLower(contentType), "text/html")
		if h.Auth != nil && userAuthed && isHTML && tokens != nil {
			if tok := tokens.issue(orgID, slug, activeVersion); tok != "" {
				content = injectAssetTokenIntoHTML(content, tok)
			}
		}

		for k, v := range headers {
			w.Header().Set(k, v)
		}
		if !isHTML {
			// Required for <script type="module"> subresources loaded from opaque-origin sandboxed iframes (Origin: null).
			// Never sets Access-Control-Allow-Credentials so host cookies are never exposed cross-origin.
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Add("Vary", "Origin")
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(content)
	}
}

func (h *Handler) handleAppLogs(w http.ResponseWriter, r *http.Request) {
	if h.DevStudio == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "dev-studio module unavailable")
		return
	}
	appID := strings.TrimSpace(chi.URLParam(r, "id"))
	if h.Auth != nil {
		owned, err := h.DevStudio.GetApp(r.Context(), httpx.CurrentOrgID(r.Context()), appID)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		appID = owned.ID
	}
	limit := 0
	if rawLimit := strings.TrimSpace(r.URL.Query().Get("limit")); rawLimit != "" {
		if n, err := strconv.Atoi(rawLimit); err == nil && n > 0 {
			limit = n
		}
	}

	streamFlag := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("stream")))
	wantStream := streamFlag == "1" || streamFlag == "true" ||
		strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream")

	if !wantStream {
		entries, err := h.DevStudio.GetAppLogs(r.Context(), appID, limit)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if entries == nil {
			entries = []moddevstudio.DeployLogEntry{}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{"items": entries})
		return
	}

	// Subscribe first so no live entries are missed while reading history.
	ch, cancel, err := h.DevStudio.SubscribeAppLogs(r.Context(), appID)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	defer cancel()

	history, err := h.DevStudio.GetAppLogs(r.Context(), appID, limit)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}

	var afterSeq int64
	if rawLast := strings.TrimSpace(r.Header.Get("Last-Event-ID")); rawLast != "" {
		afterSeq, _ = strconv.ParseInt(rawLast, 10, 64)
	} else if rawAfter := strings.TrimSpace(r.URL.Query().Get("after_seq")); rawAfter != "" {
		afterSeq, _ = strconv.ParseInt(rawAfter, 10, 64)
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()

	var lastSent int64 = afterSeq
	writeEntry := func(entry moddevstudio.DeployLogEntry) error {
		if entry.Seq <= lastSent {
			return nil
		}
		payload, _ := json.Marshal(entry)
		if _, wErr := fmt.Fprintf(w, "id: %d\nevent: log\ndata: %s\n\n", entry.Seq, payload); wErr != nil {
			return wErr
		}
		lastSent = entry.Seq
		flusher.Flush()
		return nil
	}

	for _, entry := range history {
		if wErr := writeEntry(entry); wErr != nil {
			return
		}
	}

	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			if _, wErr := fmt.Fprint(w, ": ping\n\n"); wErr != nil {
				return
			}
			flusher.Flush()
		case entry, open := <-ch:
			if !open {
				return
			}
			if wErr := writeEntry(entry); wErr != nil {
				return
			}
		}
	}
}
