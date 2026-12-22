package db

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

const (
	// MaxHalfvecDim is pgvector's upper bound for halfvec HNSW indexes.
	MaxHalfvecDim = 4000
	// MaxChunkTokens caps Go-side tokenization per chunk per TECH_STACK.md §2.2A.
	MaxChunkTokens = 2000
)

var (
	ErrInvalidIdentifier     = errors.New("sqlkit: invalid SQL identifier")
	ErrInvalidEmbeddingModel = errors.New("sqlkit: invalid embedding model name")
	ErrInvalidEmbeddingDim   = errors.New("sqlkit: invalid embedding dimension")
	ErrInvalidHNSWParam      = errors.New("sqlkit: invalid HNSW parameter")
	ErrInvalidSearchSpec     = errors.New("sqlkit: invalid search specification")

	// PostgreSQL NAMEDATALEN is 63 bytes; restrict strictly to ASCII identifier syntax.
	identPattern = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)
	// Embedding model names may contain provider prefixes, versions, dots, hyphens, underscores, colons.
	// Single quotes, backslashes, whitespace, semicolons, and comments are strictly forbidden.
	modelPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$`)
)

// ValidateIdentifier enforces a strict PostgreSQL identifier whitelist (max 63 ASCII chars).
func ValidateIdentifier(ident string) error {
	if !identPattern.MatchString(ident) {
		return fmt.Errorf("%w: %q", ErrInvalidIdentifier, ident)
	}
	return nil
}

// QuoteIdentifier validates ident against the strict whitelist and returns a double-quoted identifier.
func QuoteIdentifier(ident string) (string, error) {
	if err := ValidateIdentifier(ident); err != nil {
		return "", err
	}
	return `"` + ident + `"`, nil
}

// ValidateEmbeddingModel checks that model is safe to inline as a SQL string literal
// in partial HNSW index predicates and force_custom_plan queries.
func ValidateEmbeddingModel(model string) error {
	if !modelPattern.MatchString(model) {
		return fmt.Errorf("%w: %q", ErrInvalidEmbeddingModel, model)
	}
	if strings.Contains(model, "--") || strings.Contains(model, "/*") || strings.Contains(model, "*/") {
		return fmt.Errorf("%w: comment sequence not allowed in %q", ErrInvalidEmbeddingModel, model)
	}
	return nil
}

// InlineEmbeddingModelLiteral validates model and returns a safe single-quoted SQL string literal.
// This avoids pgx prepared-statement $N generic plan fallback that silently breaks partial HNSW index matching.
func InlineEmbeddingModelLiteral(model string) (string, error) {
	if err := ValidateEmbeddingModel(model); err != nil {
		return "", err
	}
	return "'" + model + "'", nil
}

// ValidateEmbeddingDim checks that dim is within pgvector halfvec HNSW bounds (1..4000).
func ValidateEmbeddingDim(dim int) error {
	if dim < 1 || dim > MaxHalfvecDim {
		return fmt.Errorf("%w: %d (must be between 1 and %d)", ErrInvalidEmbeddingDim, dim, MaxHalfvecDim)
	}
	return nil
}

// HNSWIndexSpec describes a model- and dimension-isolated partial HNSW index on document_chunks.
type HNSWIndexSpec struct {
	IndexName      string
	TableName      string // Defaults to "document_chunks"
	EmbeddingModel string
	EmbeddingDim   int
	M              int // Defaults to 16
	EfConstruction int // Defaults to 64
}

// BuildHNSWIndexDDL constructs a safe CONCURRENTLY partial HNSW index statement with
// whitelisted identifiers and inlined embedding_model / embedding_dim literals.
func BuildHNSWIndexDDL(spec HNSWIndexSpec) (string, error) {
	if err := ValidateIdentifier(spec.IndexName); err != nil {
		return "", fmt.Errorf("index name: %w", err)
	}
	table := spec.TableName
	if table == "" {
		table = "document_chunks"
	}
	if err := ValidateIdentifier(table); err != nil {
		return "", fmt.Errorf("table name: %w", err)
	}
	modelLit, err := InlineEmbeddingModelLiteral(spec.EmbeddingModel)
	if err != nil {
		return "", err
	}
	if err := ValidateEmbeddingDim(spec.EmbeddingDim); err != nil {
		return "", err
	}
	m := spec.M
	if m == 0 {
		m = 16
	}
	if m < 2 || m > 100 {
		return "", fmt.Errorf("%w: m=%d out of [2,100]", ErrInvalidHNSWParam, m)
	}
	ef := spec.EfConstruction
	if ef == 0 {
		ef = 64
	}
	if ef < 4 || ef > 1000 {
		return "", fmt.Errorf("%w: ef_construction=%d out of [4,1000]", ErrInvalidHNSWParam, ef)
	}

	return fmt.Sprintf(
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON %s USING hnsw ((embedding::halfvec(%d)) halfvec_cosine_ops) WITH (m = %d, ef_construction = %d) WHERE embedding_model = %s AND embedding_dim = %d",
		spec.IndexName,
		table,
		spec.EmbeddingDim,
		m,
		ef,
		modelLit,
		spec.EmbeddingDim,
	), nil
}

// HybridSearchSpec configures the permission-prefixed RRF hybrid search SQL statement.
type HybridSearchSpec struct {
	TableName      string // Defaults to "document_chunks"
	EmbeddingModel string
	EmbeddingDim   int
	CandidateLimit int // Per-branch LIMIT before RRF fusion; defaults to 40
	RRFK           int // RRF smoothing constant; defaults to 60
}

// HybridSearchPreamble returns the transaction-local PostgreSQL 17 settings required
// to guarantee partial HNSW index usage and bounded query latency.
func HybridSearchPreamble(efSearch int) []string {
	if efSearch <= 0 {
		efSearch = 64
	}
	return []string{
		"SET LOCAL statement_timeout = '30s'",
		"SET LOCAL plan_cache_mode = force_custom_plan",
		"SET LOCAL hnsw.iterative_scan = relaxed_order",
		"SET LOCAL hnsw.max_scan_tuples = 20000",
		fmt.Sprintf("SET LOCAL hnsw.ef_search = %d", efSearch),
	}
}

// BuildHybridSearchSQL builds the single-SQL permission-prefixed RRF hybrid search query.
// embedding_model and embedding_dim are strictly validated and inlined as constants so PG17
// matches the partial HNSW index instead of falling back to a sequential scan.
//
// Parameters bound at execution time:
//   - $1: query vector (cast to halfvec(dim))
//   - $2: allowed space UUID array (uuid[])
//   - $3: simple-dictionary query string (CJK 2-grams + code identifier subwords)
//   - $4: final top_k limit
//   - $5: english-dictionary query string (Latin/numeric terms with CJK stripped)
func BuildHybridSearchSQL(spec HybridSearchSpec) (string, error) {
	table := spec.TableName
	if table == "" {
		table = "document_chunks"
	}
	if err := ValidateIdentifier(table); err != nil {
		return "", fmt.Errorf("table name: %w", err)
	}
	modelLit, err := InlineEmbeddingModelLiteral(spec.EmbeddingModel)
	if err != nil {
		return "", err
	}
	if err := ValidateEmbeddingDim(spec.EmbeddingDim); err != nil {
		return "", err
	}
	candLimit := spec.CandidateLimit
	if candLimit == 0 {
		candLimit = 40
	}
	if candLimit < 1 || candLimit > 500 {
		return "", fmt.Errorf("%w: candidate limit %d out of [1,500]", ErrInvalidSearchSpec, candLimit)
	}
	rrfK := spec.RRFK
	if rrfK == 0 {
		rrfK = 60
	}
	if rrfK < 1 || rrfK > 1000 {
		return "", fmt.Errorf("%w: rrf k %d out of [1,1000]", ErrInvalidSearchSpec, rrfK)
	}

	return fmt.Sprintf(`WITH vec_hits AS (
    SELECT id, ROW_NUMBER() OVER () AS vec_rank FROM (
        SELECT id FROM %s
        WHERE embedding_model = %s AND embedding_dim = %d AND space_id = ANY($2::uuid[])
        ORDER BY embedding::halfvec(%d) <=> $1::halfvec(%d)
        LIMIT %d
    ) v
),
lex_q AS (
    SELECT COALESCE(
        NULLIF(plainto_tsquery('simple', $3), ''::tsquery) || NULLIF(plainto_tsquery('english', $5), ''::tsquery),
        NULLIF(plainto_tsquery('simple', $3), ''::tsquery),
        NULLIF(plainto_tsquery('english', $5), ''::tsquery)
    ) AS q
),
lex_hits AS (
    SELECT d.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(d.search_tokens, lex_q.q) DESC) AS lex_rank
    FROM %s d, lex_q
    WHERE lex_q.q IS NOT NULL AND d.space_id = ANY($2::uuid[]) AND d.search_tokens @@ lex_q.q
    LIMIT %d
),
rrf AS (
    SELECT COALESCE(v.id, l.id) AS id,
           COALESCE(1.0 / (%d + v.vec_rank), 0.0) + COALESCE(1.0 / (%d + l.lex_rank), 0.0) AS rrf_score
    FROM vec_hits v FULL OUTER JOIN lex_hits l ON v.id = l.id
)
SELECT c.id, c.space_id, c.source_provider, c.source_kind, c.source_uri, c.source_rev, c.chunk_index, c.heading_path, c.content, c.anchor_meta, r.rrf_score
FROM rrf r JOIN %s c ON c.id = r.id
ORDER BY r.rrf_score DESC LIMIT $4`,
		table, modelLit, spec.EmbeddingDim, spec.EmbeddingDim, spec.EmbeddingDim, candLimit,
		table, candLimit,
		rrfK, rrfK,
		table,
	), nil
}

// SearchQueryParts holds separated query parameters for PG17 dual-track FTS:
//   - SimpleTerms ($3): space-joined CJK 2-grams and split code identifier subwords for plainto_tsquery('simple', $3)
//   - EnglishTerms ($5): space-joined Latin/numeric terms (with CJK stripped) for plainto_tsquery('english', $5)
type SearchQueryParts struct {
	SimpleTerms  string
	EnglishTerms string
}

// IsEmpty reports whether both lexical branches produced no searchable tokens.
func (p SearchQueryParts) IsEmpty() bool {
	return p.SimpleTerms == "" && p.EnglishTerms == ""
}

// SplitSearchQuery separates CJK text (converted into 2-grams for PG 'simple' config)
// from Latin/numeric/identifier text (stripped of CJK for PG 'english' stemming, with
// camelCase/snake_case subwords also emitted into SimpleTerms for exact code matching).
// Both outputs are safe plain-text arguments for plainto_tsquery and capped at MaxChunkTokens.
func SplitSearchQuery(raw string) SearchQueryParts {
	cjkGrams := BuildCJK2Grams(raw)
	latinTokens, identSubwords := extractLatinAndIdentTokens(raw)

	simpleTokens := make([]string, 0, len(cjkGrams)+len(identSubwords))
	simpleSeen := make(map[string]struct{}, len(cjkGrams)+len(identSubwords))
	appendUnique := func(dst *[]string, seen map[string]struct{}, tok string) {
		if tok == "" || len(*dst) >= MaxChunkTokens {
			return
		}
		if _, exists := seen[tok]; exists {
			return
		}
		seen[tok] = struct{}{}
		*dst = append(*dst, tok)
	}

	for _, g := range cjkGrams {
		appendUnique(&simpleTokens, simpleSeen, g)
	}
	for _, sub := range identSubwords {
		appendUnique(&simpleTokens, simpleSeen, sub)
	}

	engTokens := make([]string, 0, len(latinTokens))
	engSeen := make(map[string]struct{}, len(latinTokens))
	for _, tok := range latinTokens {
		appendUnique(&engTokens, engSeen, tok)
	}

	return SearchQueryParts{
		SimpleTerms:  strings.Join(simpleTokens, " "),
		EnglishTerms: strings.Join(engTokens, " "),
	}
}

// BuildCJK2Grams extracts contiguous CJK rune runs from text and produces overlapping 2-grams.
// A single isolated CJK character is preserved as a 1-gram so single-char queries remain searchable.
// Total returned tokens are capped at MaxChunkTokens.
func BuildCJK2Grams(text string) []string {
	var out []string
	var run []rune

	flush := func() {
		if len(run) == 0 {
			return
		}
		if len(run) == 1 {
			if len(out) < MaxChunkTokens {
				out = append(out, string(run))
			}
		} else {
			for i := 0; i < len(run)-1 && len(out) < MaxChunkTokens; i++ {
				out = append(out, string(run[i:i+2]))
			}
		}
		run = run[:0]
	}

	for _, r := range text {
		if isCJKRune(r) {
			run = append(run, r)
		} else {
			flush()
		}
	}
	flush()
	return out
}

// SplitIdentifierTokens splits camelCase, PascalCase, acronyms (HTMLParser -> html, parser),
// snake_case, and kebab-case identifiers into lowercase subwords.
func SplitIdentifierTokens(ident string) []string {
	var parts []string
	// First split by common non-alphanumeric separators.
	segments := strings.FieldsFunc(ident, func(r rune) bool {
		return r == '_' || r == '-' || r == '.' || r == '/' || r == ':'
	})
	for _, seg := range segments {
		if seg == "" {
			continue
		}
		runes := []rune(seg)
		start := 0
		for i := 1; i < len(runes); i++ {
			prev := runes[i-1]
			curr := runes[i]
			var next rune
			if i+1 < len(runes) {
				next = runes[i+1]
			}
			// Boundary cases:
			// 1. lower/digit -> Upper: getUser -> get | User, v2Api -> v2 | Api
			// 2. Acronym -> Title: HTMLParser -> HTML | Parser
			// 3. letter -> digit or digit -> letter: foo123bar -> foo | 123 | bar
			split := false
			if (unicode.IsLower(prev) || unicode.IsDigit(prev)) && unicode.IsUpper(curr) {
				split = true
			} else if unicode.IsUpper(prev) && unicode.IsUpper(curr) && next != 0 && unicode.IsLower(next) {
				split = true
			} else if unicode.IsLetter(prev) && unicode.IsDigit(curr) {
				split = true
			} else if unicode.IsDigit(prev) && unicode.IsLetter(curr) {
				split = true
			}
			if split {
				parts = append(parts, strings.ToLower(string(runes[start:i])))
				start = i
			}
		}
		parts = append(parts, strings.ToLower(string(runes[start:])))
	}
	return parts
}

func extractLatinAndIdentTokens(raw string) (latinTokens []string, identSubwords []string) {
	// Collect contiguous ASCII/Latin identifier-like tokens (letters, digits, _, -).
	var buf []rune
	flush := func() {
		if len(buf) == 0 {
			return
		}
		rawTok := string(buf)
		buf = buf[:0]

		// Trim leading/trailing separators like '-' or '_'.
		trimmed := strings.Trim(rawTok, "_-")
		if trimmed == "" {
			return
		}
		subwords := SplitIdentifierTokens(trimmed)
		if len(subwords) > 1 {
			// Emit split subwords into both simple (exact code matching) and english branches.
			for _, sub := range subwords {
				if sub != "" {
					identSubwords = append(identSubwords, sub)
					latinTokens = append(latinTokens, sub)
				}
			}
			// Also retain lowercase whole token in simple for exact identifier match.
			identSubwords = append(identSubwords, strings.ToLower(trimmed))
		} else if len(subwords) == 1 {
			latinTokens = append(latinTokens, subwords[0])
		}
	}

	for _, r := range raw {
		if isCJKRune(r) {
			flush()
			continue
		}
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			buf = append(buf, r)
		} else {
			flush()
		}
	}
	flush()
	return latinTokens, identSubwords
}

func isCJKRune(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// Builder is a lightweight whitelisted SQL fragment & parameter builder for dynamic queries.
type Builder struct {
	sb   strings.Builder
	args []any
}

// NewBuilder initializes an empty SQL Builder.
func NewBuilder() *Builder {
	return &Builder{}
}

// WriteString appends trusted static SQL syntax.
func (b *Builder) WriteString(s string) *Builder {
	b.sb.WriteString(s)
	return b
}

// WriteIdent validates ident against the strict identifier whitelist and appends it quoted.
func (b *Builder) WriteIdent(ident string) error {
	q, err := QuoteIdentifier(ident)
	if err != nil {
		return err
	}
	b.sb.WriteString(q)
	return nil
}

// WriteArg appends a positional parameter placeholder ($N) and stores val.
func (b *Builder) WriteArg(val any) *Builder {
	b.args = append(b.args, val)
	fmt.Fprintf(&b.sb, "$%d", len(b.args))
	return b
}

// WriteModelLiteral validates and inlines an embedding_model constant literal.
func (b *Builder) WriteModelLiteral(model string) error {
	lit, err := InlineEmbeddingModelLiteral(model)
	if err != nil {
		return err
	}
	b.sb.WriteString(lit)
	return nil
}

// Build returns the finalized SQL string and ordered bound arguments.
func (b *Builder) Build() (string, []any) {
	outArgs := make([]any, len(b.args))
	copy(outArgs, b.args)
	return b.sb.String(), outArgs
}
