//! Deterministic local multilingual embedding engine, `EmbeddingProvider` trait,
//! cosine similarity, vector validation/normalization, and Reciprocal Rank Fusion (RRF).

use std::collections::HashMap;

use fdbase_proto::{AppError, RagChunkId};

/// Default embedding vector dimensionality for the built-in local n-gram embedder.
pub const DEFAULT_EMBEDDING_DIM: usize = 128;
/// Default model name for the built-in local n-gram embedder.
pub const DEFAULT_EMBEDDING_MODEL: &str = "local-ngram-128";
/// Maximum allowed dimensionality for caller-supplied custom vectors (anti-OOM guard).
pub const MAX_CUSTOM_EMBEDDING_DIM: usize = 4096;
/// Standard smoothing constant `k` for Reciprocal Rank Fusion (RRF).
pub const RRF_K: f64 = 60.0;

const FNV1A_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A_PRIME: u64 = 0x0100_0000_01b3;

/// Pluggable text-to-vector embedding provider interface.
pub trait EmbeddingProvider: Send + Sync {
    /// Canonical model identifier recorded alongside indexed chunks.
    fn model_name(&self) -> &str;
    /// Output embedding vector length.
    fn dimension(&self) -> usize;
    /// Computes an L2-normalized embedding vector for `text`.
    fn embed(&self, text: &str) -> Result<Vec<f32>, AppError>;
}

/// Deterministic, zero-network multilingual feature-hashing embedder.
///
/// Extracts lowercase Latin/alphanumeric words, character 3-grams, and CJK character
/// unigrams & bigrams into a signed feature-hashed vector and L2-normalizes the output.
#[derive(Debug, Clone)]
pub struct LocalNgramEmbedder {
    dim: usize,
    model: String,
}

impl Default for LocalNgramEmbedder {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalNgramEmbedder {
    /// Creates a [`LocalNgramEmbedder`] with [`DEFAULT_EMBEDDING_DIM`] (`128`) dimensions.
    #[must_use]
    pub fn new() -> Self {
        Self {
            dim: DEFAULT_EMBEDDING_DIM,
            model: DEFAULT_EMBEDDING_MODEL.to_string(),
        }
    }

    /// Creates a [`LocalNgramEmbedder`] with a custom dimensionality (`1..=4096`).
    pub fn with_dimension(dim: usize) -> Result<Self, AppError> {
        if dim == 0 || dim > MAX_CUSTOM_EMBEDDING_DIM {
            return Err(AppError::BadRequest(format!(
                "embedding dimension must be between 1 and {MAX_CUSTOM_EMBEDDING_DIM}, got {dim}"
            )));
        }
        Ok(Self {
            dim,
            model: format!("local-ngram-{dim}"),
        })
    }
}

impl EmbeddingProvider for LocalNgramEmbedder {
    fn model_name(&self) -> &str {
        &self.model
    }

    fn dimension(&self) -> usize {
        self.dim
    }

