//! Bounded, pure-Rust RFC 5322 header, MIME multipart, and safe HTML extraction utilities.

use std::collections::HashMap;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};

use crate::adapter::{ChannelError, InboundAttachment, ParticipantRef, ParticipantRole};

pub const MAX_RAW_EMAIL_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_MIME_DEPTH: usize = 12;
pub const MAX_MIME_PARTS: usize = 64;
pub const MAX_HEADERS: usize = 256;
pub const MAX_TEXT_PART_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMimeEmail {
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub subject: String,
    pub from: Option<ParticipantRef>,
    pub to: Vec<ParticipantRef>,
    pub cc: Vec<ParticipantRef>,
    pub sent_at: Option<DateTime<Utc>>,
    pub plain_text: Option<String>,
    pub html_body: Option<String>,
    pub html_has_table: bool,
    pub html_is_complex: bool,
    pub attachments: Vec<InboundAttachment>,
    pub is_bulk_automated: bool,
}

#[derive(Default)]
struct MimeCollector {
    plain: Option<String>,
    html: Option<String>,
    attachments: Vec<InboundAttachment>,
    parts: usize,
}

pub fn parse_rfc5322_email(raw: &[u8], max_bytes: usize) -> Result<ParsedMimeEmail, ChannelError> {
    if raw.is_empty() {
        return Err(ChannelError::MalformedMessage("raw email is empty".into()));
    }
    if raw.len() > max_bytes {
        return Err(ChannelError::PayloadTooLarge {
            actual: raw.len(),
            limit: max_bytes,
        });
    }
    let (hdr_bytes, body_bytes) = split_headers_body(raw);
    let h = parse_headers(hdr_bytes);
    let get = |k: &str| h.get(k).map(String::as_str);
    let from = get("from").and_then(|v| {
        parse_address_list(v, ParticipantRole::Sender)
            .into_iter()
            .next()
    });
    let mut col = MimeCollector::default();
    extract_entity(&h, body_bytes, 0, &mut col);

    let (html_has_table, html_is_complex) = col.html.as_deref().map_or((false, false), |s| {
        let lo = s.to_ascii_lowercase();
        let has_table = lo.contains("<table");
        (
            has_table,
            has_table || lo.matches('<').count() >= 25 || s.len() >= 2_400,
        )
    });
    let sent_at = get("date").and_then(|raw| {
        let t = raw.trim();
        let alt = t.rfind('(').map_or(t, |i| t[..i].trim());
        DateTime::parse_from_rfc2822(t)
            .or_else(|_| DateTime::parse_from_rfc2822(alt))
            .ok()
            .map(|dt| dt.with_timezone(&Utc))
    });
    let local = from
        .as_ref()
        .and_then(|s| s.handle.split('@').next())
        .unwrap_or("");
    let prec = get("precedence").unwrap_or("").trim().to_ascii_lowercase();
    let is_bulk_automated = h.contains_key("list-unsubscribe")
        || h.contains_key("list-id")
        || get("auto-submitted").is_some_and(|v| !v.trim().eq_ignore_ascii_case("no"))
        || matches!(prec.as_str(), "bulk" | "list" | "junk" | "auto_reply")
        || "noreply|no-reply|donotreply|do-not-reply|notifications|mailer-daemon"
            .split('|')
            .any(|b| b == local);

    Ok(ParsedMimeEmail {
        message_id: get("message-id").and_then(|v| extract_message_ids(v).into_iter().next()),
        in_reply_to: get("in-reply-to").and_then(|v| extract_message_ids(v).into_iter().next()),
        references: get("references").map_or_else(Vec::new, extract_message_ids),
        subject: get("subject").map_or_else(String::new, decode_rfc2047_words),
        to: get("to").map_or_else(Vec::new, |v| parse_address_list(v, ParticipantRole::To)),
        cc: get("cc").map_or_else(Vec::new, |v| parse_address_list(v, ParticipantRole::Cc)),
        sent_at,
        is_bulk_automated,
        from,
        plain_text: col.plain,
        html_body: col.html,
        html_has_table,
        html_is_complex,
        attachments: col.attachments,
    })
}

fn split_headers_body(raw: &[u8]) -> (&[u8], &[u8]) {
    if let Some(i) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
        return (&raw[..i], &raw[i + 4..]);
    }
    if let Some(i) = raw.windows(2).position(|w| w == b"\n\n") {
        return (&raw[..i], &raw[i + 2..]);
    }
    (raw, &[])
}

