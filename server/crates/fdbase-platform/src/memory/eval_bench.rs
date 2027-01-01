//! Bilingual (Chinese/English) memory retrieval regression benchmark (60 cases) and kernel-agnostic
//! Reciprocal Rank Fusion (`rrf_fuse`) for pluggable hybrid lexical + semantic retrieval (zero I/O,
//! zero embedding models, zero vector DB dependencies — Red Line 2).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

/// Category of an offline retrieval evaluation test case.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvalCategory {
    /// 1-2 character Chinese short terms (e.g. 墓碑, 脱敏, 缓存).
    ShortCjk,
    /// Mixed Chinese/English technical phrases (e.g. PG17 单库真源, PromptNonce 冻结).
    MixedCjkEn,
    /// Synonym and paraphrase queries without exact surface overlap.
    SynonymParaphrase,
    /// Queries constrained by a temporal day window (`min_day..=max_day`).
    TemporalFilter,
    /// Out-of-domain queries that must abstain (return empty results).
    NegativeAbstain,
}

impl EvalCategory {
    /// Returns the stable snake_case identifier for reporting.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ShortCjk => "short_cjk",
            Self::MixedCjkEn => "mixed_cjk_en",
            Self::SynonymParaphrase => "synonym_paraphrase",
            Self::TemporalFilter => "temporal_filter",
            Self::NegativeAbstain => "negative_abstain",
        }
    }
}

/// Static memory document in the offline evaluation corpus.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EvalDoc {
    pub id: &'static str,
    pub title: &'static str,
    pub content: &'static str,
    pub topic_path: &'static str,
    /// Logical day index (1..=365) used for deterministic temporal filtering tests.
    pub updated_day: u32,
}

/// Single bilingual retrieval evaluation case.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EvalCase {
    pub id: &'static str,
    pub category: EvalCategory,
    pub query: &'static str,
    pub min_day: Option<u32>,
    pub max_day: Option<u32>,
    /// Expected relevant document IDs; empty slice indicates a negative abstention case.
    pub expected_doc_ids: &'static [&'static str],
}

/// Aggregated offline retrieval evaluation metrics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EvalMetrics {
    pub total_cases: usize,
    pub positive_cases: usize,
    pub negative_cases: usize,
    pub top5_hit_rate: f64,
    pub mrr: f64,
    pub negative_abstention_rate: f64,
    pub per_category_score: BTreeMap<String, f64>,
}

/// Fused ranking output entry returned by [`rrf_fuse`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RrfCandidate {
    pub id: String,
    pub rrf_score: f64,
    pub lexical_rank: Option<usize>,
    pub semantic_rank: Option<usize>,
}

/// Default RRF smoothing constant (`k = 60.0`, Cormack et al.).
pub const DEFAULT_RRF_K: f64 = 60.0;

/// Kernel-agnostic Reciprocal Rank Fusion (RRF) combining a lexical ranking and an external
/// plugin-supplied semantic ranking without embedding or vector-DB dependencies.
///
/// For each document `d`, `score(d) = sum_r 1.0 / (k + rank_r(d))` with 1-based ranks.
/// Non-positive or non-finite `k` safely falls back to [`DEFAULT_RRF_K`].
#[must_use]
pub fn rrf_fuse(
    lexical_ranked: &[String],
    semantic_ranked: &[String],
    k: f64,
) -> Vec<RrfCandidate> {
    let k_eff = if k.is_finite() && k > 0.0 {
        k
    } else {
        DEFAULT_RRF_K
    };

    let mut map: HashMap<&str, (f64, Option<usize>, Option<usize>)> = HashMap::new();

    for (idx, id) in lexical_ranked.iter().enumerate() {
        let rank = idx + 1;
        let entry = map.entry(id.as_str()).or_insert((0.0, None, None));
        if entry.1.is_none() {
            entry.0 += 1.0 / (k_eff + rank as f64);
            entry.1 = Some(rank);
        }
    }

    for (idx, id) in semantic_ranked.iter().enumerate() {
        let rank = idx + 1;
        let entry = map.entry(id.as_str()).or_insert((0.0, None, None));
        if entry.2.is_none() {
            entry.0 += 1.0 / (k_eff + rank as f64);
            entry.2 = Some(rank);
        }
    }

    let mut fused: Vec<RrfCandidate> = map
        .into_iter()
        .map(
            |(id, (rrf_score, lexical_rank, semantic_rank))| RrfCandidate {
                id: id.to_string(),
                rrf_score,
                lexical_rank,
                semantic_rank,
            },
        )
        .collect();

    fused.sort_by(|a, b| {
        b.rrf_score
            .total_cmp(&a.rrf_score)
            .then_with(|| a.id.cmp(&b.id))
    });
    fused
}

