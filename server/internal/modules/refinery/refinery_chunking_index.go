package refinery

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

// IndexPolymorphicChunks delegates chunk replacement to the active ChunkIndexStore (when enabled)
// and triggers asynchronous EnsureHNSWIndex for any new (embedding_model, embedding_dim) pair.
// When RAG indexing is disabled, it validates inputs and returns nil cleanly (zero RAG SQL).
func (r *RefineryService) IndexPolymorphicChunks(ctx context.Context, in PolymorphicIndexInput) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(in.SpaceID) == "" || strings.TrimSpace(in.SourceURI) == "" {
		return fmt.Errorf("%w: space_id and source_uri are required", ErrInvalidInput)
	}
	provider := strings.TrimSpace(in.SourceProvider)
	if provider == "" {
		provider = SourceProviderVFS
	}
	kind := strings.TrimSpace(in.SourceKind)
	if kind == "" {
		kind = SourceKindFile
	}

	if len(in.Embeddings) > 0 {
		if len(in.Embeddings) != len(in.Chunks) {
			return fmt.Errorf("%w: embeddings length %d != chunks length %d", ErrInvalidInput, len(in.Embeddings), len(in.Chunks))
		}
		if err := db.ValidateEmbeddingModel(in.EmbeddingModel); err != nil {
			return err
		}
		if err := db.ValidateEmbeddingDim(in.EmbeddingDim); err != nil {
			return err
		}
	}

	ci := r.resolveChunkIndex()
	if ci == nil {
		return nil
	}

	records := make([]contracts.ChunkRecord, 0, len(in.Chunks))
	for i, ch := range in.Chunks {
		tokenSource := strings.TrimSpace(strings.Join([]string{ch.HeadingPath, in.RelPathHint, ch.Content}, " "))
		parts := db.SplitSearchQuery(tokenSource)

		anchorBytes, err := marshalChunkAnchorMeta(ch.AnchorMeta, ch.ExtraMeta)
		if err != nil {
			return fmt.Errorf("refinery: marshal anchor_meta: %w", err)
		}
		var anchorMap map[string]any
		_ = json.Unmarshal(anchorBytes, &anchorMap)

		parentIdx := ch.ParentChunkIndex
		if parentIdx == 0 && ch.ChunkIndex == 0 {
			parentIdx = -1
		}
		blockType := strings.TrimSpace(ch.BlockType)
		if blockType == "" {
			blockType = BlockTypeParagraph
		}

		rec := contracts.ChunkRecord{
			SpaceID:          in.SpaceID,
			SourceProvider:   provider,
			SourceKind:       kind,
			SourceURI:        in.SourceURI,
			SourceRev:        in.SourceRev,
			ChunkIndex:       ch.ChunkIndex,
			ParentChunkIndex: parentIdx,
			BlockType:        blockType,
			HeadingPath:      ch.HeadingPath,
			Content:          ch.Content,
			AnchorMeta:       anchorMap,
			SimpleTerms:      parts.SimpleTerms,
			EnglishTerms:     parts.EnglishTerms,
		}
		if len(in.Embeddings) > 0 && len(in.Embeddings[i]) > 0 {
			rec.Embedding = in.Embeddings[i]
			rec.EmbeddingModel = in.EmbeddingModel
			rec.EmbeddingDim = in.EmbeddingDim
		}
		records = append(records, rec)
	}

	if _, err := ci.ReplaceSourceChunks(ctx, in.SpaceID, provider, in.SourceURI, records); err != nil {
		return fmt.Errorf("refinery: index chunks: %w", err)
	}

	// Automatically trigger asynchronous HNSW partial index creation for any newly seen (model, dim) pair.
	if len(in.Embeddings) > 0 && in.EmbeddingModel != "" && in.EmbeddingDim > 0 {
		r.triggerAsyncHNSWIndex(in.EmbeddingModel, in.EmbeddingDim)
	}
	return nil
}

