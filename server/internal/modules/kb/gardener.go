package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	gardenerDebounceWindow  = 5 * time.Minute
	gardenerCoalesceWindow  = 30 * time.Second
	gardenerJobKindScan     = "kb.gardener.scan_folder"
	gardenerMaxSourceFiles  = 12
	gardenerMaxSnippetBytes = 4096
)

// GardenerScanInput configures POST /api/v1/spaces/{slug}/kb/gardener/scan (immediate escape hatch)
// and background debounced ext.kb.gardener jobs.
type GardenerScanInput struct {
	FolderPath       string         `json:"folder_path,omitempty"`
	SourceRelPaths   []string       `json:"source_rel_paths,omitempty"`
	TargetRelPath    string         `json:"target_rel_path,omitempty"`
	TriggerSource    string         `json:"trigger_source,omitempty"`
	TriggerEventID   string         `json:"trigger_event_id,omitempty"`
	OriginActorID    string         `json:"origin_actor_id,omitempty"`
	DirtySince       *time.Time     `json:"dirty_since,omitempty"`
	EnforceCallerACL bool           `json:"-"`
	Caller           CallerIdentity `json:"-"`
	L1SpacePerm      string         `json:"-"`
}

// GardenerScanResult summarizes one Knowledge Gardener scan execution.
type GardenerScanResult struct {
	SpaceSlug          string       `json:"space_slug"`
	FolderPath         string       `json:"folder_path"`
	ScannedSources     int          `json:"scanned_sources"`
	FilteredRestricted int          `json:"filtered_restricted"`
	CreatedProposals   []KBProposal `json:"created_proposals"`
	QuarantinedCount   int          `json:"quarantined_count"`
}

// CaptureToKBInput configures POST /api/v1/spaces/{slug}/kb/capture (explicit "存入知识馆").
type CaptureToKBInput struct {
	Title            string `json:"title"`
	Content          string `json:"content"`
	TargetFolder     string `json:"target_folder,omitempty"`
	TargetRelPath    string `json:"target_rel_path,omitempty"`
	SourceChannelID  string `json:"source_channel_id,omitempty"`
	SourceMessageRef string `json:"source_message_ref,omitempty"`
	Rationale        string `json:"rationale,omitempty"`
}

type gardenerJobPayload struct {
	SpaceID        string     `json:"space_id"`
	SpaceSlug      string     `json:"space_slug"`
	FolderPath     string     `json:"folder_path"`
	DirtySince     *time.Time `json:"dirty_since,omitempty"`
	SourceRelPaths []string   `json:"source_rel_paths,omitempty"` // Legacy compatibility only; debounced jobs scan by folder + dirty_since.
	TriggerSource  string     `json:"trigger_source"`
	TriggerEventID string     `json:"trigger_event_id,omitempty"`
	OriginActorID  string     `json:"origin_actor_id,omitempty"`
}

// EnqueueGardenerDebounced enqueues a 5-minute sliding-debounced Knowledge Gardener scan in PG17
// fdbase_jobs using directory-level dirty_since (NEVER stuffing a single file into SourceRelPaths,
// so burst uploads of 1,000 files never drop the remaining 999) + 30s in-process coalescing.
func (s *VFSService) EnqueueGardenerDebounced(ctx context.Context, spaceID, spaceSlug, folderPath, sourceRelPath, triggerSource, eventID, originActorID string) (*platformjobs.Job, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	normFolder, err := normalizeParentPath(folderPath)
	if err != nil {
		return nil, err
	}
	now := s.now()
	coalesceKey := spaceID + ":" + normFolder
	if prevRaw, ok := s.gardenerCoalesce.Load(coalesceKey); ok {
		if prevAt, okType := prevRaw.(time.Time); okType && now.Sub(prevAt) >= 0 && now.Sub(prevAt) < gardenerCoalesceWindow {
			// Recently enqueued within 30s in this process; skip redundant DB round-trip.
			return nil, nil
		}
	}

	dirtySince := now
	payload := gardenerJobPayload{
		SpaceID:        spaceID,
		SpaceSlug:      spaceSlug,
		FolderPath:     normFolder,
		DirtySince:     &dirtySince,
		TriggerSource:  triggerSource,
		TriggerEventID: eventID,
		OriginActorID:  originActorID,
	}
	rawPayload, _ := json.Marshal(payload)
	dedupeKey := fmt.Sprintf("gardener:%s:%s", spaceID, normFolder)
	job, err := platformjobs.EnqueueDebounced(ctx, s.pool, platformjobs.JobInput{
		Queue:     QueueKBGardener,
		Kind:      gardenerJobKindScan,
		Payload:   rawPayload,
		RunAt:     now.Add(gardenerDebounceWindow),
		DedupeKey: dedupeKey,
	})
	if errors.Is(err, platformjobs.ErrDuplicateJob) {
		s.gardenerCoalesce.Store(coalesceKey, now)
		return job, nil
	}
	if err != nil {
		slog.Warn("kb gardener debounced enqueue failed", "space_id", spaceID, "folder", normFolder, "error", err)
		return nil, err
	}
	s.gardenerCoalesce.Store(coalesceKey, now)
	return job, nil
}