/// Returns the built-in bilingual evaluation corpus (24 curated documents).
#[must_use]
pub fn builtin_eval_corpus() -> &'static [EvalDoc] {
    EVAL_CORPUS
}

/// Returns the built-in 60-case bilingual retrieval regression benchmark suite.
#[must_use]
pub fn builtin_eval_cases() -> &'static [EvalCase] {
    EVAL_CASES
}

/// Evaluates an arbitrary retrieval function against `cases` and computes Top-5 hit rate,
/// Mean Reciprocal Rank (MRR), negative abstention rate, and per-category scores.
#[must_use]
pub fn evaluate_retrieval<F>(cases: &[EvalCase], retriever: F) -> EvalMetrics
where
    F: Fn(&EvalCase) -> Vec<String>,
{
    let mut positive_cases = 0usize;
    let mut negative_cases = 0usize;
    let mut top5_hits = 0usize;
    let mut mrr_sum = 0.0f64;
    let mut neg_abstained = 0usize;

    let mut cat_totals: BTreeMap<EvalCategory, (usize, usize)> = BTreeMap::new();

    for case in cases {
        let results = retriever(case);
        let entry = cat_totals.entry(case.category).or_insert((0, 0));
        entry.1 += 1;

        if case.expected_doc_ids.is_empty() {
            negative_cases += 1;
            if results.is_empty() {
                neg_abstained += 1;
                entry.0 += 1;
            }
        } else {
            positive_cases += 1;
            let expected: HashSet<&str> = case.expected_doc_ids.iter().copied().collect();
            let first_rank = results
                .iter()
                .position(|id| expected.contains(id.as_str()))
                .map(|idx| idx + 1);

            if let Some(rank) = first_rank {
                mrr_sum += 1.0 / rank as f64;
                if rank <= 5 {
                    top5_hits += 1;
                    entry.0 += 1;
                }
            }
        }
    }

    let top5_hit_rate = if positive_cases == 0 {
        0.0
    } else {
        top5_hits as f64 / positive_cases as f64
    };
    let mrr = if positive_cases == 0 {
        0.0
    } else {
        mrr_sum / positive_cases as f64
    };
    let negative_abstention_rate = if negative_cases == 0 {
        1.0
    } else {
        neg_abstained as f64 / negative_cases as f64
    };

    let per_category_score = cat_totals
        .into_iter()
        .map(|(cat, (ok, total))| {
            let ratio = if total == 0 {
                0.0
            } else {
                ok as f64 / total as f64
            };
            (cat.as_str().to_string(), ratio)
        })
        .collect();

    EvalMetrics {
        total_cases: cases.len(),
        positive_cases,
        negative_cases,
        top5_hit_rate,
        mrr,
        negative_abstention_rate,
        per_category_score,
    }
}

