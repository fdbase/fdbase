//! Deterministic anti-pollution evidence sanitizer for MemoryHub background dreamer (zero I/O).
//!
//! Strips fenced code blocks, large continuous pasted blocks, Markdown blockquote reply lines,
//! and forwarded email headers/blocks before evidence is ever sent to the tool-less dream model,
//! preserving only original user/assistant semantic fragments.

use serde::{Deserialize, Serialize};

/// Default maximum contiguous non-empty lines allowed before a block is treated as a raw paste.
pub const DEFAULT_MAX_PASTED_BLOCK_LINES: usize = 12;
/// Default maximum character length of a contiguous non-empty block before it is stripped as paste.
pub const DEFAULT_MAX_PASTED_BLOCK_CHARS: usize = 1_200;

/// Configuration thresholds for [`sanitize_evidence_with_config`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizeConfig {
    pub max_pasted_block_lines: usize,
    pub max_pasted_block_chars: usize,
}

impl Default for SanitizeConfig {
    fn default() -> Self {
        Self {
            max_pasted_block_lines: DEFAULT_MAX_PASTED_BLOCK_LINES,
            max_pasted_block_chars: DEFAULT_MAX_PASTED_BLOCK_CHARS,
        }
    }
}

/// Summary counters describing what was stripped during evidence sanitization.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizeStats {
    pub removed_code_blocks: usize,
    pub removed_quote_lines: usize,
    pub removed_forwarded_email_blocks: usize,
    pub removed_pasted_blocks: usize,
}

/// Output of [`sanitize_evidence`] / [`sanitize_evidence_with_config`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedEvidence {
    pub cleaned_text: String,
    pub stats: SanitizeStats,
}

/// A single conversation turn fed into [`sanitize_conversation_turns`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceTurn {
    pub role: String,
    pub content: String,
}

const FORWARDED_DIVIDERS: &[&str] = &[
    "-----original message-----",
    "---------- forwarded message ----------",
    "---------- forwarded message ---------",
    "-------- original message --------",
    "-------- 原始邮件 --------",
    "---------- 转发邮件 ----------",
    "begin forwarded message:",
];

const EMAIL_HEADER_PREFIXES: &[&str] = &[
    "from:",
    "sent:",
    "date:",
    "to:",
    "cc:",
    "bcc:",
    "subject:",
    "reply-to:",
    "发件人:",
    "发件人：",
    "发送时间:",
    "发送时间：",
    "日期:",
    "日期：",
    "收件人:",
    "收件人：",
    "抄送:",
    "抄送：",
    "主题:",
    "主题：",
];

/// Sanitizes raw conversation/note text using [`SanitizeConfig::default`].
#[must_use]
pub fn sanitize_evidence(raw: &str) -> SanitizedEvidence {
    sanitize_evidence_with_config(raw, SanitizeConfig::default())
}

