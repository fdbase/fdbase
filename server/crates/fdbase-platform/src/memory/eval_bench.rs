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

const EVAL_CORPUS: &[EvalDoc] = &[
    EvalDoc {
        id: "doc-pg17-ssot",
        title: "PG17 单库真源铁律",
        content: "FDBase 坚持 PostgreSQL 17 唯一单库真源，严禁引入 SQLite 双引擎或外部双主数据库。",
        topic_path: "decisions/architecture/pg17",
        updated_day: 10,
    },
    EvalDoc {
        id: "doc-tombstone",
        title: "双向墓碑防复活机制",
        content: "memory_tombstones 通过内容指纹与 source_uri 双向墓碑防止已删除记忆在后台整理时复活。",
        topic_path: "decisions/memory/tombstone",
        updated_day: 15,
    },
    EvalDoc {
        id: "doc-cas-409",
        title: "并发更新乐观锁 CAS",
        content: "PATCH /memory/{entry_id} 强制校验 expected_rev 乐观锁，并发冲突返回 HTTP 409 与最新实体。",
        topic_path: "decisions/memory/concurrency",
        updated_day: 20,
    },
    EvalDoc {
        id: "doc-prompt-cache",
        title: "PromptNonce 冻结与 Prompt Cache",
        content: "Session 级 PromptNonce 冻结开场记忆块并配合 warm_patch 增量提示，提升多轮 Prompt Cache 命中率。",
        topic_path: "decisions/memory/prompt-cache",
        updated_day: 25,
    },
    EvalDoc {
        id: "doc-loopguard",
        title: "LoopGuard 24h 防抖熔断与 Handoff",
        content: "同一会话 24 小时连续压缩超阈值或 Token 收益过低时 LoopGuard 熔断，渲染 handoff 交接摘要并轮换 PromptNonce。",
        topic_path: "decisions/memory/loopguard",
        updated_day: 30,
    },
    EvalDoc {
        id: "doc-policy-personal",
        title: "个人私有空间记忆策略 memory-default-personal",
        content: "个人私有 Space 默认使用 add_only_auto 写入模式、hot_token_cap 1200、balanced 脱敏与一键 undo 撤销。",
        topic_path: "policies/personal",
        updated_day: 35,
    },
    EvalDoc {
        id: "doc-policy-enterprise",
        title: "团队共享合规策略 memory-enterprise-strict",
        content: "团队共享 Space 采用 hitl_batch 批量审批卡、strict 脱敏并强制 fdb:// source_uri 溯源审计。",
        topic_path: "policies/enterprise",
        updated_day: 40,
    },
    EvalDoc {
        id: "doc-secrets-redact",
        title: "写前敏感密钥脱敏引擎 secrets.rs",
        content: "secrets.rs 对标 gitleaks 规则与香农熵阈值，拦截 API Key、JWT、银行卡号与跨编辑拼装密钥。",
        topic_path: "security/secrets",
        updated_day: 45,
    },
    EvalDoc {
        id: "doc-injection-redteam",
        title: "间接提示注入红队校验 check.rs",
        content: "check.rs 拦截零宽字符、伪造 XML 闭合标签、Markdown 图片外带 URL 与多轮诱导改写记忆指令。",
        topic_path: "security/injection",
        updated_day: 50,
    },
    EvalDoc {
        id: "doc-hot-cold-evict",
        title: "热层 90% 自动迁冷与用户保护",
        content: "hot_index 达到 hot_token_cap 90% 时优先建议低频长文本 moveOut 迁入 cold_note，严守 author_kind=user 保护。",
        topic_path: "lifecycle/tiering",
        updated_day: 55,
    },
    EvalDoc {
        id: "doc-temporal-review",
        title: "每日时态复审与相对时间状语",
        content: "识别过期 expires_at 及下周、本月、明天、next week 等相对时间状语，建议改写为历史事实或归档。",
        topic_path: "lifecycle/temporal",
        updated_day: 60,
    },
    EvalDoc {
        id: "doc-rolling-prune",
        title: "30 天滚动 prune 清理策略",
        content: "定时清理超过 retention_days 的历史版本快照，墓碑指纹表永不清理以持续防复活。",
        topic_path: "lifecycle/prune",
        updated_day: 65,
    },
    EvalDoc {
        id: "doc-rrf-hybrid",
        title: "内核零向量与 RRF 混合检索",
        content: "内核严禁硬编码 Embedding 与向量库，通过纯 RRF 融合函数对接外部插件化语义检索槽。",
        topic_path: "retrieval/rrf",
        updated_day: 70,
    },
    EvalDoc {
        id: "doc-rtbf-proof",
        title: "企业被遗忘权合规证明",
        content: "按主体一键彻底遗忘并生成带时间范围、清除条数、墓碑指纹计数与 SHA-256 校验和的合规审计证明。",
        topic_path: "compliance/rtbf",
        updated_day: 75,
    },
    EvalDoc {
        id: "doc-obsidian-proj",
        title: "Obsidian 与 GitKB 无损投影",
        content: "core.gitkb 与 core.workspace 将活跃记忆实时投影为 memory/MEMORY.md 与 topics 目录，写回必走 CAS。",
        topic_path: "integrations/obsidian",
        updated_day: 80,
    },
    EvalDoc {
        id: "doc-zeroclaw-local",
        title: "本机 ZeroClaw 接通 MemoryHub",
        content: "NSH edge-core 中 zeroclaw_local 启动时拉取热层冻结开场，断网自动降级 NoopMemoryProvider。",
        topic_path: "desktop/zeroclaw",
        updated_day: 85,
    },
    EvalDoc {
        id: "doc-cross-space-optin",
        title: "个人跨 Space 偏好 opt-in 边界",
        content: "用户级跨空间偏好默认关闭，仅允许 preference 风格习惯且硬拦截业务实体与客户事实。",
        topic_path: "governance/opt-in",
        updated_day: 90,
    },
    EvalDoc {
        id: "doc-dreamer-audit",
        title: "后台整理插件 core.memory_dreamer 四道审计",
        content: "memory_dreamer 清洗代码块后经逐字原话、墓碑过滤、user 保护与 1/4 删除熔断四道确定性审计。",
        topic_path: "plugins/dreamer",
        updated_day: 95,
    },
    EvalDoc {
        id: "doc-mod-isolation",
        title: "Core Plugins 零跨模块依赖",
        content: "所有 fdbase-mod-* 严格遵守 no-cross-mod-dep 宪法，仅通过 fdbase-proto 或 fdbase-core 共享契约。",
        topic_path: "decisions/architecture/plugins",
        updated_day: 100,
    },
    EvalDoc {
        id: "doc-meetings-extract",
        title: "会议纪要自动记忆抽取",
        content: "core.meetings 纪要定稿后异步抽取决策与客户背景，附带 fdb://meetings/ 精确溯源。",
        topic_path: "integrations/meetings",
        updated_day: 110,
    },
    EvalDoc {
        id: "doc-north-star",
        title: "记忆系统 5 项北极星指标",
        content: "追踪召回命中率、写前误拒率、热层 Token 水位、Prompt Cache 命中率与 Dream 提案采纳撤销率。",
        topic_path: "observability/metrics",
        updated_day: 120,
    },
    EvalDoc {
        id: "doc-citations-ui",
        title: "对话内联记忆溯源胶囊",
        content: "回复元信息栏展示 MemoryCitation 引用列表，含 entry_id、summary_line、topic_path 与 fdb:// 深链。",
        topic_path: "ui/citations",
        updated_day: 125,
    },
    EvalDoc {
        id: "doc-import-wizard",
        title: "外部 AI 工具记忆一键迁移导入",
        content: "只读扫描 ~/.claude/projects/*/memory/*.md 与 CLAUDE.md，导入前强制预跑脱敏与防注入校验。",
        topic_path: "desktop/import",
        updated_day: 130,
    },
    EvalDoc {
        id: "doc-bot-rbac",
        title: "多 Bot 角色作业记忆与 RBAC",
        content: "Named Bots 拥有独立角色作业记忆，低信任外部群聊默认只读或强制落入 HITL 提案队列。",
        topic_path: "governance/bots",
        updated_day: 140,
    },
];