// RunGardenerScan executes Knowledge Gardener immediately (skipping 5-minute debounce when invoked via
// POST /kb/gardener/scan) under strict S1 Security Lattice isolation and S5 Prompt Injection protection.
func (s *VFSService) RunGardenerScan(ctx context.Context, spaceSlug, actorID string, in GardenerScanInput) (*GardenerScanResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	normFolder, err := normalizeParentPath(in.FolderPath)
	if err != nil {
		return nil, err
	}
	targetRelPath := strings.TrimSpace(in.TargetRelPath)
	if targetRelPath == "" {
		if normFolder == "" {
			targetRelPath = "README.md"
		} else {
			targetRelPath = path.Join(normFolder, "README.md")
		}
	}
	cleanTarget, err := sanitizeRelPath(targetRelPath, false)
	if err != nil {
		return nil, err
	}
	// M3: If FolderPath was omitted but TargetRelPath lives in a subdirectory, derive normFolder from TargetRelPath.
	if strings.TrimSpace(in.FolderPath) == "" {
		if dir := path.Dir(cleanTarget); dir != "." && dir != "/" {
			normFolder = dir
		}
	}

	// B1: When triggered via human HTTP request, enforce caller's path ACL on target, folder, and explicit sources.
	if in.EnforceCallerACL {
		if _, aclErr := s.EnforcePathACL(ctx, space.ID, cleanTarget, false, in.Caller, in.L1SpacePerm, ACLPermWrite); aclErr != nil {
			return nil, aclErr
		}
		if normFolder != "" {
			if _, aclErr := s.EnforcePathACL(ctx, space.ID, normFolder, true, in.Caller, in.L1SpacePerm, ACLPermRead); aclErr != nil {
				return nil, aclErr
			}
		}
		for _, p := range in.SourceRelPaths {
			if cleanP, cErr := sanitizeRelPath(p, false); cErr == nil {
				if _, aclErr := s.EnforcePathACL(ctx, space.ID, cleanP, false, in.Caller, in.L1SpacePerm, ACLPermRead); aclErr != nil {
					return nil, aclErr
				}
			}
		}
	}

	// List all children in folder, then IMMEDIATELY pass through S1 Security Lattice FilterSourcesForTargetACL!
	listing, err := s.ListTreeChildren(ctx, space.Slug, normFolder, false)
	if err != nil {
		return nil, err
	}
	fileEntries := make([]TreeEntry, 0, len(listing.Entries))
	for _, e := range listing.Entries {
		if e.IsDir || strings.HasPrefix(e.Name, ".") {
			continue
		}
		if strings.EqualFold(e.RelPath, cleanTarget) {
			continue
		}
		fileEntries = append(fileEntries, e)
	}

	// If explicit source_rel_paths were provided, narrow candidate list to those paths BEFORE S1 lattice filter.
	var missingSourceRefs []string
	if len(in.SourceRelPaths) > 0 {
		wanted := make(map[string]struct{}, len(in.SourceRelPaths))
		for _, p := range in.SourceRelPaths {
			rawP := strings.TrimSpace(p)
			if rawP == "" {
				continue
			}
			if parsedURI, uErr := extsdk.ParseURI(rawP); uErr == nil && strings.HasPrefix(strings.ToLower(parsedURI.Provider), "ext:") && parsedURI.Kind == "doc" {
				if strings.EqualFold(parsedURI.Space, space.Slug) {
					missingSourceRefs = append(missingSourceRefs, rawP)
				}
				continue
			}
			if cleanP, cErr := sanitizeRelPath(rawP, false); cErr == nil && !strings.EqualFold(cleanP, cleanTarget) {
				wanted[cleanP] = struct{}{}
			}
		}
		narrowed := make([]TreeEntry, 0, len(wanted))
		seen := make(map[string]struct{}, len(wanted))
		for _, e := range fileEntries {
			if _, ok := wanted[e.RelPath]; ok {
				narrowed = append(narrowed, e)
				seen[e.RelPath] = struct{}{}
			}
		}
		// Include explicit paths located in nested folders if they exist in space_files;
		// otherwise record them for connector-document fallback.
		for wp := range wanted {
			if _, ok := seen[wp]; ok {
				continue
			}
			if sf, del, mErr := s.lookupFileMeta(ctx, space, wp); mErr == nil && !del && sf != nil {
				narrowed = append(narrowed, TreeEntry{
					ID:        sf.ID,
					Name:      path.Base(sf.RelPath),
					RelPath:   sf.RelPath,
					IsDir:     false,
					SizeBytes: sf.SizeBytes,
					MimeType:  sf.MimeType,
					UpdatedAt: sf.UpdatedAt,
				})
				seen[wp] = struct{}{}
			} else {
				missingSourceRefs = append(missingSourceRefs, wp)
			}
		}
		fileEntries = narrowed
	}

	// S1 PHYSICAL IRON GATE: strip every restricted entry that violates target ACL envelope
	// BEFORE reading file contents or invoking LLM!
	safeEntries, filteredRestricted, err := s.FilterSourcesForTargetACL(ctx, space.ID, cleanTarget, fileEntries)
	if err != nil {
		return nil, err
	}
	// B1: When triggered by a human caller, intersect with the caller's own read ACL so no
	// unreadable restricted file can ever be summarized into the HTTP response.
	if in.EnforceCallerACL && len(safeEntries) > 0 {
		callerSafe := make([]TreeEntry, 0, len(safeEntries))
		for _, e := range safeEntries {
			if _, aclErr := s.EnforcePathACL(ctx, space.ID, e.RelPath, false, in.Caller, in.L1SpacePerm, ACLPermRead); aclErr != nil {
				filteredRestricted++
				continue
			}
			callerSafe = append(callerSafe, e)
		}
		safeEntries = callerSafe
	}
	// Sort candidate entries by UpdatedAt DESC so recently modified files are always prioritized.
	sort.SliceStable(safeEntries, func(i, j int) bool {
		return safeEntries[i].UpdatedAt.After(safeEntries[j].UpdatedAt)
	})
	if len(in.SourceRelPaths) == 0 && in.DirtySince != nil && len(safeEntries) > 0 {
		cutoff := in.DirtySince.Add(-5 * time.Second)
		recent := make([]TreeEntry, 0, len(safeEntries))
		for _, e := range safeEntries {
			if !e.UpdatedAt.Before(cutoff) {
				recent = append(recent, e)
			}
		}
		if len(recent) > 0 {
			safeEntries = recent
		}
	}
	if len(safeEntries) > gardenerMaxSourceFiles {
		safeEntries = safeEntries[:gardenerMaxSourceFiles]
	}

	// Connector-document fallback: when requested paths/URIs are not in space_files, or when
	// triggered by connector sync / empty VFS directory, read mirrored kb_connector_documents
	// via L2 ConnectorDocReader under strict S1 Security Lattice + space isolation.
	var safeConnectorDocs []contracts.ConnectorDocRecord
	connReader := s.resolveConnectorDocReader()
	if connReader != nil && (len(missingSourceRefs) > 0 || len(safeEntries) == 0 || strings.EqualFold(strings.TrimSpace(in.TriggerSource), TriggerSourceConnectorSync)) {
		remaining := gardenerMaxSourceFiles - len(safeEntries)
		if remaining > 0 {
			var listDirtySince *time.Time
			if len(missingSourceRefs) == 0 {
				listDirtySince = in.DirtySince
			}
			rawConnDocs, cErr := connReader.ListConnectorDocsForGardener(ctx, space.ID, normFolder, missingSourceRefs, listDirtySince, remaining*2)
			if cErr != nil {
				slog.Warn("kb gardener connector docs list failed", "space", space.Slug, "folder", normFolder, "error", cErr)
			} else if len(rawConnDocs) > 0 {
				filteredDocs, connDropped, aclErr := s.filterConnectorDocsForGardenerACL(ctx, space, cleanTarget, rawConnDocs, in)
				if aclErr != nil {
					return nil, aclErr
				}
				filteredRestricted += connDropped
				if len(filteredDocs) > remaining {
					filteredDocs = filteredDocs[:remaining]
				}
				safeConnectorDocs = filteredDocs
			}
		}
	}

	res := &GardenerScanResult{
		SpaceSlug:          space.Slug,
		FolderPath:         normFolder,
		ScannedSources:     len(safeEntries) + len(safeConnectorDocs),
		FilteredRestricted: filteredRestricted,
		CreatedProposals:   []KBProposal{},
	}
	if len(safeEntries) == 0 && len(safeConnectorDocs) == 0 {
		return res, nil
	}

	// Read current target handbook/storefront content (if exists).
	var existingContent string
	var baseSHA string
	targetExists := false
	if sf, del, mErr := s.lookupFileMeta(ctx, space, cleanTarget); mErr == nil && !del && sf != nil {
		targetExists = true
		baseSHA = sf.SHA256
		if fc, rErr := s.ReadTextFile(ctx, space.Slug, cleanTarget); rErr == nil {
			existingContent = fc.Content
		}
	}

	// Extract concise safe digests + build verified EvidenceRefs, bounding per-file size & RAM.
	digests := make([]gardenerSourceDigest, 0, len(safeEntries))
	evidence := make([]EvidenceRef, 0, len(safeEntries))
	var preScannedAlerts []string
	seenAlert := make(map[string]struct{})
	for _, entry := range safeEntries {
		statMeta, stErr := s.StatFile(ctx, space.Slug, entry.RelPath)
		if stErr != nil || statMeta == nil {
			slog.Warn("kb gardener stat source failed", "space", space.Slug, "rel_path", entry.RelPath, "error", stErr)
			continue
		}
		if statMeta.SizeBytes > MaxWashDocumentBytes {
			slog.Warn("kb gardener skipping oversized source file", "space", space.Slug, "rel_path", entry.RelPath, "size_bytes", statMeta.SizeBytes)
			continue
		}
		rawBytes, meta, rErr := s.ReadFile(ctx, space.Slug, entry.RelPath)
		if rErr != nil || meta == nil {
			slog.Warn("kb gardener read source failed", "space", space.Slug, "rel_path", entry.RelPath, "error", rErr)
			continue
		}
		uri := BuildDocSourceURI(space.Slug, meta.ID)
		if meta.ID == "" {
			uri = fmt.Sprintf("fdb://%s/vfs/file/%s", space.Slug, meta.RelPath)
		}
		var text string
		fmtKind := detectWashSourceFormat(meta.RelPath, meta.MimeType)
		if fmtKind == "xlsx" || fmtKind == "csv" || fmtKind == "tsv" {
			if sample, sErr := s.extractTabularSample(ctx, fmtKind, rawBytes, "", 8); sErr == nil {
				text = flattenTabularSampleText(sample.sampleRows)
			} else {
				slog.Warn("kb gardener tabular sample failed", "space", space.Slug, "rel_path", meta.RelPath, "error", sErr)
			}
		} else {
			md, _, _, eErr := s.extractDocumentMarkdownStage1(ctx, space.Slug, meta.RelPath, meta.MimeType, meta.SHA256, rawBytes)
			if eErr != nil {
				slog.Warn("kb gardener extract markdown failed", "space", space.Slug, "rel_path", meta.RelPath, "error", eErr)
				continue
			}
			text = md
		}
		// Scan full extracted text for S5 prompt injection BEFORE truncating snippet to <= 4KB!
		if inj, sigs := DetectPromptInjection(text); inj {
			for _, sig := range sigs {
				if _, dup := seenAlert[sig]; !dup {
					seenAlert[sig] = struct{}{}
					preScannedAlerts = append(preScannedAlerts, sig)
				}
			}
		}
		// Immediately truncate rawText to <= 4KB to bound memory across large directory scans.
		boundedText := truncateUTF8Bytes(text, gardenerMaxSnippetBytes)
		excerpt := truncatePluginSnippet(boundedText, 240)
		ev := EvidenceRef{
			URI:     uri,
			RelPath: meta.RelPath,
			Title:   path.Base(meta.RelPath),
			SHA256:  meta.SHA256,
			Excerpt: excerpt,
		}
		evidence = append(evidence, ev)
		digests = append(digests, gardenerSourceDigest{
			ref:     ev,
			excerpt: excerpt,
			rawText: boundedText,
		})
	}
	for _, doc := range safeConnectorDocs {
		rawBytes, rErr := connReader.ReadConnectorDocContent(ctx, space.OrgID, space.ID, doc.BlobKey, MaxWashDocumentBytes)
		if rErr != nil {
			slog.Warn("kb gardener read connector doc failed", "space", space.Slug, "uri", doc.URI, "error", rErr)
			continue
		}
		text := strings.TrimSpace(string(rawBytes))
		if text == "" {
			text = strings.TrimSpace(doc.Title)
		}
		if text == "" {
			continue
		}
		// S5 untrusted-data boundary: scan FULL connector document text BEFORE truncating to <= 4KB!
		if inj, sigs := DetectPromptInjection(text); inj {
			for _, sig := range sigs {
				if _, dup := seenAlert[sig]; !dup {
					seenAlert[sig] = struct{}{}
					preScannedAlerts = append(preScannedAlerts, sig)
				}
			}
		}
		boundedText := truncateUTF8Bytes(text, gardenerMaxSnippetBytes)
		excerpt := truncatePluginSnippet(boundedText, 240)
		sum := sha256.Sum256(rawBytes)
		title := strings.TrimSpace(doc.Title)
		if title == "" {
			title = path.Base(strings.TrimSpace(doc.RelPath))
		}
		if title == "" || title == "." || title == "/" {
			title = doc.ExternalID
		}
		ev := EvidenceRef{
			URI:     doc.URI,
			RelPath: doc.RelPath,
			Title:   title,
			SHA256:  hex.EncodeToString(sum[:]),
			Excerpt: excerpt,
		}
		evidence = append(evidence, ev)
		digests = append(digests, gardenerSourceDigest{
			ref:     ev,
			excerpt: excerpt,
			rawText: boundedText,
		})
	}
	if len(digests) == 0 {
		return res, nil
	}

	// Build minimal surgical update (optional LLM with deterministic fallback).
	folderLabel := normFolder
	if folderLabel == "" {
		folderLabel = space.Name
		if folderLabel == "" {
			folderLabel = space.Slug
		}
	}

	var proposedContent string
	var summaryPoints []string

	// Merge any full-text S5 injection hits with bounded snippet scan.
	sourceFlagged := len(preScannedAlerts) > 0
	sourceAlerts := preScannedAlerts
	if !sourceFlagged {
		rawTexts := make([]string, 0, len(digests))
		for _, d := range digests {
			rawTexts = append(rawTexts, d.rawText)
		}
		sourceFlagged, sourceAlerts = DetectPromptInjection(rawTexts...)
	}

	if !sourceFlagged {
		if llm := s.resolveWashLLMRunner(); llm != nil {
			if aiContent, aiPts, ok := s.tryGardenerSurgicalUpdateWithLLM(ctx, space, llm, cleanTarget, existingContent, digests); ok {
				proposedContent = aiContent
				summaryPoints = aiPts
			}
		}
	}

	if strings.TrimSpace(proposedContent) == "" {
		// Deterministic minimal surgical append: preserve existing content intact and add concise source bullets.
		var b strings.Builder
		if strings.TrimSpace(existingContent) != "" {
			b.WriteString(strings.TrimRight(existingContent, "\n"))
			b.WriteString("\n\n")
		} else {
			fmt.Fprintf(&b, "# %s\n\n本页汇总该分类下的核心资料与最新变更。\n\n", folderLabel)
		}
		b.WriteString("## 最新资料同步摘要\n\n")
		for _, d := range digests {
			line := fmt.Sprintf("- **%s**：%s（[查看原件](%s)）", d.ref.Title, fallbackStr(d.excerpt, "已入库"), d.ref.URI)
			b.WriteString(line + "\n")
			if len(summaryPoints) < maxSummaryPoints {
				summaryPoints = append(summaryPoints, fmt.Sprintf("同步《%s》核心变化并挂接原件出处", d.ref.Title))
			}
		}
		// If source contained injection payload, include snippet so CreateProposal S5 quarantines & emits EventKBSecurityInjectionFlagged!
		if sourceFlagged {
			for _, d := range digests {
				if f, _ := DetectPromptInjection(d.rawText); f {
					b.WriteString("\n> [待隔离核验片段] " + truncatePluginSnippet(d.rawText, 300) + "\n")
					break
				}
			}
		}
		proposedContent = b.String()
	}

	pType := ProposalTypeUpdateStorefront
	if !strings.EqualFold(path.Base(cleanTarget), "README.md") {
		if targetExists {
			pType = ProposalTypeUpdateDoc
		} else {
			pType = ProposalTypeCreateDoc
		}
	}
	trigSource := strings.TrimSpace(in.TriggerSource)
	if trigSource == "" {
		trigSource = TriggerSourceSourceUpsert
	}
	originActor := strings.TrimSpace(in.OriginActorID)
	if originActor == "" {
		originActor = strings.TrimSpace(actorID)
	}

	prop, err := s.CreateProposal(ctx, space.Slug, CreateProposalInput{
		ProposalType:      pType,
		TargetRelPath:     cleanTarget,
		Title:             fmt.Sprintf("同步更新「%s」分类首页（涉及 %d 份资料）", folderLabel, len(digests)),
		Rationale:         fmt.Sprintf("知识园丁扫描目录「%s」后，基于安全可见的 %d 份资料生成局部更新建议", folderLabel, len(digests)),
		SummaryPoints:     summaryPoints,
		ProposedContent:   proposedContent,
		BaseSHA256:        baseSHA,
		EvidenceURIs:      evidence,
		TriggerSource:     trigSource,
		TriggerEventID:    in.TriggerEventID,
		OriginActorID:     originActor,
		CreatedByAgent:    "kb-gardener",
		PreDetectedAlerts: sourceAlerts,
	})
	if err != nil {
		return nil, err
	}
	res.CreatedProposals = append(res.CreatedProposals, *prop)
	if prop.Status == ProposalStatusQuarantined {
		res.QuarantinedCount++
	}
	return res, nil
}