fn parse_headers(bytes: &[u8]) -> HashMap<String, String> {
    let mut map: HashMap<String, String> = HashMap::new();
    let mut last_key: Option<String> = None;
    for line in String::from_utf8_lossy(bytes)
        .lines()
        .map(|l| l.trim_end_matches('\r'))
    {
        if line.starts_with([' ', '\t']) {
            if let Some(val) = last_key.as_ref().and_then(|k| map.get_mut(k)) {
                val.push(' ');
                val.push_str(line.trim());
            }
        } else if let Some((k, v)) = line.split_once(':')
            && map.len() < MAX_HEADERS
        {
            let key = k.trim().to_ascii_lowercase();
            if !key.is_empty() {
                let entry = map.entry(key.clone()).or_default();
                if !entry.is_empty() {
                    entry.push(' ');
                }
                entry.push_str(v.trim());
                last_key = Some(key);
            }
        }
    }
    map
}

fn extract_entity(h: &HashMap<String, String>, body: &[u8], depth: usize, col: &mut MimeCollector) {
    if depth > MAX_MIME_DEPTH || col.parts >= MAX_MIME_PARTS {
        return;
    }
    col.parts += 1;
    let (mime_type, ct) = parse_params(h.get("content-type").map_or("text/plain", String::as_str));
    if mime_type.starts_with("multipart/")
        && let Some(boundary) = ct.get("boundary").filter(|b| !b.is_empty())
    {
        let marker = format!("--{boundary}");
        let mb = marker.as_bytes();
        let (mut pos_list, mut idx) = (Vec::new(), 0);
        while let Some(rel) = body
            .get(idx..)
            .and_then(|s| s.windows(mb.len()).position(|w| w == mb))
        {
            let pos = idx + rel;
            if pos == 0 || body.get(pos - 1) == Some(&b'\n') {
                pos_list.push(pos);
            }
            idx = pos + mb.len();
        }
        for w in pos_list.windows(2) {
            if col.parts >= MAX_MIME_PARTS {
                break;
            }
            let Some(rest) = body.get(w[0] + mb.len()..w[1]) else {
                continue;
            };
            if rest.starts_with(b"--") {
                break;
            }
            let part = rest
                .strip_prefix(b"\r\n")
                .or_else(|| rest.strip_prefix(b"\n"))
                .unwrap_or(rest);
            let part = part
                .strip_suffix(b"\r\n")
                .or_else(|| part.strip_suffix(b"\n"))
                .unwrap_or(part);
            let (ph, pb) = split_headers_body(part);
            extract_entity(&parse_headers(ph), pb, depth + 1, col);
        }
        return;
    }

    let enc = h
        .get("content-transfer-encoding")
        .map_or("", String::as_str)
        .trim()
        .to_ascii_lowercase();
    let decoded = match enc.as_str() {
        "base64" => decode_b64(body).unwrap_or_else(|| body.to_vec()),
        "quoted-printable" => decode_hex_escapes(body, b'=', true),
        _ => body.to_vec(),
    };
    let (disp, dp) = parse_params(h.get("content-disposition").map_or("", String::as_str));
    let filename = dp
        .get("filename*")
        .or_else(|| ct.get("name*"))
        .map(|v| {
            let tail = v.split_once("''").map_or(v.as_str(), |(_, r)| r);
            String::from_utf8_lossy(&decode_hex_escapes(tail.as_bytes(), b'%', false)).into_owned()
        })
        .or_else(|| {
            dp.get("filename")
                .or_else(|| ct.get("name"))
                .map(|v| decode_rfc2047_words(v))
        })
        .map(|raw| {
            let c: String = raw
                .trim()
                .chars()
                .filter(|&ch| !matches!(ch, '\0' | '/' | '\\') && !ch.is_control())
                .take(200)
                .collect();
            if c.is_empty() {
                "attachment.bin".into()
            } else {
                c
            }
        });

    let is_attach = disp == "attachment"
        || (filename.is_some() && !matches!(mime_type.as_str(), "text/plain" | "text/html"))
        || (disp == "inline" && filename.is_some());
    if is_attach || (!mime_type.starts_with("text/") && !decoded.is_empty()) {
        let cid = h
            .get("content-id")
            .map(|c| c.trim().trim_matches(['<', '>']).to_string())
            .filter(|s| !s.is_empty());
        col.attachments.push(InboundAttachment {
            filename: filename.unwrap_or_else(|| "attachment.bin".into()),
            content_type: mime_type,
            size_bytes: decoded.len() as u64,
            content_id: cid,
            is_inline: disp == "inline",
            sha256: Some(hex::encode(Sha256::digest(&decoded))),
            external_ref: None,
        });
        return;
    }

    let text = String::from_utf8_lossy(&decoded[..decoded.len().min(MAX_TEXT_PART_BYTES)]);
    if !text.trim().is_empty() {
        let slot = if mime_type == "text/html" {
            &mut col.html
        } else {
            &mut col.plain
        };
        let buf = slot.get_or_insert_with(String::new);
        if !buf.is_empty() && !buf.ends_with('\n') {
            buf.push('\n');
        }
        buf.push_str(&text);
    }
}