/// Deterministic offline bilingual lexical retriever (CJK unigram/bigram + ASCII word matching +
/// lightweight synonym expansion + temporal filter + abstention threshold).
#[must_use]
pub fn default_lexical_retrieve(corpus: &[EvalDoc], case: &EvalCase, top_k: usize) -> Vec<String> {
    let query_tokens = extract_query_tokens(case.query);
    if query_tokens.is_empty() || top_k == 0 {
        return Vec::new();
    }

    let mut scored: Vec<(&str, f64)> = Vec::new();

    for doc in corpus {
        if let Some(min_d) = case.min_day {
            if doc.updated_day < min_d {
                continue;
            }
        }
        if let Some(max_d) = case.max_day {
            if doc.updated_day > max_d {
                continue;
            }
        }

        let title_lower = doc.title.to_lowercase();
        let body_lower = doc.content.to_lowercase();
        let topic_lower = doc.topic_path.to_lowercase();

        let mut score = 0.0f64;
        let mut matched_terms = 0usize;

        for token in &query_tokens {
            let weight = if token.chars().count() >= 2 { 2.0 } else { 0.8 };
            let in_title = title_lower.contains(token.as_str());
            let in_topic = topic_lower.contains(token.as_str());
            let in_body = body_lower.contains(token.as_str());

            if in_title || in_topic || in_body {
                matched_terms += 1;
                if in_title {
                    score += weight * 2.2;
                }
                if in_topic {
                    score += weight * 1.4;
                }
                if in_body {
                    score += weight * 1.0;
                }
            }
        }

        // Abstention guard: require meaningful overlap so out-of-domain queries return empty.
        let min_score = if query_tokens.len() <= 2 { 1.6 } else { 2.8 };
        if matched_terms > 0 && score >= min_score {
            scored.push((doc.id, score));
        }
    }

    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    scored
        .into_iter()
        .take(top_k)
        .map(|(id, _)| id.to_string())
        .collect()
}

fn extract_query_tokens(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // 1. ASCII alphanumeric words (length >= 2)
    let mut cur = String::new();
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            cur.push(ch);
        } else {
            push_if_new(&mut tokens, &mut seen, &cur);
            cur.clear();
        }
    }
    push_if_new(&mut tokens, &mut seen, &cur);

    // 2. CJK bigrams (and single CJK char if query has only 1 CJK char)
    let cjk_chars: Vec<char> = lower.chars().filter(|&c| is_cjk_ideograph(c)).collect();
    if cjk_chars.len() == 1 {
        let s: String = cjk_chars.iter().collect();
        push_if_new(&mut tokens, &mut seen, &s);
    } else if cjk_chars.len() >= 2 {
        for win in cjk_chars.windows(2) {
            let bigram: String = win.iter().collect();
            if !is_cjk_stop_bigram(&bigram) {
                push_if_new(&mut tokens, &mut seen, &bigram);
            }
        }
    }

    // 3. Domain bilingual synonym expansion (pure static table, zero embeddings)
    let expanded: Vec<String> = tokens
        .iter()
        .flat_map(|t| synonym_expansions(t).iter().copied())
        .map(str::to_string)
        .collect();
    for syn in expanded {
        push_if_new(&mut tokens, &mut seen, &syn);
    }

    tokens
}

fn push_if_new(tokens: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    if trimmed.is_ascii() && (trimmed.len() < 2 || is_ascii_stopword(trimmed)) {
        return;
    }
    if seen.insert(trimmed.to_string()) {
        tokens.push(trimmed.to_string());
    }
}

fn is_cjk_ideograph(ch: char) -> bool {
    matches!(u32::from(ch), 0x4E00..=0x9FFF | 0x3400..=0x4DBF)
}

fn is_ascii_stopword(w: &str) -> bool {
    matches!(
        w,
        "the"
            | "and"
            | "for"
            | "with"
            | "how"
            | "what"
            | "when"
            | "where"
            | "are"
            | "was"
            | "did"
            | "can"
            | "our"
            | "from"
            | "into"
            | "that"
            | "this"
            | "about"
            | "does"
    )
}

fn is_cjk_stop_bigram(b: &str) -> bool {
    matches!(
        b,
        "如何" | "什么" | "怎么" | "我们" | "可以" | "是否" | "需要" | "关于" | "进行" | "支持"
    )
}