// CaptureToKnowledgeBase implements Trigger 2: explicit "存入知识馆" button from chats/threads.
// Turns human-selected conversation conclusion directly into a pending kb_proposals entry
// (trigger_source='manual', origin_actor_id=currentUser) guarded by S1/S2/S5.
func (s *VFSService) CaptureToKnowledgeBase(ctx context.Context, spaceSlug, actorID string, caller CallerIdentity, l1SpacePerm string, in CaptureToKBInput) (*KBProposal, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	title := strings.TrimSpace(in.Title)
	content := strings.TrimSpace(in.Content)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	if content == "" {
		return nil, fmt.Errorf("%w: content is required", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	targetPath := strings.TrimSpace(in.TargetRelPath)
	if targetPath == "" {
		folder, fErr := normalizeParentPath(in.TargetFolder)
		if fErr != nil {
			return nil, fErr
		}
		filename := sanitizeCaptureFilename(title) + ".md"
		if folder != "" {
			targetPath = path.Join(folder, filename)
		} else {
			targetPath = filename
		}
	}
	cleanTarget, err := sanitizeRelPath(targetPath, false)
	if err != nil {
		return nil, err
	}
	if _, aclErr := s.EnforcePathACL(ctx, space.ID, cleanTarget, false, caller, l1SpacePerm, ACLPermWrite); aclErr != nil {
		return nil, aclErr
	}

	var evidence []EvidenceRef
	if chID := strings.TrimSpace(in.SourceChannelID); chID != "" {
		uri := fmt.Sprintf("fdb://%s/conversations/thread/%s", space.Slug, chID)
		anchor := ""
		if ref := strings.TrimSpace(in.SourceMessageRef); ref != "" {
			anchor = "msg=" + ref
			uri += "#" + anchor
		}
		evidence = append(evidence, EvidenceRef{
			URI:    uri,
			Title:  "对话沉淀结论",
			Anchor: anchor,
		})
	}

	var proposedContent string
	var baseSHA string
	proposalType := ProposalTypeCreateDoc
	if sf, del, mErr := s.lookupFileMeta(ctx, space, cleanTarget); mErr == nil && !del && sf != nil {
		proposalType = ProposalTypeUpdateDoc
		baseSHA = sf.SHA256
		if fc, rErr := s.ReadTextFile(ctx, space.Slug, cleanTarget); rErr == nil && strings.TrimSpace(fc.Content) != "" {
			proposedContent = strings.TrimRight(fc.Content, "\n") + fmt.Sprintf("\n\n## %s\n\n%s\n", title, content)
		}
	}
	if proposedContent == "" {
		proposedContent = fmt.Sprintf("# %s\n\n%s\n", title, content)
	}

	rationale := strings.TrimSpace(in.Rationale)
	if rationale == "" {
		rationale = "来自对话显式「存入知识馆」沉淀"
	}
	summaryPoints := []string{
		fmt.Sprintf("新增结论「%s」至 %s", truncatePluginSnippet(title, 60), cleanTarget),
	}

	return s.CreateProposal(ctx, space.Slug, CreateProposalInput{
		ProposalType:    proposalType,
		TargetRelPath:   cleanTarget,
		Title:           "存入知识馆：" + title,
		Rationale:       rationale,
		SummaryPoints:   summaryPoints,
		ProposedContent: proposedContent,
		BaseSHA256:      baseSHA,
		EvidenceURIs:    evidence,
		TriggerSource:   TriggerSourceManual,
		OriginActorID:   actorID,
		CreatedBy:       actorID,
	})
}

// HandleReviewSLAEvent implements Trigger 3: subscribes to kb.doc.review_due / kb.doc.review_overdue
// and folds a verify_renew proposal into the current ISO-week digest batch (digest_batch_key).
func (s *VFSService) HandleReviewSLAEvent(ctx context.Context, evt drivers.Event) error {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return nil
	}
	var payload struct {
		FileID       string `json:"file_id"`
		SpaceID      string `json:"space_id"`
		SpaceSlug    string `json:"space_slug"`
		RelPath      string `json:"rel_path"`
		OwnerID      string `json:"owner_id"`
		ReviewState  string `json:"review_state"`
		NextReviewAt string `json:"next_review_at"`
	}
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		return nil
	}
	if strings.TrimSpace(payload.RelPath) == "" {
		return nil
	}
	spaceSlug := strings.TrimSpace(payload.SpaceSlug)
	if spaceSlug == "" && strings.TrimSpace(payload.SpaceID) != "" {
		if sp, err := s.lookupSpaceByID(ctx, payload.SpaceID); err == nil {
			spaceSlug = sp.Slug
		}
	}
	if spaceSlug == "" {
		return nil
	}

	batchKey := isoWeekDigestKey(s.now())
	stateLabel := "即将到期复审"
	if evt.Type == EventKBDocReviewOverdue || payload.ReviewState == ReviewStateOverdue {
		stateLabel = "已逾期未复审"
	}

	var evidence []EvidenceRef
	if payload.FileID != "" {
		evidence = append(evidence, EvidenceRef{
			URI:     BuildDocSourceURI(spaceSlug, payload.FileID),
			RelPath: payload.RelPath,
			Title:   path.Base(payload.RelPath),
		})
	}

	_, err := s.CreateProposal(ctx, spaceSlug, CreateProposalInput{
		ProposalType:   ProposalTypeVerifyRenew,
		TargetRelPath:  payload.RelPath,
		Title:          fmt.Sprintf("定期复审续期：%s（%s）", path.Base(payload.RelPath), stateLabel),
		Rationale:      fmt.Sprintf("文档 %s 当前复审状态为「%s」，请确认内容仍有效并一键续期，或发起修订", payload.RelPath, stateLabel),
		SummaryPoints:  []string{fmt.Sprintf("文档《%s》%s，确认有效即可续期下一个复审周期", path.Base(payload.RelPath), stateLabel)},
		EvidenceURIs:   evidence,
		TriggerSource:  TriggerSourceSLAReview,
		TriggerEventID: evt.ID,
		DigestBatchKey: batchKey,
		DedupeKey:      fmt.Sprintf("sla:%s:%s", payload.RelPath, batchKey),
		CreatedByAgent: "kb-gardener",
	})
	return err
}