    fn embed(&self, text: &str) -> Result<Vec<f32>, AppError> {
        let mut accum = vec![0.0_f64; self.dim];
        let mut latin_buf = String::new();
        let mut cjk_buf: Vec<char> = Vec::new();

        for ch in text.chars() {
            if is_cjk_char(ch) {
                flush_latin_token(&mut latin_buf, &mut accum);
                cjk_buf.push(ch);
            } else if ch.is_alphanumeric() {
                flush_cjk_run(&mut cjk_buf, &mut accum);
                for lower in ch.to_lowercase() {
                    latin_buf.push(lower);
                }
            } else {
                flush_latin_token(&mut latin_buf, &mut accum);
                flush_cjk_run(&mut cjk_buf, &mut accum);
            }
        }
        flush_latin_token(&mut latin_buf, &mut accum);
        flush_cjk_run(&mut cjk_buf, &mut accum);

        Ok(l2_normalize_f64_to_f32(&accum))
    }
}

/// Validates a caller-supplied embedding vector (non-empty, bounded dim, finite values)
/// and returns its L2-normalized copy.
pub fn validate_and_normalize_vector(raw: &[f32]) -> Result<Vec<f32>, AppError> {
    if raw.is_empty() {
        return Err(AppError::BadRequest(
            "embedding vector must not be empty".into(),
        ));
    }
    if raw.len() > MAX_CUSTOM_EMBEDDING_DIM {
        return Err(AppError::BadRequest(format!(
            "embedding vector dimension {} exceeds maximum {MAX_CUSTOM_EMBEDDING_DIM}",
            raw.len()
        )));
    }

    let mut norm_sq = 0.0_f64;
    for &v in raw {
        if !v.is_finite() {
            return Err(AppError::BadRequest(
                "embedding vector contains non-finite value (NaN or Infinity)".into(),
            ));
        }
        let vf = f64::from(v);
        norm_sq += vf * vf;
    }

    if norm_sq <= 0.0 {
        return Ok(vec![0.0_f32; raw.len()]);
    }

    let inv_norm = 1.0_f64 / norm_sq.sqrt();
    let mut normalized = Vec::with_capacity(raw.len());
    for &v in raw {
        // reason: normalized embedding component lies within [-1.0, 1.0], f32 precision is exact for storage
        #[allow(clippy::cast_possible_truncation)]
        normalized.push((f64::from(v) * inv_norm) as f32);
    }
    Ok(normalized)
}

/// Computes cosine similarity between two vectors, returning `0.0` safely on empty vectors,
/// dimension mismatch, non-finite inputs, or zero-norm vectors (never `NaN`).
#[must_use]
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }

    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;

    for (&x, &y) in a.iter().zip(b.iter()) {
        if !x.is_finite() || !y.is_finite() {
            return 0.0;
        }
        let xf = f64::from(x);
        let yf = f64::from(y);
        dot += xf * yf;
        norm_a += xf * xf;
        norm_b += yf * yf;
    }

    let denom = norm_a.sqrt() * norm_b.sqrt();
    if !denom.is_finite() || denom <= 0.0 {
        return 0.0;
    }
    (dot / denom).clamp(-1.0, 1.0)
}

/// Fuses lexical and vector rank lists using Reciprocal Rank Fusion:
/// `score(d) = 1 / (k + rank_lex) + 1 / (k + rank_vec)`.
///
/// Input slices are assumed to be ordered from highest to lowest relevance (1-based ranks).
/// Output is sorted descending by fused score with deterministic UUID tie-breaking.
#[must_use]
pub fn rrf_fuse(
    lexical_ranks: &[(RagChunkId, f64)],
    vector_ranks: &[(RagChunkId, f64)],
    k: f64,
) -> Vec<(RagChunkId, f64)> {
    let eff_k = if k.is_finite() && k > 0.0 { k } else { RRF_K };
    let mut fused: HashMap<RagChunkId, f64> =
        HashMap::with_capacity(lexical_ranks.len() + vector_ranks.len());

    let mut seen_lex: HashMap<RagChunkId, usize> = HashMap::with_capacity(lexical_ranks.len());
    for (idx, (chunk_id, _)) in lexical_ranks.iter().enumerate() {
        if seen_lex.contains_key(chunk_id) {
            continue;
        }
        seen_lex.insert(*chunk_id, idx + 1);
        // reason: candidate rank index is bounded by SQL LIMIT (<= 500), well within f64 exact integer range
        #[allow(clippy::cast_precision_loss)]
        let rank = (idx + 1) as f64;
        *fused.entry(*chunk_id).or_insert(0.0) += 1.0 / (eff_k + rank);
    }

    let mut seen_vec: HashMap<RagChunkId, usize> = HashMap::with_capacity(vector_ranks.len());
    for (idx, (chunk_id, _)) in vector_ranks.iter().enumerate() {
        if seen_vec.contains_key(chunk_id) {
            continue;
        }
        seen_vec.insert(*chunk_id, idx + 1);
        // reason: candidate rank index is bounded by SQL LIMIT (<= 500), well within f64 exact integer range
        #[allow(clippy::cast_precision_loss)]
        let rank = (idx + 1) as f64;
        *fused.entry(*chunk_id).or_insert(0.0) += 1.0 / (eff_k + rank);
    }

    let mut results: Vec<(RagChunkId, f64)> = fused.into_iter().collect();
    results.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| a.0.as_uuid().cmp(&b.0.as_uuid()))
    });
    results
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{3040}'..='\u{30FF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{F900}'..='\u{FAFF}'
    )
}