/// Deterministically strips fenced code blocks, forwarded email headers/blocks, Markdown quote
/// reply lines, and oversized pasted blocks from `raw`.
#[must_use]
pub fn sanitize_evidence_with_config(raw: &str, config: SanitizeConfig) -> SanitizedEvidence {
    let mut stats = SanitizeStats::default();
    let lines: Vec<&str> = raw.lines().collect();

    // Pass 1: strip fenced code blocks, forwarded email headers/blocks, and Markdown `>` quotes.
    let mut surviving_lines: Vec<&str> = Vec::with_capacity(lines.len());
    let mut i = 0usize;
    let mut in_fence: Option<char> = None;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();

        // Handle fenced code blocks (``` or ~~~).
        if let Some(fence_ch) = in_fence {
            if is_closing_fence(trimmed, fence_ch) {
                in_fence = None;
            }
            i += 1;
            continue;
        }
        if let Some(fence_ch) = detect_opening_fence(trimmed) {
            in_fence = Some(fence_ch);
            stats.removed_code_blocks += 1;
            i += 1;
            continue;
        }

        // Handle explicit forwarded email dividers (strip divider + remainder of forwarded block).
        if is_forwarded_divider(trimmed) {
            stats.removed_forwarded_email_blocks += 1;
            i += 1;
            while i < lines.len() {
                let next_trimmed = lines[i].trim();
                // Stop only if an explicit new speaker turn starts after a blank separator.
                if next_trimmed.is_empty()
                    && i + 1 < lines.len()
                    && is_new_turn_boundary(lines[i + 1].trim())
                {
                    break;
                }
                i += 1;
            }
            continue;
        }

        // Handle consecutive email header clusters (e.g., From: / Sent: / To: / Subject:).
        if is_email_header_line(trimmed) {
            let mut j = i + 1;
            let mut header_count = 1usize;
            while j < lines.len() {
                let next_trimmed = lines[j].trim();
                if is_email_header_line(next_trimmed) {
                    header_count += 1;
                    j += 1;
                } else {
                    break;
                }
            }
            if header_count >= 2 {
                stats.removed_forwarded_email_blocks += 1;
                i = j;
                continue;
            }
        }

        // Handle Markdown blockquote reply lines (`> ...`).
        if trimmed.starts_with('>') {
            stats.removed_quote_lines += 1;
            i += 1;
            continue;
        }

        surviving_lines.push(line);
        i += 1;
    }

    // Pass 2: strip oversized continuous pasted blocks.
    let mut final_blocks: Vec<String> = Vec::new();
    let mut current_block: Vec<&str> = Vec::new();

    for line in surviving_lines {
        if line.trim().is_empty() {
            flush_block(&mut current_block, config, &mut stats, &mut final_blocks);
        } else {
            current_block.push(line.trim_end());
        }
    }
    flush_block(&mut current_block, config, &mut stats, &mut final_blocks);

    SanitizedEvidence {
        cleaned_text: final_blocks.join("\n\n").trim().to_string(),
        stats,
    }
}

/// Sanitizes a slice of conversation turns, dropping turns whose cleaned content becomes empty.
#[must_use]
pub fn sanitize_conversation_turns(
    turns: &[EvidenceTurn],
    config: SanitizeConfig,
) -> (Vec<EvidenceTurn>, SanitizeStats) {
    let mut cleaned_turns = Vec::with_capacity(turns.len());
    let mut total_stats = SanitizeStats::default();

    for turn in turns {
        let res = sanitize_evidence_with_config(&turn.content, config);
        total_stats.removed_code_blocks += res.stats.removed_code_blocks;
        total_stats.removed_quote_lines += res.stats.removed_quote_lines;
        total_stats.removed_forwarded_email_blocks += res.stats.removed_forwarded_email_blocks;
        total_stats.removed_pasted_blocks += res.stats.removed_pasted_blocks;

        if !res.cleaned_text.is_empty() {
            cleaned_turns.push(EvidenceTurn {
                role: turn.role.clone(),
                content: res.cleaned_text,
            });
        }
    }

    (cleaned_turns, total_stats)
}

fn flush_block(
    block: &mut Vec<&str>,
    config: SanitizeConfig,
    stats: &mut SanitizeStats,
    out: &mut Vec<String>,
) {
    if block.is_empty() {
        return;
    }
    let line_count = block.len();
    let char_count: usize = block.iter().map(|l| l.chars().count()).sum();
    let is_pasted = (config.max_pasted_block_lines > 0
        && line_count >= config.max_pasted_block_lines)
        || (config.max_pasted_block_chars > 0 && char_count >= config.max_pasted_block_chars);

    if is_pasted {
        stats.removed_pasted_blocks += 1;
    } else {
        out.push(block.join("\n"));
    }
    block.clear();
}

fn detect_opening_fence(trimmed: &str) -> Option<char> {
    if trimmed.starts_with("```") {
        Some('`')
    } else if trimmed.starts_with("~~~") {
        Some('~')
    } else {
        None
    }
}