// HandleSourceUpsertedEvent implements Trigger 1 listener for vfs.file.upserted / resource.upserted:
// enqueues a 5-minute debounced ext.kb.gardener scan job on PG17 fdbase_jobs.
func (s *VFSService) HandleSourceUpsertedEvent(ctx context.Context, evt drivers.Event) error {
	if s == nil || s.pool == nil {
		return nil
	}
	var payload struct {
		URI       string `json:"uri"`
		SpaceID   string `json:"space_id"`
		SpaceSlug string `json:"space_slug"`
		RelPath   string `json:"rel_path"`
		ActorID   string `json:"actor_id"`
	}
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		slog.Warn("kb gardener source upserted invalid payload", "event_id", evt.ID, "error", err)
		return nil
	}
	relPath := strings.TrimSpace(payload.RelPath)
	uri := strings.TrimSpace(payload.URI)
	if uri == "" {
		uri = strings.TrimSpace(evt.SubjectURI)
	}
	if relPath == "" && !(evt.Type == extsdk.EventResourceUpserted && uri != "") {
		return nil
	}
	// Avoid infinite loop on hidden files or storefront README.md itself.
	if relPath != "" {
		base := path.Base(relPath)
		if strings.HasPrefix(relPath, ".") || strings.HasPrefix(base, ".") || strings.EqualFold(base, "README.md") {
			return nil
		}
	}
	spaceID := strings.TrimSpace(payload.SpaceID)
	if spaceID == "" {
		spaceID = strings.TrimSpace(evt.SpaceID)
	}
	spaceSlug := strings.TrimSpace(payload.SpaceSlug)
	if spaceSlug == "" && spaceID != "" {
		if sp, err := s.lookupSpaceByID(ctx, spaceID); err == nil {
			spaceSlug = sp.Slug
		}
	}
	if spaceID == "" || spaceSlug == "" {
		return nil
	}
	folder := ""
	if relPath != "" {
		folder = path.Dir(relPath)
		if folder == "." || folder == "/" {
			folder = ""
		}
	}
	sourceRef := relPath
	if sourceRef == "" {
		sourceRef = uri
	}
	trigSource := TriggerSourceSourceUpsert
	if evt.Type == extsdk.EventResourceUpserted {
		trigSource = TriggerSourceConnectorSync
	}
	_, err := s.EnqueueGardenerDebounced(ctx, spaceID, spaceSlug, folder, sourceRef, trigSource, evt.ID, strings.TrimSpace(payload.ActorID))
	return err
}

