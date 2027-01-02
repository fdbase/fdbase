//! Pure-Rust RFC 5322/MIME email conversational cleaning and conversation routing engine.

use std::collections::BTreeSet;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::adapter::{
    ChannelError, ChannelProtocol, InboundAttachment, InboundMessage, MessageVisibility,
    ParticipantRef, SourceCeiling,
};
use crate::mime::{MAX_RAW_EMAIL_BYTES, html_to_plain_text, parse_rfc5322_email};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailCleanConfig {
    pub max_raw_bytes: usize,
    pub html_fold_char_threshold: usize,
    pub summary_max_chars: usize,
    pub max_subject_chars: usize,
}

impl Default for MailCleanConfig {
    fn default() -> Self {
        Self {
            max_raw_bytes: MAX_RAW_EMAIL_BYTES,
            html_fold_char_threshold: 600,
            summary_max_chars: 240,
            max_subject_chars: 120,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationSpaceKind {
    Direct,
    Group,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FoldReason {
    ComplexHtmlTable,
    LongHtml,
    LongBody,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BodyPresentation {
    Inline,
    FoldedSummary {
        summary: String,
        full_text_chars: usize,
        reason: FoldReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationRoute {
    pub space_kind: ConversationSpaceKind,
    pub conversation_key: String,
    #[serde(default)]
    pub thread_root_external_id: Option<String>,
    pub participants: Vec<ParticipantRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanedEmail {
    pub external_message_id: String,
    #[serde(default)]
    pub subject: Option<String>,
    pub sender: ParticipantRef,
    pub cleaned_body: String,
    pub presentation: BodyPresentation,
    pub attachments: Vec<InboundAttachment>,
    pub route: ConversationRoute,
    pub sent_at: DateTime<Utc>,
    pub is_folded_bulk: bool,
    pub stripped_quote_chain: bool,
    pub stripped_signature: bool,
}

impl CleanedEmail {
    pub fn into_inbound_message(
        self,
        adapter_id: impl Into<String>,
        source_ceiling: SourceCeiling,
    ) -> Result<InboundMessage, ChannelError> {
        let (text_body, html_summary) = match &self.presentation {
            BodyPresentation::Inline => (self.cleaned_body.clone(), None),
            BodyPresentation::FoldedSummary { summary, .. } => {
                (summary.clone(), Some(summary.clone()))
            }
        };
        let msg = InboundMessage {
            adapter_id: adapter_id.into(),
            protocol: ChannelProtocol::Email,
            external_message_id: self.external_message_id,
            conversation_key: self.route.conversation_key,
            thread_root_external_id: self.route.thread_root_external_id,
            sender: self.sender,
            participants: self.route.participants,
            subject: self.subject,
            text_body,
            html_summary,
            is_folded_bulk: self.is_folded_bulk,
            attachments: self.attachments,
            sent_at: self.sent_at,
            visibility: MessageVisibility::Public,
            source_ceiling,
            metadata: json!({
                "space_kind": self.route.space_kind,
                "presentation": self.presentation,
                "stripped_quote_chain": self.stripped_quote_chain,
                "stripped_signature": self.stripped_signature,
                "full_cleaned_body": self.cleaned_body,
            }),
        };
        msg.validate()?;
        Ok(msg)
    }
}

pub fn clean_email(raw: &[u8], cfg: &MailCleanConfig) -> Result<CleanedEmail, ChannelError> {
    let parsed = parse_rfc5322_email(raw, cfg.max_raw_bytes)?;
    let sender = parsed
        .from
        .ok_or_else(|| ChannelError::MalformedMessage("missing From".into()))?;
    let external_message_id = parsed.message_id.unwrap_or_else(|| {
        let hash = hex::encode(Sha256::digest(raw));
        format!("<sha256-{}@fdbase.local>", &hash[..24])
    });
    let (source_text, from_html) = match (&parsed.plain_text, &parsed.html_body) {
        (Some(p), Some(h)) if parsed.html_has_table && p.trim().len() < 80 => {
            (html_to_plain_text(h), true)
        }
        (Some(p), _) => (p.clone(), false),
        (None, Some(h)) => (html_to_plain_text(h), true),
        (None, None) => (String::new(), false),
    };
    let (after_quotes, stripped_quote_chain) = strip_quoted_reply_chain(&source_text);
    let (cleaned_body, stripped_signature) = strip_signature_and_disclaimer(&after_quotes);
    let chars = cleaned_body.chars().count();
    let fold_reason = if parsed.html_has_table && (from_html || chars >= cfg.summary_max_chars) {
        Some(FoldReason::ComplexHtmlTable)
    } else if (from_html || parsed.html_is_complex) && chars > cfg.html_fold_char_threshold {
        Some(FoldReason::LongHtml)
    } else if chars > cfg.html_fold_char_threshold.saturating_mul(2) {
        Some(FoldReason::LongBody)
    } else {
        None
    };
    let presentation = match fold_reason {
        Some(reason) => {
            let flat: Vec<_> = cleaned_body
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect();
            BodyPresentation::FoldedSummary {
                summary: truncate_chars(&flat.join(" · "), cfg.summary_max_chars),
                full_text_chars: chars,
                reason,
            }
        }
        None => BodyPresentation::Inline,
    };
    let route = resolve_conversation_route(
        &sender,
        &parsed.to,
        &parsed.cc,
        parsed.in_reply_to.as_deref(),
        &parsed.references,
    );
    Ok(CleanedEmail {
        external_message_id,
        subject: normalize_subject(&parsed.subject, cfg.max_subject_chars),
        sender,
        cleaned_body,
        presentation,
        attachments: parsed.attachments,
        route,
        sent_at: parsed.sent_at.unwrap_or_else(Utc::now),
        is_folded_bulk: parsed.is_bulk_automated,
        stripped_quote_chain,
        stripped_signature,
    })
}

#[must_use]
pub fn normalize_subject(raw: &str, max_chars: usize) -> Option<String> {
    const PREFIXES: &str =
        "re:|re：|fwd:|fwd：|fw:|fw：|回复:|回复：|答复:|答复：|转发:|转发：|[外部]|[external]";
    let mut cur = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    while let Some(p) = PREFIXES
        .split('|')
        .find(|p| cur.to_ascii_lowercase().starts_with(p))
    {
        cur = cur[p.len()..].trim().to_string();
    }
    (!cur.is_empty()).then(|| truncate_chars(&cur, max_chars))
}

#[must_use]
pub fn strip_quoted_reply_chain(input: &str) -> (String, bool) {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    if lines.is_empty() {
        return (String::new(), false);
    }
    let cut = (0..lines.len()).find(|&i| is_reply_boundary(&lines, i));
    let mut stripped = cut.is_some();
    let mut kept = cut.map_or_else(|| lines.clone(), |i| lines[..i].to_vec());
    if kept
        .iter()
        .any(|l| !l.trim().is_empty() && !l.trim_start().starts_with('>'))
    {
        let before = kept.len();
        kept.retain(|l| !l.trim_start().starts_with('>'));
        stripped |= kept.len() != before;
    } else if kept.iter().any(|l| l.trim_start().starts_with('>')) {
        kept.clear();
        stripped = true;
    }
    let joined = compact_blank_lines(&kept.join("\n"));
    if joined.is_empty() && stripped {
        let fb: Vec<_> = lines
            .iter()
            .map(|l| l.trim_start_matches('>').trim_start())
            .filter(|l| !is_divider_line(l))
            .collect();
        return (compact_blank_lines(&fb.join("\n")), true);
    }
    (joined, stripped)
}

fn is_reply_boundary(lines: &[&str], idx: usize) -> bool {
    const META: &str = "sent:|date:|to:|cc:|subject:|发送时间:|发送时间：|日期:|日期：|时间:|时间：|收件人:|收件人：|抄送:|抄送：|主题:|主题：";
    let l = lines[idx].trim();
    if l.is_empty() {
        return false;
    }
    if is_divider_line(l) {
        return true;
    }
    let is_sender = |t: &str| {
        t.to_ascii_lowercase().starts_with("from:")
            || "发件人:|发件人：|寄件人:|寄件人："
                .split('|')
                .any(|p| t.starts_with(p))
    };
    if l.len() >= 16
        && l.chars().all(|c| c == '_' || c == '-')
        && let Some(ni) = (idx + 1..lines.len()).find(|&i| !lines[i].trim().is_empty())
        && is_sender(lines[ni].trim())
    {
        return true;
    }
    if is_sender(l)
        && lines[idx + 1..(idx + 6).min(lines.len())]
            .iter()
            .filter(|p| {
                let (t, lo) = (p.trim(), p.trim().to_ascii_lowercase());
                META.split('|')
                    .any(|m| lo.starts_with(m) || t.starts_with(m))
            })
            .count()
            >= 2
    {
        return true;
    }
    let next = lines.get(idx + 1).map_or("", |s| s.trim());
    let (lo, nlo) = (l.to_ascii_lowercase(), next.to_ascii_lowercase());
    let zh_end = |s: &str| s.ends_with("写道：") || s.ends_with("写道:");
    (lo.starts_with("on ")
        && (lo.ends_with("wrote:") || (nlo.ends_with("wrote:") && l.len() + next.len() <= 320)))
        || ((l.starts_with("在 ") || l.starts_with("于 ") || l.starts_with("在20"))
            && (zh_end(l) || (zh_end(next) && l.len() + next.len() <= 320)))
}

fn is_divider_line(line: &str) -> bool {
    const KEYS: &str = "-----original message-----|---------- forwarded message|begin forwarded message|原始邮件|转发邮件|原邮件";
    let lo = line.to_ascii_lowercase();
    KEYS.split('|').any(|k| lo.contains(k) || line.contains(k))
        && (line.starts_with(['-', '_'])
            || lo.starts_with("begin forwarded")
            || line.starts_with("原始邮件"))
}

#[must_use]
pub fn strip_signature_and_disclaimer(input: &str) -> (String, bool) {
    const DISC: &str = "confidentiality notice|disclaimer:|this email and any attachments are confidential|this message and any attachments are confidential|the information contained in this email is confidential|免责声明|保密声明|本邮件及其附件|此电子邮件及其附件";
    const MOB: &str = "sent from my iphone|sent from my ipad|sent from my android|sent from outlook|get outlook for|发自我的iphone|发自我的 iphone|发自我的ipad|发自网易邮箱大师|从我的手机发送|发自腾讯企业邮箱";
    const SIGN: &str = "best regards,|best regards|kind regards,|kind regards|regards,|regards|best,|thanks,|thank you,|cheers,|sincerely,|此致|敬礼|此致敬礼|顺颂商祺|祝好|祝好，";
    let lines: Vec<&str> = input.lines().collect();
    let mut cut = lines.len();
    for (idx, raw) in lines.iter().enumerate() {
        if !lines[..idx].iter().any(|l| !l.trim().is_empty()) {
            continue;
        }
        let (t, lo) = (raw.trim(), raw.trim().to_ascii_lowercase());
        let rem = lines[idx..].iter().filter(|l| !l.trim().is_empty()).count();
        if *raw == "-- "
            || matches!(t, "--" | "—")
            || DISC
                .split('|')
                .any(|p| lo.starts_with(p) || t.starts_with(p))
            || MOB
                .split('|')
                .any(|p| lo.starts_with(p) || t.starts_with(p))
            || (rem <= 8 && SIGN.split('|').any(|s| lo == s || t == s))
        {
            cut = idx;
            break;
        }
    }
    (
        compact_blank_lines(&lines[..cut].join("\n")),
        cut < lines.len(),
    )
}

#[must_use]
pub fn resolve_conversation_route(
    sender: &ParticipantRef,
    to: &[ParticipantRef],
    cc: &[ParticipantRef],
    in_reply_to: Option<&str>,
    references: &[String],
) -> ConversationRoute {
    let (mut participants, mut seen) = (Vec::new(), BTreeSet::new());
    for p in std::iter::once(sender).chain(to).chain(cc) {
        let h = p.handle.trim().to_ascii_lowercase();
        if !h.is_empty() && seen.insert(h.clone()) {
            participants.push(ParticipantRef::new(h, p.display_name.clone(), p.role));
        }
    }
    let thread_root_external_id = references
        .first()
        .cloned()
        .or_else(|| in_reply_to.map(ToString::to_string));
    let space_kind = if !cc.is_empty() || seen.len() > 2 {
        ConversationSpaceKind::Group
    } else {
        ConversationSpaceKind::Direct
    };
    let members = seen.into_iter().collect::<Vec<_>>().join("|");
    let (prefix, material) = match (space_kind, &thread_root_external_id) {
        (ConversationSpaceKind::Direct, _) => ("email:direct", members),
        (ConversationSpaceKind::Group, Some(r)) => {
            ("email:group", format!("thread:{r}|members:{members}"))
        }
        (ConversationSpaceKind::Group, None) => ("email:group", format!("members:{members}")),
    };
    let digest = hex::encode(Sha256::digest(material.as_bytes()));
    ConversationRoute {
        space_kind,
        conversation_key: format!("{prefix}:{}", &digest[..16]),
        thread_root_external_id,
        participants,
    }
}

fn compact_blank_lines(input: &str) -> String {
    let (mut out, mut blank) = (Vec::new(), true);
    for l in input.lines().map(str::trim_end) {
        if l.trim().is_empty() {
            if !blank {
                out.push("");
                blank = true;
            }
        } else {
            out.push(l);
            blank = false;
        }
    }
    if out.last() == Some(&"") {
        out.pop();
    }
    out.join("\n")
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    format!("{}…", input.chars().take(max_chars - 1).collect::<String>())
}