fn is_closing_fence(trimmed: &str, fence_ch: char) -> bool {
    trimmed.len() >= 3 && trimmed.chars().all(|c| c == fence_ch)
}

fn is_forwarded_divider(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    FORWARDED_DIVIDERS.iter().any(|d| lower.contains(d))
}

fn is_email_header_line(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    EMAIL_HEADER_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

fn is_new_turn_boundary(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("user:")
        || lower.starts_with("assistant:")
        || trimmed.starts_with("用户:")
        || trimmed.starts_with("用户：")
        || trimmed.starts_with("助手:")
        || trimmed.starts_with("助手：")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_fenced_code_blocks_and_preserves_original_prose() {
        let raw = "\
我们决定统一使用 PostgreSQL 17 作为单库真源。

```rust
fn secret_demo() {
    println!(\"do not memorize code snippets\");
}
```

请记住每周五下午不安排生产发布。";

        let res = sanitize_evidence(raw);
        assert_eq!(res.stats.removed_code_blocks, 1);
        assert!(res.cleaned_text.contains("PostgreSQL 17"));
        assert!(res.cleaned_text.contains("每周五下午不安排生产发布"));
        assert!(!res.cleaned_text.contains("secret_demo"));
        assert!(!res.cleaned_text.contains("do not memorize"));
    }

    #[test]
    fn strips_markdown_quote_replies_and_forwarded_email_headers() {
        let raw = "\
> Alice wrote yesterday:
> We might consider switching to MongoDB.

我明确反对切换数据库，继续坚持 PG17。

From: bob@example.com
Sent: Monday, Jan 1, 2027 9:00 AM
To: team@example.com
Subject: Re: Quarterly Sync

-----Original Message-----
Forwarded body that must be stripped completely.

User: 补充一条，所有 API 变更必须同步 OpenAPI 契约。";

        let res = sanitize_evidence(raw);
        assert_eq!(res.stats.removed_quote_lines, 2);
        assert_eq!(res.stats.removed_forwarded_email_blocks, 2);
        assert!(res.cleaned_text.contains("继续坚持 PG17"));
        assert!(res.cleaned_text.contains("同步 OpenAPI 契约"));
        assert!(!res.cleaned_text.contains("MongoDB"));
        assert!(!res.cleaned_text.contains("bob@example.com"));
        assert!(!res.cleaned_text.contains("Forwarded body"));
    }

    #[test]
    fn strips_oversized_continuous_pasted_blocks() {
        let pasted_lines: Vec<String> = (1..=15)
            .map(|n| format!("2027-01-01T10:00:{n:02}Z INFO worker::poll line {n}"))
            .collect();
        let raw = format!(
            "核心结论：错误重试上限设为 3 次。\n\n{}\n\n记住这个配置。",
            pasted_lines.join("\n")
        );

        let res = sanitize_evidence(&raw);
        assert_eq!(res.stats.removed_pasted_blocks, 1);
        assert!(res.cleaned_text.contains("错误重试上限设为 3 次"));
        assert!(res.cleaned_text.contains("记住这个配置"));
        assert!(!res.cleaned_text.contains("worker::poll"));
    }

    #[test]
    fn sanitizes_turns_and_drops_empty_code_only_turns() {
        let turns = vec![
            EvidenceTurn {
                role: "user".to_string(),
                content: "```sql\nSELECT 1;\n```".to_string(),
            },
            EvidenceTurn {
                role: "user".to_string(),
                content: "记住我们默认输出中文。".to_string(),
            },
        ];

        let (cleaned, stats) = sanitize_conversation_turns(&turns, SanitizeConfig::default());
        assert_eq!(stats.removed_code_blocks, 1);
        assert_eq!(cleaned.len(), 1);
        assert_eq!(cleaned[0].content, "记住我们默认输出中文。");
    }
}