// BindGardenerJobHandler registers the PG17 worker handler for queue ext.kb.gardener.
func (s *VFSService) BindGardenerJobHandler(jp *platformjobs.WorkerPool) {
	if s == nil || jp == nil {
		return
	}
	jp.RegisterQueue(QueueKBGardener, func(ctx context.Context, job *platformjobs.Job) error {
		var p gardenerJobPayload
		if err := json.Unmarshal(job.Payload, &p); err != nil {
			return err
		}
		if strings.TrimSpace(p.SpaceSlug) == "" && strings.TrimSpace(p.SpaceID) != "" {
			if sp, err := s.lookupSpaceByID(ctx, p.SpaceID); err == nil {
				p.SpaceSlug = sp.Slug
			}
		}
		if p.SpaceSlug == "" {
			return nil
		}
		// Preserve the earliest dirty timestamp across sliding-debounce updates: fdbase_jobs.created_at
		// is never overwritten by ON CONFLICT DO UPDATE, so min(job.CreatedAt, p.DirtySince) guarantees
		// files uploaded at the beginning of a burst window are never dropped!
		effectiveDirtySince := ResolveGardenerJobDirtySince(job.CreatedAt, p.DirtySince)
		_, err := s.RunGardenerScan(ctx, p.SpaceSlug, p.OriginActorID, GardenerScanInput{
			FolderPath:     p.FolderPath,
			DirtySince:     effectiveDirtySince,
			SourceRelPaths: p.SourceRelPaths,
			TriggerSource:  p.TriggerSource,
			TriggerEventID: p.TriggerEventID,
			OriginActorID:  p.OriginActorID,
		})
		if err != nil {
			slog.Warn("kb gardener scan job failed", "job_id", job.ID, "space", p.SpaceSlug, "folder", p.FolderPath, "error", err)
		}
		return err
	})
}