fn flush_latin_token(buf: &mut String, accum: &mut [f64]) {
    if buf.is_empty() {
        return;
    }
    if buf.chars().count() >= 2 {
        add_feature(accum, b"w:", buf.as_bytes(), 2.0);
    } else {
        add_feature(accum, b"w:", buf.as_bytes(), 0.75);
    }

    let chars: Vec<char> = buf.chars().collect();
    if chars.len() >= 3 {
        let mut tri = String::with_capacity(12);
        for window in chars.windows(3) {
            tri.clear();
            for &c in window {
                tri.push(c);
            }
            add_feature(accum, b"g3:", tri.as_bytes(), 1.0);
        }
    }
    buf.clear();
}

fn flush_cjk_run(run: &mut Vec<char>, accum: &mut [f64]) {
    if run.is_empty() {
        return;
    }
    let mut tmp = String::with_capacity(8);
    for &ch in run.iter() {
        tmp.clear();
        tmp.push(ch);
        add_feature(accum, b"c1:", tmp.as_bytes(), 1.5);
    }
    for pair in run.windows(2) {
        tmp.clear();
        tmp.push(pair[0]);
        tmp.push(pair[1]);
        add_feature(accum, b"c2:", tmp.as_bytes(), 2.5);
    }
    run.clear();
}

fn add_feature(accum: &mut [f64], prefix: &[u8], payload: &[u8], weight: f64) {
    let dim = accum.len();
    if dim == 0 {
        return;
    }
    let hash = fnv1a_64(prefix, payload);
    // reason: feature hashing bucket only needs low bits modulo small embedding dimension
    #[allow(clippy::cast_possible_truncation)]
    let bucket = (hash as usize) % dim;
    let sign = if (hash >> 63) == 0 { 1.0 } else { -1.0 };
    accum[bucket] += sign * weight;
}

fn fnv1a_64(prefix: &[u8], payload: &[u8]) -> u64 {
    let mut hash = FNV1A_OFFSET_BASIS;
    for &b in prefix.iter().chain(payload.iter()) {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(FNV1A_PRIME);
    }
    hash
}