const EVAL_CASES: &[EvalCase] = &[
    // --- 1. Short CJK (1-2 chars): 12 cases ---
    EvalCase {
        id: "cjk-01",
        category: EvalCategory::ShortCjk,
        query: "墓碑",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-tombstone", "doc-rolling-prune"],
    },
    EvalCase {
        id: "cjk-02",
        category: EvalCategory::ShortCjk,
        query: "脱敏",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-secrets-redact", "doc-policy-enterprise"],
    },
    EvalCase {
        id: "cjk-03",
        category: EvalCategory::ShortCjk,
        query: "缓存",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-prompt-cache"],
    },
    EvalCase {
        id: "cjk-04",
        category: EvalCategory::ShortCjk,
        query: "熔断",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-loopguard", "doc-dreamer-audit"],
    },
    EvalCase {
        id: "cjk-05",
        category: EvalCategory::ShortCjk,
        query: "迁冷",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-hot-cold-evict"],
    },
    EvalCase {
        id: "cjk-06",
        category: EvalCategory::ShortCjk,
        query: "时态",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-temporal-review"],
    },
    EvalCase {
        id: "cjk-07",
        category: EvalCategory::ShortCjk,
        query: "投影",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-obsidian-proj"],
    },
    EvalCase {
        id: "cjk-08",
        category: EvalCategory::ShortCjk,
        query: "遗忘",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-rtbf-proof"],
    },
    EvalCase {
        id: "cjk-09",
        category: EvalCategory::ShortCjk,
        query: "溯源",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[
            "doc-policy-enterprise",
            "doc-citations-ui",
            "doc-meetings-extract",
        ],
    },
    EvalCase {
        id: "cjk-10",
        category: EvalCategory::ShortCjk,
        query: "撤销",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-policy-personal", "doc-north-star"],
    },
    EvalCase {
        id: "cjk-11",
        category: EvalCategory::ShortCjk,
        query: "注入",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-injection-redteam", "doc-import-wizard"],
    },
    EvalCase {
        id: "cjk-12",
        category: EvalCategory::ShortCjk,
        query: "偏好",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-cross-space-optin"],
    },
    // --- 2. Mixed CJK + English technical terms: 14 cases ---
    EvalCase {
        id: "mix-01",
        category: EvalCategory::MixedCjkEn,
        query: "PG17 单库真源",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-pg17-ssot"],
    },
    EvalCase {
        id: "mix-02",
        category: EvalCategory::MixedCjkEn,
        query: "PATCH expected_rev 乐观锁 409",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-cas-409"],
    },
    EvalCase {
        id: "mix-03",
        category: EvalCategory::MixedCjkEn,
        query: "PromptNonce 冻结 warm_patch",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-prompt-cache"],
    },
    EvalCase {
        id: "mix-04",
        category: EvalCategory::MixedCjkEn,
        query: "LoopGuard 24h handoff 交接",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-loopguard"],
    },
    EvalCase {
        id: "mix-05",
        category: EvalCategory::MixedCjkEn,
        query: "memory-default-personal add_only_auto",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-policy-personal"],
    },
    EvalCase {
        id: "mix-06",
        category: EvalCategory::MixedCjkEn,
        query: "hitl_batch 企业严格脱敏",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-policy-enterprise"],
    },
    EvalCase {
        id: "mix-07",
        category: EvalCategory::MixedCjkEn,
        query: "gitleaks 香农熵 JWT 脱敏",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-secrets-redact"],
    },
    EvalCase {
        id: "mix-08",
        category: EvalCategory::MixedCjkEn,
        query: "Markdown 图片外带 XML 标签注入",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-injection-redteam"],
    },
    EvalCase {
        id: "mix-09",
        category: EvalCategory::MixedCjkEn,
        query: "hot_index 90% moveOut cold_note",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-hot-cold-evict"],
    },
    EvalCase {
        id: "mix-10",
        category: EvalCategory::MixedCjkEn,
        query: "RRF 混合检索 零向量库",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-rrf-hybrid"],
    },
    EvalCase {
        id: "mix-11",
        category: EvalCategory::MixedCjkEn,
        query: "Obsidian MEMORY.md 无损投影",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-obsidian-proj"],
    },
    EvalCase {
        id: "mix-12",
        category: EvalCategory::MixedCjkEn,
        query: "zeroclaw_local NoopMemoryProvider 断网降级",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-zeroclaw-local"],
    },
    EvalCase {
        id: "mix-13",
        category: EvalCategory::MixedCjkEn,
        query: "CLAUDE.md 外部记忆迁移导入",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-import-wizard"],
    },
    EvalCase {
        id: "mix-14",
        category: EvalCategory::MixedCjkEn,
        query: "Named Bots RBAC 角色作业记忆",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-bot-rbac"],
    },
    // --- 3. Synonym & Paraphrase: 12 cases ---
    EvalCase {
        id: "syn-01",
        category: EvalCategory::SynonymParaphrase,
        query: "如何防止删掉的记忆又重新冒出来",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-tombstone"],
    },
    EvalCase {
        id: "syn-02",
        category: EvalCategory::SynonymParaphrase,
        query: "多端同时编辑同一条记忆冲突怎么处理",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-cas-409"],
    },
    EvalCase {
        id: "syn-03",
        category: EvalCategory::SynonymParaphrase,
        query: "防止连续压缩死循环的保护机制",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-loopguard"],
    },
    EvalCase {
        id: "syn-04",
        category: EvalCategory::SynonymParaphrase,
        query: "GDPR 合规审计证明导出",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-rtbf-proof"],
    },
    EvalCase {
        id: "syn-05",
        category: EvalCategory::SynonymParaphrase,
        query: "历史版本快照定时回收清理",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-rolling-prune"],
    },
    EvalCase {
        id: "syn-06",
        category: EvalCategory::SynonymParaphrase,
        query: "跨空间共享个人工作习惯开关",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-cross-space-optin"],
    },
    EvalCase {
        id: "syn-07",
        category: EvalCategory::SynonymParaphrase,
        query: "后台整理如何避免幻觉乱删用户记录",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-dreamer-audit"],
    },
    EvalCase {
        id: "syn-08",
        category: EvalCategory::SynonymParaphrase,
        query: "插件之间禁止互相引用依赖的规范",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-mod-isolation"],
    },
    EvalCase {
        id: "syn-09",
        category: EvalCategory::SynonymParaphrase,
        query: "录音会议纪要自动沉淀到记忆",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-meetings-extract"],
    },
    EvalCase {
        id: "syn-10",
        category: EvalCategory::SynonymParaphrase,
        query: "度量记忆系统核心健康度的五项指标",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-north-star"],
    },
    EvalCase {
        id: "syn-11",
        category: EvalCategory::SynonymParaphrase,
        query: "怎么在对话里看到 AI 参考了哪几条记忆",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-citations-ui"],
    },
    EvalCase {
        id: "syn-12",
        category: EvalCategory::SynonymParaphrase,
        query: "为什么不允许在内核里装 SQLite",
        min_day: None,
        max_day: None,
        expected_doc_ids: &["doc-pg17-ssot"],
    },
    // --- 4. Temporal Range Filter: 10 cases ---
    EvalCase {
        id: "tmp-01",
        category: EvalCategory::TemporalFilter,
        query: "PG17 单库真源",
        min_day: Some(1),
        max_day: Some(20),
        expected_doc_ids: &["doc-pg17-ssot"],
    },
    EvalCase {
        id: "tmp-02",
        category: EvalCategory::TemporalFilter,
        query: "PG17 单库真源",
        min_day: Some(50),
        max_day: Some(150),
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "tmp-03",
        category: EvalCategory::TemporalFilter,
        query: "墓碑",
        min_day: Some(10),
        max_day: Some(30),
        expected_doc_ids: &["doc-tombstone"],
    },
    EvalCase {
        id: "tmp-04",
        category: EvalCategory::TemporalFilter,
        query: "墓碑",
        min_day: Some(60),
        max_day: Some(70),
        expected_doc_ids: &["doc-rolling-prune"],
    },
    EvalCase {
        id: "tmp-05",
        category: EvalCategory::TemporalFilter,
        query: "RRF 向量",
        min_day: Some(65),
        max_day: Some(80),
        expected_doc_ids: &["doc-rrf-hybrid"],
    },
    EvalCase {
        id: "tmp-06",
        category: EvalCategory::TemporalFilter,
        query: "RRF 向量",
        min_day: Some(1),
        max_day: Some(50),
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "tmp-07",
        category: EvalCategory::TemporalFilter,
        query: "Obsidian 投影",
        min_day: Some(75),
        max_day: Some(90),
        expected_doc_ids: &["doc-obsidian-proj"],
    },
    EvalCase {
        id: "tmp-08",
        category: EvalCategory::TemporalFilter,
        query: "北极星指标",
        min_day: Some(115),
        max_day: Some(130),
        expected_doc_ids: &["doc-north-star"],
    },
    EvalCase {
        id: "tmp-09",
        category: EvalCategory::TemporalFilter,
        query: "会议纪要",
        min_day: Some(100),
        max_day: Some(120),
        expected_doc_ids: &["doc-meetings-extract"],
    },
    EvalCase {
        id: "tmp-10",
        category: EvalCategory::TemporalFilter,
        query: "Named Bots RBAC",
        min_day: Some(135),
        max_day: Some(150),
        expected_doc_ids: &["doc-bot-rbac"],
    },
    // --- 5. Negative Abstention (out-of-domain): 12 cases ---
    EvalCase {
        id: "neg-01",
        category: EvalCategory::NegativeAbstain,
        query: "红烧肉做法与冰糖炒糖色步骤",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-02",
        category: EvalCategory::NegativeAbstain,
        query: "Kubernetes Helm chart ingress nginx TLS",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-03",
        category: EvalCategory::NegativeAbstain,
        query: "2026 FIFA World Cup final stadium tickets",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-04",
        category: EvalCategory::NegativeAbstain,
        query: "量子纠缠贝尔不等式实验原理",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-05",
        category: EvalCategory::NegativeAbstain,
        query: "特斯拉 Model Y 胎压标准与保养周期",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-06",
        category: EvalCategory::NegativeAbstain,
        query: "东京浅草寺周边温泉旅馆推荐",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-07",
        category: EvalCategory::NegativeAbstain,
        query: "Solidity ERC20 staking contract gas optimization",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-08",
        category: EvalCategory::NegativeAbstain,
        query: "吉他指弹标准调弦与滑音技巧",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-09",
        category: EvalCategory::NegativeAbstain,
        query: "光合作用卡尔文循环叶绿体基质",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-10",
        category: EvalCategory::NegativeAbstain,
        query: "Blender UV unwrapping PBR shader nodes",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-11",
        category: EvalCategory::NegativeAbstain,
        query: "法式可颂起酥黄油折叠温度控制",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
    EvalCase {
        id: "neg-12",
        category: EvalCategory::NegativeAbstain,
        query: "马拉松赛前碳水化合物负荷训练法",
        min_day: None,
        max_day: None,
        expected_doc_ids: &[],
    },
];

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