// ResolveGardenerJobDirtySince returns min(jobCreatedAt, payloadDirtySince) so sliding-debounce
// payload renewals never advance the scan cutoff past earlier files in the same burst window.
func ResolveGardenerJobDirtySince(jobCreatedAt time.Time, payloadDirtySince *time.Time) *time.Time {
	if jobCreatedAt.IsZero() {
		return payloadDirtySince
	}
	createdUTC := jobCreatedAt.UTC()
	if payloadDirtySince == nil || payloadDirtySince.IsZero() || createdUTC.Before(payloadDirtySince.UTC()) {
		return &createdUTC
	}
	pUTC := payloadDirtySince.UTC()
	return &pUTC
}

type gardenerSourceDigest struct {
	ref     EvidenceRef
	excerpt string
	rawText string
}

// filterConnectorDocsForGardenerACL enforces ADR-0007 S1 Security Lattice + optional caller ACL
// on mirrored connector documents BEFORE reading content from BlobStore.
func (s *VFSService) filterConnectorDocsForGardenerACL(
	ctx context.Context,
	space spaceRecord,
	targetNorm string,
	docs []contracts.ConnectorDocRecord,
	in GardenerScanInput,
) ([]contracts.ConnectorDocRecord, int, error) {
	if len(docs) == 0 {
		return nil, 0, nil
	}
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, space.ID)
	if err != nil {
		return nil, 0, err
	}
	targetRestricted := false
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, targetNorm, false) {
			targetRestricted = true
			break
		}
	}
	var (
		userDeptCache    map[string]string
		targetPrincipals []string
	)
	if targetRestricted {
		userDeptCache = s.preloadPolicyUserDepartments(ctx, space.OrgID, policies)
		_, targetPrincipals, err = s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, targetNorm, policies, userDeptCache)
		if err != nil {
			return nil, 0, err
		}
	}
	var callerPrincipalSet map[string]struct{}
	if in.EnforceCallerACL {
		cPrincipals := BuildCallerPrincipals(space.ID, in.Caller.UserID, in.Caller.DepartmentID)
		callerPrincipalSet = make(map[string]struct{}, len(cPrincipals))
		for _, p := range cPrincipals {
			callerPrincipalSet[p] = struct{}{}
		}
	}

	spacePrincipal := "space:" + space.ID
	safe := make([]contracts.ConnectorDocRecord, 0, len(docs))
	dropped := 0
	for _, doc := range docs {
		// Fail-closed: strict tenant/space match and non-empty allowed_principals required.
		if doc.SpaceID != space.ID || doc.OrgID != space.OrgID || len(doc.AllowedPrincipals) == 0 {
			dropped++
			continue
		}
		if !targetRestricted {
			hasSpace := false
			for _, p := range doc.AllowedPrincipals {
				if p == spacePrincipal {
					hasSpace = true
					break
				}
			}
			if !hasSpace {
				dropped++
				continue
			}
		} else {
			if !s.principalSetDominates(ctx, space.OrgID, space.ID, targetPrincipals, doc.AllowedPrincipals, userDeptCache) {
				dropped++
				continue
			}
		}
		if in.EnforceCallerACL {
			overlap := false
			for _, p := range doc.AllowedPrincipals {
				if _, ok := callerPrincipalSet[p]; ok {
					overlap = true
					break
				}
			}
			if !overlap {
				dropped++
				continue
			}
		}
		safe = append(safe, doc)
	}
	return safe, dropped, nil
}