fn parse_params(raw: &str) -> (String, HashMap<String, String>) {
    let parts = split_unquoted(raw, ';');
    let main_val = parts
        .first()
        .map_or(String::new(), |s| s.trim().to_ascii_lowercase());
    let params = parts
        .iter()
        .skip(1)
        .filter_map(|seg| seg.split_once('='))
        .filter_map(|(k, v)| {
            let key = k.trim().to_ascii_lowercase();
            (!key.is_empty()).then(|| (key, v.trim().trim_matches(['"', '\'']).to_string()))
        })
        .collect();
    (main_val, params)
}

fn decode_b64(body: &[u8]) -> Option<Vec<u8>> {
    let compact: Vec<u8> = body
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    STANDARD
        .decode(&compact)
        .or_else(|_| STANDARD_NO_PAD.decode(&compact))
        .ok()
}

fn decode_hex_escapes(input: &[u8], esc: u8, soft_breaks: bool) -> Vec<u8> {
    let (mut out, mut i) = (Vec::with_capacity(input.len()), 0);
    while i < input.len() {
        if input[i] == esc {
            let matched = if soft_breaks && input.get(i + 1..i + 3) == Some(b"\r\n") {
                Some((None, 3))
            } else if soft_breaks && input.get(i + 1) == Some(&b'\n') {
                Some((None, 2))
            } else {
                input
                    .get(i + 1..i + 3)
                    .and_then(|p| std::str::from_utf8(p).ok())
                    .and_then(|s| u8::from_str_radix(s, 16).ok())
                    .map(|b| (Some(b), 3))
            };
            if let Some((byte, step)) = matched {
                if let Some(b) = byte {
                    out.push(b);
                }
                i += step;
                continue;
            }
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

#[must_use]
pub fn decode_rfc2047_words(input: &str) -> String {
    let (mut out, mut rest, mut prev) = (String::with_capacity(input.len()), input, false);
    while let Some(s) = rest.find("=?") {
        if !(prev && rest[..s].chars().all(char::is_whitespace)) {
            out.push_str(&rest[..s]);
        }
        let after = &rest[s + 2..];
        let parsed = after.find('?').and_then(|q1| {
            let a1 = &after[q1 + 1..];
            let q2 = a1.find('?')?;
            let a2 = &a1[q2 + 1..];
            let end = a2.find("?=")?;
            let bytes = match a1[..q2].to_ascii_uppercase().as_str() {
                "B" => decode_b64(&a2.as_bytes()[..end])?,
                "Q" => {
                    let sp: Vec<u8> = a2[..end]
                        .bytes()
                        .map(|b| if b == b'_' { b' ' } else { b })
                        .collect();
                    decode_hex_escapes(&sp, b'=', false)
                }
                _ => return None,
            };
            Some((
                String::from_utf8_lossy(&bytes).into_owned(),
                q1 + q2 + end + 4,
            ))
        });
        if let Some((dec, used)) = parsed {
            out.push_str(&dec);
            rest = &after[used..];
            prev = true;
        } else {
            out.push_str("=?");
            rest = after;
            prev = false;
        }
    }
    out.push_str(rest);
    out
}

#[must_use]
pub fn parse_address_list(raw: &str, role: ParticipantRole) -> Vec<ParticipantRef> {
    split_unquoted(&decode_rfc2047_words(raw), ',')
        .into_iter()
        .filter_map(|seg| {
            let t = seg.trim();
            let (addr, name) = if let (Some(lt), Some(gt)) = (t.rfind('<'), t.rfind('>'))
                && lt < gt
            {
                let n = t[..lt].trim().trim_matches(['"', '\'']);
                (
                    t[lt + 1..gt].trim().to_ascii_lowercase(),
                    (!n.is_empty()).then(|| n.to_string()),
                )
            } else {
                (
                    t.trim_matches(['<', '>', '"', '\''])
                        .trim()
                        .to_ascii_lowercase(),
                    None,
                )
            };
            let (l, d) = addr.split_once('@')?;
            (!l.is_empty() && !d.is_empty() && !addr.chars().any(char::is_whitespace))
                .then(|| ParticipantRef::new(addr, name, role))
        })
        .collect()
}

fn split_unquoted(input: &str, delim: char) -> Vec<String> {
    let (mut out, mut cur, mut q, mut esc) = (Vec::new(), String::new(), false, false);
    for ch in input.chars() {
        if esc {
            cur.push(ch);
            esc = false;
        } else if q && ch == '\\' {
            esc = true;
        } else if ch == '"' {
            q = !q;
            cur.push(ch);
        } else if ch == delim && !q {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
    }
    out.push(cur);
    out
}

#[must_use]
pub fn extract_message_ids(raw: &str) -> Vec<String> {
    let (mut ids, mut rest) = (Vec::new(), raw);
    while let Some(s) = rest.find('<') {
        let after = &rest[s + 1..];
        let Some(e) = after.find('>') else { break };
        if !after[..e].trim().is_empty() {
            ids.push(format!("<{}>", after[..e].trim().to_ascii_lowercase()));
        }
        rest = &after[e + 1..];
    }
    if ids.is_empty() && raw.trim().contains('@') {
        ids.push(format!("<{}>", raw.trim().to_ascii_lowercase()));
    }
    ids
}

#[must_use]
pub fn html_to_plain_text(html: &str) -> String {
    const BLOCK_END: &str = "p|div|tr|li|blockquote|section|article|h1|h2|h3|h4|h5|h6|table";
    let mut out = String::with_capacity(html.len().min(MAX_TEXT_PART_BYTES));
    let (bytes, mut i, mut skip) = (html.as_bytes(), 0usize, None::<&'static str>);
    while i < bytes.len() {
        if let Some(close) = skip {
            let n = close.as_bytes();
            let Some(p) = bytes[i..]
                .windows(n.len())
                .position(|w| w.eq_ignore_ascii_case(n))
            else {
                break;
            };
            i += p + n.len();
            skip = None;
        } else if html[i..].starts_with("<!--") {
            let Some(end) = html[i + 4..].find("-->") else {
                break;
            };
            i += end + 7;
        } else if bytes[i] == b'<' {
            let Some(end) = html[i..].find('>') else {
                break;
            };
            let inner = html[i + 1..i + end].trim();
            let tag = inner
                .trim_start_matches('/')
                .trim()
                .chars()
                .take_while(char::is_ascii_alphanumeric)
                .collect::<String>()
                .to_ascii_lowercase();
            match (inner.starts_with('/'), tag.as_str()) {
                (false, "script") => skip = Some("</script>"),
                (false, "style") => skip = Some("</style>"),
                (false, "head") => skip = Some("</head>"),
                (false, "br" | "hr") => out.push('\n'),
                (false, "li") => {
                    if !out.ends_with('\n') && !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str("- ");
                }
                (true, t) if BLOCK_END.split('|').any(|b| b == t) && !out.ends_with('\n') => {
                    out.push('\n')
                }
                (true, "td" | "th") if !out.ends_with(['\t', '\n']) && !out.is_empty() => {
                    out.push_str(" | ")
                }
                _ => {}
            }
            i += end + 1;
        } else if let Some(ch) = html[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    decode_html_entities(&out)
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let decoded = after.find(';').filter(|&s| s <= 10).and_then(|semi| {
            let e = &after[..semi];
            let s = match e {
                "nbsp" => Some(" ".to_string()),
                "amp" => Some("&".to_string()),
                "lt" => Some("<".to_string()),
                "gt" => Some(">".to_string()),
                "quot" => Some("\"".to_string()),
                "apos" => Some("'".to_string()),
                "mdash" => Some("—".to_string()),
                "ndash" => Some("–".to_string()),
                _ => e
                    .strip_prefix("#x")
                    .or_else(|| e.strip_prefix("#X"))
                    .and_then(|h| u32::from_str_radix(h, 16).ok())
                    .or_else(|| e.strip_prefix('#').and_then(|d| d.parse::<u32>().ok()))
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
            }?;
            Some((s, semi + 1))
        });
        if let Some((d, step)) = decoded {
            out.push_str(&d);
            rest = &after[step..];
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}