fn synonym_expansions(token: &str) -> &'static [&'static str] {
    match token {
        "墓碑" | "防复活" | "tombstone" => &["墓碑", "tombstone", "防复活"],
        "脱敏" | "秘钥" | "密钥" | "redact" | "secret" => {
            &["脱敏", "密钥", "redact", "secrets"]
        }
        "缓存" | "cache" | "ttl" => &["缓存", "cache", "prompt"],
        "熔断" | "防抖" | "loopguard" => &["熔断", "loopguard", "handoff"],
        "乐观" | "并发" | "cas" | "409" => &["乐观锁", "cas", "expected_rev", "409"],
        "热层" | "冷层" | "迁冷" | "moveout" => &["热层", "冷层", "hot_index", "cold_note"],
        "审批" | "hitl" | "合规" => &["hitl", "审批", "合规", "enterprise"],
        "溯源" | "深链" | "source_uri" => &["溯源", "fdb://", "source_uri"],
        "撤销" | "回滚" | "undo" => &["撤销", "undo", "回滚"],
        "遗忘" | "gdpr" | "rtbf" => &["遗忘", "proof", "审计"],
        "投影" | "obsidian" | "gitkb" => &["obsidian", "投影", "gitkb"],
        "插件" | "隔离" | "cross" => &["插件", "no-cross-mod-dep", "隔离"],
        "向量" | "语义" | "rrf" => &["rrf", "向量", "混合检索"],
        "注入" | "红队" | "xss" | "spoof" => &["注入", "红队", "零宽", "markdown"],
        "偏好" | "opt-in" | "跨空间" => &["偏好", "opt-in", "preference"],
        "单源" | "真源" | "pg17" | "postgres" => &["pg17", "单库真源", "postgres"],
        "会议" | "纪要" | "audio" => &["会议", "纪要", "meetings"],
        "指标" | "北极星" | "metrics" => &["北极星", "指标", "metrics"],
        _ => &[],
    }
}

use super::eval_bench_data::{EVAL_CASES, EVAL_CORPUS};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn benchmark_suite_has_at_least_55_cases_and_beats_baseline_thresholds() {
        let corpus = builtin_eval_corpus();
        let cases = builtin_eval_cases();
        assert!(
            cases.len() >= 55,
            "expected >= 55 eval cases, got {}",
            cases.len()
        );

        let metrics = evaluate_retrieval(cases, |case| default_lexical_retrieve(corpus, case, 5));

        assert!(
            metrics.top5_hit_rate >= 0.90,
            "top5_hit_rate too low: {:.3} (per_category={:?})",
            metrics.top5_hit_rate,
            metrics.per_category_score
        );
        assert!(
            metrics.mrr >= 0.80,
            "mrr too low: {:.3} (per_category={:?})",
            metrics.mrr,
            metrics.per_category_score
        );
        assert!(
            metrics.negative_abstention_rate >= 0.95,
            "negative_abstention_rate too low: {:.3}",
            metrics.negative_abstention_rate
        );
    }

    #[test]
    fn rrf_fuse_boosts_consensus_candidates_and_handles_invalid_k() {
        let lexical = vec![
            "doc-a".to_string(),
            "doc-b".to_string(),
            "doc-c".to_string(),
        ];
        let semantic = vec![
            "doc-b".to_string(),
            "doc-d".to_string(),
            "doc-a".to_string(),
        ];

        let fused = rrf_fuse(&lexical, &semantic, 60.0);
        assert_eq!(fused.len(), 4);
        // doc-a: 1/61 + 1/63; doc-b: 1/62 + 1/61 -> doc-b ranks #1!
        assert_eq!(fused[0].id, "doc-b");
        assert_eq!(fused[0].lexical_rank, Some(2));
        assert_eq!(fused[0].semantic_rank, Some(1));
        assert_eq!(fused[1].id, "doc-a");

        // Invalid k falls back to DEFAULT_RRF_K = 60.0 cleanly.
        let fused_fallback = rrf_fuse(&lexical, &semantic, -5.0);
        assert_eq!(fused_fallback[0].id, fused[0].id);
        assert!((fused_fallback[0].rrf_score - fused[0].rrf_score).abs() < 1e-12);
    }
}