func (s *VFSService) tryGardenerSurgicalUpdateWithLLM(
	ctx context.Context,
	space spaceRecord,
	llm contracts.WashLLMRunner,
	targetRelPath, existingContent string,
	digests []gardenerSourceDigest,
) (string, []string, bool) {
	var srcB strings.Builder
	for i, d := range digests {
		fmt.Fprintf(&srcB, "[%d] %s (%s)\n%s\n\n", i+1, d.ref.Title, d.ref.URI, truncatePluginSnippet(d.rawText, 1200))
	}
	sysPrompt := "你是企业知识园丁。请执行最小局部修改（Surgical Edit），保留原有未变动段落，仅根据下方已通过权限校验的资料更新受影响内容并挂接出处链接。严禁无故改写全文或篡改数字。返回 JSON：{\"proposed_content\":\"...\",\"summary_points\":[\"...\",\"...\"]}（summary_points 限 1-3 条人话要点）。"
	userPrompt := fmt.Sprintf("目标文档：%s\n现有内容：\n%s\n\n安全可见资料：\n%s",
		targetRelPath, truncatePluginSnippet(existingContent, 6000), srcB.String())
	resp, err := llm.Complete(ctx, contracts.WashLLMRequest{
		OrgID:        space.OrgID,
		SpaceID:      space.ID,
		Kind:         "gardener_update",
		SystemPrompt: sysPrompt,
		UserPrompt:   userPrompt,
		MaxTokens:    4096,
	})
	if err != nil || strings.TrimSpace(resp) == "" {
		return "", nil, false
	}
	var parsed struct {
		ProposedContent string   `json:"proposed_content"`
		SummaryPoints   []string `json:"summary_points"`
	}
	if err := json.Unmarshal([]byte(extractJSONBlock(resp)), &parsed); err != nil || strings.TrimSpace(parsed.ProposedContent) == "" {
		return "", nil, false
	}
	return parsed.ProposedContent, parsed.SummaryPoints, true
}

func isoWeekDigestKey(t time.Time) string {
	y, w := t.UTC().ISOWeek()
	return fmt.Sprintf("%04d-W%02d", y, w)
}

func sanitizeCaptureFilename(title string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(title) {
		switch {
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('-')
		case unicode.IsSpace(r):
			b.WriteByte('-')
		default:
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), "-.")
	if out == "" {
		return "note"
	}
	runes := []rune(out)
	if len(runes) > 64 {
		out = string(runes[:64])
	}
	return out
}

func fallbackStr(s, fb string) string {
	if strings.TrimSpace(s) == "" {
		return fb
	}
	return s
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