fn l2_normalize_f64_to_f32(accum: &[f64]) -> Vec<f32> {
    let norm_sq: f64 = accum.iter().map(|v| v * v).sum();
    if norm_sq <= 0.0 || !norm_sq.is_finite() {
        return vec![0.0_f32; accum.len()];
    }
    let inv = 1.0_f64 / norm_sq.sqrt();
    accum
        .iter()
        .map(|&v| {
            // reason: unit-normalized vector element lies within [-1.0, 1.0], narrowing to f32 is intentional
            #[allow(clippy::cast_possible_truncation)]
            let f = (v * inv) as f32;
            f
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::*;

    #[test]
    fn deterministic_cjk_and_english_embeddings_rank_related_texts_higher()
    -> Result<(), Box<dyn std::error::Error>> {
        let embedder = LocalNgramEmbedder::new();
        assert_eq!(embedder.dimension(), DEFAULT_EMBEDDING_DIM);
        assert_eq!(embedder.model_name(), DEFAULT_EMBEDDING_MODEL);

        let v1 = embedder.embed("PostgreSQL 17 hybrid semantic retrieval 向量检索与全文融合")?;
        let v1_repeat =
            embedder.embed("PostgreSQL 17 hybrid semantic retrieval 向量检索与全文融合")?;
        assert_eq!(v1, v1_repeat, "embeddings must be strictly deterministic");

        let norm: f64 = v1
            .iter()
            .map(|&x| f64::from(x) * f64::from(x))
            .sum::<f64>()
            .sqrt();
        assert!((norm - 1.0).abs() < 1e-4, "expected unit norm, got {norm}");

        let related = embedder.embed("PostgreSQL semantic retrieval 向量检索融合引擎")?;
        let unrelated = embedder.embed("baking sourdough banana bread recipe in oven")?;

        let sim_related = cosine_similarity(&v1, &related);
        let sim_unrelated = cosine_similarity(&v1, &unrelated);
        assert!(
            sim_related > sim_unrelated + 0.25,
            "related similarity ({sim_related}) should significantly exceed unrelated ({sim_unrelated})"
        );

        let empty_vec = embedder.embed("   \n\t  ")?;
        assert_eq!(empty_vec.len(), DEFAULT_EMBEDDING_DIM);
        assert!(empty_vec.iter().all(|&x| x == 0.0));
        Ok(())
    }

    #[test]
    fn validate_and_normalize_rejects_nan_inf_and_empty() -> Result<(), Box<dyn std::error::Error>>
    {
        assert!(matches!(
            validate_and_normalize_vector(&[]),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_and_normalize_vector(&[1.0, f32::NAN, 0.0]),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_and_normalize_vector(&[1.0, f32::INFINITY]),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_and_normalize_vector(&[f32::NEG_INFINITY, 0.5]),
            Err(AppError::BadRequest(_))
        ));

        let normed = validate_and_normalize_vector(&[3.0, 4.0])?;
        assert!((normed[0] - 0.6).abs() < 1e-5);
        assert!((normed[1] - 0.8).abs() < 1e-5);
        Ok(())
    }

    #[test]
    fn cosine_similarity_is_safe_on_mismatch_and_zero_vectors() {
        assert_eq!(cosine_similarity(&[1.0, 0.0], &[1.0]), 0.0);
        assert_eq!(cosine_similarity(&[0.0, 0.0], &[1.0, 0.0]), 0.0);
        assert_eq!(cosine_similarity(&[f32::NAN, 1.0], &[1.0, 1.0]), 0.0);
        assert!((cosine_similarity(&[1.0, 0.0], &[1.0, 0.0]) - 1.0).abs() < 1e-9);
    }

    #[test]
    fn rrf_fuse_combines_rankings_and_breaks_ties_deterministically() {
        let a = RagChunkId::from_uuid(Uuid::from_u128(1));
        let b = RagChunkId::from_uuid(Uuid::from_u128(2));
        let c = RagChunkId::from_uuid(Uuid::from_u128(3));

        // b is rank 2 in lexical and rank 1 in vector -> highest combined RRF
        let lexical = vec![(a, 1.0), (b, 0.8)];
        let vector = vec![(b, 0.95), (c, 0.7)];
        let fused = rrf_fuse(&lexical, &vector, RRF_K);

        assert_eq!(fused.len(), 3);
        assert_eq!(fused[0].0, b);
        let expected_b = 1.0 / (RRF_K + 2.0) + 1.0 / (RRF_K + 1.0);
        assert!((fused[0].1 - expected_b).abs() < 1e-12);
        // a (rank 1 in lex) > c (rank 2 in vec)
        assert_eq!(fused[1].0, a);
        assert_eq!(fused[2].0, c);

        // Deterministic tie-breaking: a (uuid 1) and c (uuid 3) both rank 1 in one list only
        let tied = rrf_fuse(&[(c, 1.0)], &[(a, 1.0)], RRF_K);
        assert_eq!(tied[0].0, a);
        assert_eq!(tied[1].0, c);
    }
}