// HNSWIndexNameForModel returns a deterministic, SQL-safe partial HNSW index identifier
// for a (embeddingModel, embeddingDim) pair.
func HNSWIndexNameForModel(embeddingModel string, embeddingDim int) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(embeddingModel))))
	return fmt.Sprintf("idx_doc_chunks_hnsw_%s_%d", hex.EncodeToString(sum[:6]), embeddingDim)
}

func (r *RefineryService) triggerAsyncHNSWIndex(embeddingModel string, embeddingDim int) {
	if r == nil {
		return
	}
	ci := r.resolveChunkIndex()
	if ci == nil {
		return
	}
	key := fmt.Sprintf("%s:%d", embeddingModel, embeddingDim)
	if _, alreadyTriggered := r.ensuredHNSW.LoadOrStore(key, struct{}{}); alreadyTriggered {
		return
	}
	indexName := HNSWIndexNameForModel(embeddingModel, embeddingDim)
	admission := r.admission
	go func() {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		var leaseFn contracts.MemoryLeaseFunc
		if admission != nil {
			leaseFn = func(lCtx context.Context, _ int64) (func(), error) {
				lease, err := admission.Acquire(lCtx, memory.KindHNSW, 0)
				if err != nil {
					return nil, err
				}
				return lease.Release, nil
			}
		}
		if err := ci.EnsureHNSWIndex(bgCtx, indexName, embeddingModel, embeddingDim, leaseFn); err != nil {
			r.ensuredHNSW.Delete(key)
			slog.Warn("refinery: async EnsureHNSWIndex failed; will retry on next index",
				"index_name", indexName,
				"embedding_model", embeddingModel,
				"embedding_dim", embeddingDim,
				"error", err,
			)
		}
	}()
}

var (
	anchorCommentRe = regexp.MustCompile(`<!--\s*anchor:\s*(.+?)\s*-->`)
)

// ChunkMarkdown performs structure-aware Markdown chunking via Canonical IR v1:
// tracks heading_path, provenance anchors, protects fenced code blocks from mid-fence splits,
// repeats Markdown table header + separator rows on split tables, and populates parent_chunk_index + block_type.
func ChunkMarkdown(markdown, fileID, relPath string, maxRunes int) []DocumentChunk {
	if maxRunes <= 0 {
		maxRunes = defaultChunkMaxRunes
	}
	ir := BuildCanonicalIRFromMarkdown(markdown, IRDocMeta{RelPath: relPath})
	return ChunkCanonicalIR(ir, fileID, relPath, maxRunes)
}

func parseMarkdownHeading(line string) (level int, title string, ok bool) {
	if len(line) < 3 || line[0] != '#' {
		return 0, "", false
	}
	i := 0
	for i < len(line) && i < 6 && line[i] == '#' {
		i++
	}
	if i == 0 || i >= len(line) || line[i] != ' ' {
		return 0, "", false
	}
	title = strings.TrimSpace(line[i+1:])
	if title == "" {
		return 0, "", false
	}
	return i, title, true
}

func isWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func parseAnchorComment(body string, base AnchorMeta) AnchorMeta {
	out := base
	n := len(body)
	for i := 0; i < n; {
		for i < n && (body[i] == ' ' || body[i] == '\t' || body[i] == ',' || body[i] == ';') {
			i++
		}
		if i >= n {
			break
		}
		keyStart := i
		for i < n && body[i] != '=' && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
			i++
		}
		if i >= n || body[i] != '=' {
			for i < n && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
				i++
			}
			continue
		}
		key := body[keyStart:i]
		wordOK := keyStart == 0 || !isWordByte(body[keyStart-1])
		i++ // skip '='
		if i >= n {
			break
		}

		switch key {
		case "sheet":
			if body[i] == '"' {
				i++
				valStart := i
				for i < n && body[i] != '"' {
					i++
				}
				if i < n && i > valStart {
					out.Sheet = body[valStart:i]
					i++
				}
			} else {
				valStart := i
				for i < n && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
					i++
				}
				if i > valStart {
					out.Sheet = strings.Trim(body[valStart:i], `"'`)
				}
			}
		case "page":
			valStart := i
			for i < n && body[i] >= '0' && body[i] <= '9' {
				i++
			}
			if wordOK && i > valStart {
				if v, err := strconv.Atoi(body[valStart:i]); err == nil {
					out.Page = v
				}
			}
		case "slide":
			valStart := i
			for i < n && body[i] >= '0' && body[i] <= '9' {
				i++
			}
			if wordOK && i > valStart {
				if v, err := strconv.Atoi(body[valStart:i]); err == nil {
					out.Slide = v
				}
			}
		case "t":
			valStart := i
			for i < n && ((body[i] >= '0' && body[i] <= '9') || body[i] == ':') {
				i++
			}
			if wordOK && i > valStart {
				out.Time = body[valStart:i]
			}
		case "bbox":
			if body[i] == '[' {
				i++
				valStart := i
				for i < n && body[i] != ']' {
					i++
				}
				if i < n {
					inner := body[valStart:i]
					i++
					bbox := make([]float64, 0, 4)
					for len(inner) > 0 {
						var part string
						if commaIdx := strings.IndexByte(inner, ','); commaIdx >= 0 {
							part = inner[:commaIdx]
							inner = inner[commaIdx+1:]
						} else {
							part = inner
							inner = ""
						}
						if f, err := strconv.ParseFloat(strings.TrimSpace(part), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
							bbox = append(bbox, f)
						}
					}
					if len(bbox) > 0 {
						out.BBox = bbox
					}
				}
			}
		default:
			for i < n && body[i] != ' ' && body[i] != '\t' && body[i] != ',' && body[i] != ';' {
				i++
			}
		}
	}
	return out
}

func splitOversizedBlock(block string, maxRunes int) []string {
	var out []string
	var buf strings.Builder
	bufRunes := 0

	flush := func() {
		if buf.Len() > 0 {
			out = append(out, strings.TrimSpace(buf.String()))
			buf.Reset()
			bufRunes = 0
		}
	}

	rem := block
	for {
		var line string
		var more bool
		if nl := strings.IndexByte(rem, '\n'); nl >= 0 {
			line = rem[:nl]
			rem = rem[nl+1:]
			more = true
		} else {
			line = rem
			rem = ""
		}

		lRunes := utf8.RuneCountInString(line)
		if lRunes > maxRunes {
			flush()
			start := 0
			for start < len(line) {
				pos := start
				cnt := 0
				for pos < len(line) && cnt < maxRunes {
					if line[pos] < utf8.RuneSelf {
						pos++
					} else {
						_, sz := utf8.DecodeRuneInString(line[pos:])
						pos += sz
					}
					cnt++
				}
				out = append(out, line[start:pos])
				start = pos
			}
		} else {
			if bufRunes > 0 && bufRunes+1+lRunes > maxRunes {
				flush()
			}
			if buf.Len() > 0 {
				buf.WriteByte('\n')
				bufRunes++
			}
			buf.WriteString(line)
			bufRunes += lRunes
		}
		if !more {
			break
		}
	}
	flush()
	return out
}

func anchorsEqual(a, b AnchorMeta) bool {
	if a.FileID != b.FileID || a.RelPath != b.RelPath || a.Page != b.Page ||
		a.Sheet != b.Sheet || a.Slide != b.Slide || a.Time != b.Time {
		return false
	}
	if len(a.BBox) != len(b.BBox) {
		return false
	}
	for i := range a.BBox {
		if a.BBox[i] != b.BBox[i] {
			return false
		}
	}
	return true
}

func formatVectorLiteral(vec []float32) (string, error) {
	if len(vec) == 0 {
		return "", fmt.Errorf("%w: empty vector", ErrInvalidInput)
	}
	var sb strings.Builder
	sb.Grow(len(vec)*10 + 2)
	sb.WriteByte('[')
	var numBuf [32]byte
	for i, v := range vec {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return "", fmt.Errorf("%w: non-finite vector component at index %d", ErrInvalidInput, i)
		}
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.Write(strconv.AppendFloat(numBuf[:0], float64(v), 'g', -1, 32))
	}
	sb.WriteByte(']')
	return sb.String(), nil
}
