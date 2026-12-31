//! Minimal async Tokio TCP clients for IMAP (`LOGIN`, `SELECT`, `FETCH` RFC822, `LOGOUT`)
//! and SMTP (`EHLO`, `AUTH PLAIN`, `MAIL FROM`, `RCPT TO`, `DATA`, `QUIT`).

use std::time::Duration;

use base64::Engine;
use chrono::Utc;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use uuid::Uuid;

use crate::threading::extract_bare_email;

/// Default network timeout for IMAP/SMTP operations.
pub const DEFAULT_IO_TIMEOUT: Duration = Duration::from_secs(15);

/// Default maximum RFC 822 message size accepted from IMAP (`32 MiB`).
pub const DEFAULT_MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

/// Errors returned by IMAP/SMTP TCP protocol operations.
#[derive(Debug, Error)]
pub enum ProtocolIoError {
    #[error("invalid protocol input: {0}")]
    InvalidInput(String),

    #[error("failed connecting to {addr}: {source}")]
    Connect {
        addr: String,
        #[source]
        source: std::io::Error,
    },

    #[error("{operation} timed out after {timeout_ms}ms")]
    Timeout {
        operation: &'static str,
        timeout_ms: u128,
    },

    #[error("I/O failure during {operation}: {source}")]
    Io {
        operation: &'static str,
        #[source]
        source: std::io::Error,
    },

    #[error("IMAP authentication failed: {0}")]
    ImapAuthFailed(String),

    #[error("IMAP protocol error: {0}")]
    ImapProtocol(String),

    #[error("SMTP authentication failed: {0}")]
    SmtpAuthFailed(String),

    #[error("SMTP protocol error (code {code:?}): {message}")]
    SmtpProtocol { code: Option<u16>, message: String },
}

/// Connection configuration for [`ImapClient`].
#[derive(Debug, Clone)]
pub struct ImapConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub mailbox: String,
    pub timeout: Duration,
    pub max_message_bytes: usize,
}

impl ImapConfig {
    #[must_use]
    pub fn new(
        host: impl Into<String>,
        port: u16,
        username: impl Into<String>,
        password: impl Into<String>,
    ) -> Self {
        Self {
            host: host.into(),
            port,
            username: username.into(),
            password: password.into(),
            mailbox: "INBOX".to_string(),
            timeout: DEFAULT_IO_TIMEOUT,
            max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
        }
    }
}

/// Raw RFC 822 message fetched from IMAP.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedImapMessage {
    pub seq: u32,
    pub raw_rfc822: Vec<u8>,
}

/// Minimal async Tokio TCP IMAP client.
#[derive(Debug, Clone)]
pub struct ImapClient {
    config: ImapConfig,
}

impl ImapClient {
    #[must_use]
    pub fn new(config: ImapConfig) -> Self {
        Self { config }
    }

    /// Connects to the configured IMAP server, logs in, selects the mailbox, fetches up to
    /// `limit` latest RFC 822 messages, and logs out cleanly.
    pub async fn fetch_inbox(
        &self,
        mailbox_override: Option<&str>,
        limit: usize,
    ) -> Result<Vec<FetchedImapMessage>, ProtocolIoError> {
        let mailbox = mailbox_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.config.mailbox);

        reject_crlf("imap.host", &self.config.host)?;
        reject_crlf("imap.username", &self.config.username)?;
        reject_crlf("imap.password", &self.config.password)?;
        reject_crlf("imap.mailbox", mailbox)?;

        let addr = format!("{}:{}", self.config.host, self.config.port);
        let stream = with_timeout(
            self.config.timeout,
            "imap connect",
            TcpStream::connect(&addr),
        )
        .await
        .map_err(|err| match err {
            ProtocolIoError::Io { source, .. } => ProtocolIoError::Connect { addr, source },
            other => other,
        })?;

        let mut reader = BufReader::new(stream);
        let mut tag_seq: u32 = 0;

        // 1. Read untagged server greeting (* OK ...)
        let greeting = read_line_timeout(&mut reader, self.config.timeout, "imap greeting").await?;
        if !greeting.starts_with("* OK") && !greeting.starts_with("* PREAUTH") {
            return Err(ProtocolIoError::ImapProtocol(format!(
                "unexpected IMAP greeting: {}",
                greeting.trim()
            )));
        }

        // 2. LOGIN
        if !greeting.starts_with("* PREAUTH") {
            let tag = next_imap_tag(&mut tag_seq);
            let cmd = format!(
                "{tag} LOGIN \"{}\" \"{}\"\r\n",
                imap_escape_quoted(&self.config.username),
                imap_escape_quoted(&self.config.password)
            );
            write_all_timeout(
                reader.get_mut(),
                cmd.as_bytes(),
                self.config.timeout,
                "imap login",
            )
            .await?;

            let (_, status, detail) =
                read_imap_until_tagged(&mut reader, &tag, self.config.timeout, "imap login")
                    .await?;
            if status != "OK" {
                return Err(ProtocolIoError::ImapAuthFailed(detail));
            }
        }

        // 3. SELECT <mailbox>
        let select_tag = next_imap_tag(&mut tag_seq);
        let select_cmd = format!(
            "{select_tag} SELECT \"{}\"\r\n",
            imap_escape_quoted(mailbox)
        );
        write_all_timeout(
            reader.get_mut(),
            select_cmd.as_bytes(),
            self.config.timeout,
            "imap select",
        )
        .await?;

        let (untagged, status, detail) =
            read_imap_until_tagged(&mut reader, &select_tag, self.config.timeout, "imap select")
                .await?;
        if status != "OK" {
            return Err(ProtocolIoError::ImapProtocol(format!(
                "SELECT {mailbox} failed ({status}): {detail}"
            )));
        }

        let exists = untagged
            .iter()
            .filter_map(|line| parse_imap_exists(line))
            .next_back()
            .unwrap_or(0);

        if exists == 0 || limit == 0 {
            let _ = send_imap_logout(&mut reader, &mut tag_seq, self.config.timeout).await;
            return Ok(Vec::new());
        }

        let limit_u32 = u32::try_from(limit).unwrap_or(u32::MAX);
        let start = exists.saturating_sub(limit_u32).saturating_add(1).max(1);

        // 4. FETCH <start>:<exists> (RFC822)
        let fetch_tag = next_imap_tag(&mut tag_seq);
        let fetch_cmd = format!("{fetch_tag} FETCH {start}:{exists} (RFC822)\r\n");
        write_all_timeout(
            reader.get_mut(),
            fetch_cmd.as_bytes(),
            self.config.timeout,
            "imap fetch",
        )
        .await?;

        let messages = self
            .read_imap_fetch_responses(&mut reader, &fetch_tag)
            .await?;

        // 5. LOGOUT (best effort)
        let _ = send_imap_logout(&mut reader, &mut tag_seq, self.config.timeout).await;
        Ok(messages)
    }

    async fn read_imap_fetch_responses(
        &self,
        reader: &mut BufReader<TcpStream>,
        tag: &str,
    ) -> Result<Vec<FetchedImapMessage>, ProtocolIoError> {
        let mut messages = Vec::new();
        let tag_prefix = format!("{tag} ");

        loop {
            let line = read_line_timeout(reader, self.config.timeout, "imap fetch line").await?;
            let trimmed = line.trim_end_matches(['\r', '\n']);

            if let Some(rest) = trimmed.strip_prefix(&tag_prefix) {
                let mut parts = rest.splitn(2, ' ');
                let status = parts.next().unwrap_or("").to_ascii_uppercase();
                let detail = parts.next().unwrap_or("").to_string();
                if status != "OK" {
                    return Err(ProtocolIoError::ImapProtocol(format!(
                        "FETCH failed ({status}): {detail}"
                    )));
                }
                break;
            }

            if let Some((seq, literal_len)) = parse_imap_fetch_literal_header(trimmed) {
                if literal_len > self.config.max_message_bytes {
                    return Err(ProtocolIoError::ImapProtocol(format!(
                        "IMAP literal size {literal_len} exceeds limit {}",
                        self.config.max_message_bytes
                    )));
                }

                let mut raw_rfc822 = vec![0u8; literal_len];
                read_exact_timeout(
                    reader,
                    &mut raw_rfc822,
                    self.config.timeout,
                    "imap fetch literal",
                )
                .await?;

                // Consume trailing line after the literal (typically ")\r\n").
                let _closing =
                    read_line_timeout(reader, self.config.timeout, "imap fetch literal close")
                        .await?;

                messages.push(FetchedImapMessage { seq, raw_rfc822 });
            }
        }

        Ok(messages)
    }
}

/// Connection configuration for [`SmtpClient`].
#[derive(Debug, Clone)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub ehlo_domain: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub from_address: String,
    pub timeout: Duration,
}

impl SmtpConfig {
    #[must_use]
    pub fn new(host: impl Into<String>, port: u16, from_address: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            port,
            ehlo_domain: "localhost".to_string(),
            username: None,
            password: None,
            from_address: from_address.into(),
            timeout: DEFAULT_IO_TIMEOUT,
        }
    }
}

/// Structured outbound email payload to format as RFC 5322 and send via SMTP.
#[derive(Debug, Clone)]
pub struct OutboundEmail {
    pub from: Option<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub subject: String,
    pub body_text: String,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub message_id: Option<String>,
}

/// Receipt returned after an SMTP server accepts an email (`250 OK`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmtpSendReceipt {
    pub message_id: String,
    pub raw_rfc5322: Vec<u8>,
    pub server_response: String,
}

/// Formats an [`OutboundEmail`] into a canonical RFC 5322 message with threading headers.
pub fn build_rfc5322_message(
    email: &OutboundEmail,
    default_from: &str,
    ehlo_domain: &str,
) -> Result<(String, Vec<u8>), ProtocolIoError> {
    let from = email
        .from
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_from.trim());
    if from.is_empty() {
        return Err(ProtocolIoError::InvalidInput(
            "sender 'from' address must not be empty".to_string(),
        ));
    }
    if email.to.is_empty() {
        return Err(ProtocolIoError::InvalidInput(
            "at least one 'to' recipient is required".to_string(),
        ));
    }

    reject_crlf("from", from)?;
    reject_crlf("subject", &email.subject)?;
    reject_crlf("ehlo_domain", ehlo_domain)?;
    for rcpt in email.to.iter().chain(email.cc.iter()) {
        if rcpt.trim().is_empty() {
            return Err(ProtocolIoError::InvalidInput(
                "recipient address must not be empty".to_string(),
            ));
        }
        reject_crlf("recipient", rcpt)?;
    }

    let message_id = match email.message_id.as_deref().map(str::trim) {
        Some(existing) if !existing.is_empty() => {
            reject_crlf("message_id", existing)?;
            wrap_angle_brackets(existing)
        }
        _ => format!("<{}@{}>", Uuid::new_v4(), ehlo_domain),
    };

    let mut out = String::new();
    out.push_str(&format!("Message-ID: {message_id}\r\n"));
    out.push_str(&format!("Date: {}\r\n", Utc::now().to_rfc2822()));
    out.push_str(&format!("From: {from}\r\n"));
    out.push_str(&format!("To: {}\r\n", email.to.join(", ")));
    if !email.cc.is_empty() {
        out.push_str(&format!("Cc: {}\r\n", email.cc.join(", ")));
    }
    out.push_str(&format!("Subject: {}\r\n", email.subject));

    if let Some(ref reply_to) = email.in_reply_to {
        let trimmed = reply_to.trim();
        if !trimmed.is_empty() {
            reject_crlf("in_reply_to", trimmed)?;
            out.push_str(&format!(
                "In-Reply-To: {}\r\n",
                wrap_angle_brackets(trimmed)
            ));
        }
    }

    if !email.references.is_empty() {
        let mut formatted_refs = Vec::with_capacity(email.references.len());
        for reference in &email.references {
            let trimmed = reference.trim();
            if !trimmed.is_empty() {
                reject_crlf("references", trimmed)?;
                formatted_refs.push(wrap_angle_brackets(trimmed));
            }
        }
        if !formatted_refs.is_empty() {
            out.push_str(&format!("References: {}\r\n", formatted_refs.join(" ")));
        }
    }

    out.push_str("MIME-Version: 1.0\r\n");
    out.push_str("Content-Type: text/plain; charset=utf-8\r\n");
    out.push_str("Content-Transfer-Encoding: 8bit\r\n");
    out.push_str("\r\n");

    let normalized_body = normalize_crlf(&email.body_text);
    out.push_str(&normalized_body);
    if !out.ends_with("\r\n") {
        out.push_str("\r\n");
    }

    Ok((message_id, out.into_bytes()))
}

/// Minimal async Tokio TCP SMTP client.
#[derive(Debug, Clone)]
pub struct SmtpClient {
    config: SmtpConfig,
}

impl SmtpClient {
    #[must_use]
    pub fn new(config: SmtpConfig) -> Self {
        Self { config }
    }

    /// Sends an [`OutboundEmail`] via SMTP (`EHLO`, optional `AUTH PLAIN`, `MAIL FROM`,
    /// `RCPT TO`, `DATA`, `QUIT`) and returns the accepted [`SmtpSendReceipt`].
    pub async fn send(&self, email: &OutboundEmail) -> Result<SmtpSendReceipt, ProtocolIoError> {
        reject_crlf("smtp.host", &self.config.host)?;
        reject_crlf("smtp.ehlo_domain", &self.config.ehlo_domain)?;

        let (message_id, raw_rfc5322) =
            build_rfc5322_message(email, &self.config.from_address, &self.config.ehlo_domain)?;

        let envelope_from = extract_bare_email(
            email
                .from
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&self.config.from_address),
        );
        reject_crlf("envelope_from", &envelope_from)?;

        let recipients: Vec<String> = email
            .to
            .iter()
            .chain(email.cc.iter())
            .map(|r| extract_bare_email(r))
            .collect();

        let addr = format!("{}:{}", self.config.host, self.config.port);
        let stream = with_timeout(
            self.config.timeout,
            "smtp connect",
            TcpStream::connect(&addr),
        )
        .await
        .map_err(|err| match err {
            ProtocolIoError::Io { source, .. } => ProtocolIoError::Connect { addr, source },
            other => other,
        })?;

        let mut reader = BufReader::new(stream);

        // 1. Server greeting (220)
        let (code, msg) =
            read_smtp_response(&mut reader, self.config.timeout, "smtp greeting").await?;
        if code != 220 {
            return Err(ProtocolIoError::SmtpProtocol {
                code: Some(code),
                message: format!("unexpected greeting: {msg}"),
            });
        }

        // 2. EHLO
        let ehlo_cmd = format!("EHLO {}\r\n", self.config.ehlo_domain);
        write_all_timeout(
            reader.get_mut(),
            ehlo_cmd.as_bytes(),
            self.config.timeout,
            "smtp ehlo",
        )
        .await?;
        let (code, msg) = read_smtp_response(&mut reader, self.config.timeout, "smtp ehlo").await?;
        if code != 250 {
            return Err(ProtocolIoError::SmtpProtocol {
                code: Some(code),
                message: format!("EHLO rejected: {msg}"),
            });
        }

        // 3. Optional AUTH PLAIN
        if let (Some(user), Some(pass)) = (
            self.config.username.as_deref().filter(|s| !s.is_empty()),
            self.config.password.as_deref().filter(|s| !s.is_empty()),
        ) {
            reject_crlf("smtp.username", user)?;
            reject_crlf("smtp.password", pass)?;
            let mut auth_raw = Vec::with_capacity(user.len() + pass.len() + 2);
            auth_raw.push(0);
            auth_raw.extend_from_slice(user.as_bytes());
            auth_raw.push(0);
            auth_raw.extend_from_slice(pass.as_bytes());
            let b64 = base64::engine::general_purpose::STANDARD.encode(auth_raw);
            let auth_cmd = format!("AUTH PLAIN {b64}\r\n");
            write_all_timeout(
                reader.get_mut(),
                auth_cmd.as_bytes(),
                self.config.timeout,
                "smtp auth plain",
            )
            .await?;
            let (code, msg) =
                read_smtp_response(&mut reader, self.config.timeout, "smtp auth plain").await?;
            if code != 235 {
                return Err(ProtocolIoError::SmtpAuthFailed(format!(
                    "code {code}: {msg}"
                )));
            }
        }

        // 4. MAIL FROM
        let mail_from_cmd = format!("MAIL FROM:<{envelope_from}>\r\n");
        write_all_timeout(
            reader.get_mut(),
            mail_from_cmd.as_bytes(),
            self.config.timeout,
            "smtp mail from",
        )
        .await?;
        let (code, msg) =
            read_smtp_response(&mut reader, self.config.timeout, "smtp mail from").await?;
        if code != 250 {
            return Err(ProtocolIoError::SmtpProtocol {
                code: Some(code),
                message: format!("MAIL FROM rejected: {msg}"),
            });
        }

        // 5. RCPT TO
        for rcpt in &recipients {
            let rcpt_cmd = format!("RCPT TO:<{rcpt}>\r\n");
            write_all_timeout(
                reader.get_mut(),
                rcpt_cmd.as_bytes(),
                self.config.timeout,
                "smtp rcpt to",
            )
            .await?;
            let (code, msg) =
                read_smtp_response(&mut reader, self.config.timeout, "smtp rcpt to").await?;
            if code != 250 && code != 251 {
                return Err(ProtocolIoError::SmtpProtocol {
                    code: Some(code),
                    message: format!("RCPT TO <{rcpt}> rejected: {msg}"),
                });
            }
        }

        // 6. DATA
        write_all_timeout(
            reader.get_mut(),
            b"DATA\r\n",
            self.config.timeout,
            "smtp data",
        )
        .await?;
        let (code, msg) = read_smtp_response(&mut reader, self.config.timeout, "smtp data").await?;
        if code != 354 {
            return Err(ProtocolIoError::SmtpProtocol {
                code: Some(code),
                message: format!("DATA rejected: {msg}"),
            });
        }

        let mut wire_data = dot_stuff_smtp_data(&raw_rfc5322);
        if !wire_data.ends_with(b"\r\n") {
            wire_data.extend_from_slice(b"\r\n");
        }
        wire_data.extend_from_slice(b".\r\n");

        write_all_timeout(
            reader.get_mut(),
            &wire_data,
            self.config.timeout,
            "smtp data payload",
        )
        .await?;
        let (code, server_response) =
            read_smtp_response(&mut reader, self.config.timeout, "smtp data commit").await?;
        if code != 250 {
            return Err(ProtocolIoError::SmtpProtocol {
                code: Some(code),
                message: format!("DATA commit rejected: {server_response}"),
            });
        }

        // 7. QUIT (best-effort)
        let _ = write_all_timeout(
            reader.get_mut(),
            b"QUIT\r\n",
            self.config.timeout,
            "smtp quit",
        )
        .await;
        let _ = read_smtp_response(&mut reader, self.config.timeout, "smtp quit").await;

        Ok(SmtpSendReceipt {
            message_id,
            raw_rfc5322,
            server_response,
        })
    }
}

fn next_imap_tag(seq: &mut u32) -> String {
    *seq = seq.saturating_add(1);
    format!("A{:04}", *seq)
}

fn imap_escape_quoted(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '"') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

async fn send_imap_logout(
    reader: &mut BufReader<TcpStream>,
    tag_seq: &mut u32,
    timeout: Duration,
) -> Result<(), ProtocolIoError> {
    let tag = next_imap_tag(tag_seq);
    let cmd = format!("{tag} LOGOUT\r\n");
    write_all_timeout(reader.get_mut(), cmd.as_bytes(), timeout, "imap logout").await?;
    let _ = read_imap_until_tagged(reader, &tag, timeout, "imap logout").await;
    Ok(())
}

async fn read_imap_until_tagged(
    reader: &mut BufReader<TcpStream>,
    tag: &str,
    timeout: Duration,
    op: &'static str,
) -> Result<(Vec<String>, String, String), ProtocolIoError> {
    let mut untagged = Vec::new();
    let prefix = format!("{tag} ");
    loop {
        let line = read_line_timeout(reader, timeout, op).await?;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some(rest) = trimmed.strip_prefix(&prefix) {
            let mut parts = rest.splitn(2, ' ');
            let status = parts.next().unwrap_or("").to_ascii_uppercase();
            let detail = parts.next().unwrap_or("").to_string();
            return Ok((untagged, status, detail));
        }
        untagged.push(trimmed.to_string());
    }
}

fn parse_imap_exists(line: &str) -> Option<u32> {
    // Format: "* 5 EXISTS"
    let mut tokens = line.split_whitespace();
    if tokens.next()? != "*" {
        return None;
    }
    let count: u32 = tokens.next()?.parse().ok()?;
    let label = tokens.next()?;
    if label.eq_ignore_ascii_case("EXISTS") {
        Some(count)
    } else {
        None
    }
}

fn parse_imap_fetch_literal_header(line: &str) -> Option<(u32, usize)> {
    // Format: "* 1 FETCH (RFC822 {123}" or "* 1 FETCH (UID 42 RFC822 {123}"
    let mut tokens = line.split_whitespace();
    if tokens.next()? != "*" {
        return None;
    }
    let seq: u32 = tokens.next()?.parse().ok()?;
    let cmd = tokens.next()?;
    if !cmd.eq_ignore_ascii_case("FETCH") {
        return None;
    }
    let open_brace = line.rfind('{')?;
    let close_brace = line.rfind('}')?;
    if close_brace <= open_brace + 1 {
        return None;
    }
    let literal_len: usize = line[open_brace + 1..close_brace].trim().parse().ok()?;
    Some((seq, literal_len))
}

async fn read_smtp_response(
    reader: &mut BufReader<TcpStream>,
    timeout: Duration,
    op: &'static str,
) -> Result<(u16, String), ProtocolIoError> {
    let mut lines = Vec::new();
    let mut expected_code: Option<u16> = None;

    loop {
        let line = read_line_timeout(reader, timeout, op).await?;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.len() < 3 {
            return Err(ProtocolIoError::SmtpProtocol {
                code: None,
                message: format!("malformed SMTP response line: '{trimmed}'"),
            });
        }
        let code: u16 = trimmed[..3]
            .parse()
            .map_err(|_| ProtocolIoError::SmtpProtocol {
                code: None,
                message: format!("non-numeric SMTP code in '{trimmed}'"),
            })?;

        if let Some(prev) = expected_code {
            if prev != code {
                return Err(ProtocolIoError::SmtpProtocol {
                    code: Some(code),
                    message: format!("mismatched multi-line SMTP code ({prev} vs {code})"),
                });
            }
        } else {
            expected_code = Some(code);
        }

        let sep = trimmed.as_bytes().get(3).copied().unwrap_or(b' ');
        let text = trimmed.get(4..).unwrap_or("").trim();
        if !text.is_empty() {
            lines.push(text.to_string());
        }
        if sep == b' ' {
            return Ok((code, lines.join("\n")));
        }
        if sep != b'-' {
            return Err(ProtocolIoError::SmtpProtocol {
                code: Some(code),
                message: format!("invalid SMTP continuation separator in '{trimmed}'"),
            });
        }
    }
}

/// Applies RFC 5321 §4.5.2 transparency dot-stuffing to CRLF-delimited message bytes.
fn dot_stuff_smtp_data(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len() + 16);
    let mut at_line_start = true;
    for &b in raw {
        if at_line_start && b == b'.' {
            out.push(b'.');
        }
        out.push(b);
        at_line_start = b == b'\n';
    }
    out
}

fn normalize_crlf(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                let _ = chars.next();
            }
            out.push_str("\r\n");
        } else if ch == '\n' {
            out.push_str("\r\n");
        } else {
            out.push(ch);
        }
    }
    out
}

fn wrap_angle_brackets(id: &str) -> String {
    let cleaned = id.trim().trim_start_matches('<').trim_end_matches('>');
    format!("<{cleaned}>")
}

fn reject_crlf(field: &str, value: &str) -> Result<(), ProtocolIoError> {
    if value.contains('\r') || value.contains('\n') || value.contains('\0') {
        return Err(ProtocolIoError::InvalidInput(format!(
            "field '{field}' contains forbidden control characters"
        )));
    }
    Ok(())
}

async fn with_timeout<F, T>(
    timeout: Duration,
    operation: &'static str,
    fut: F,
) -> Result<T, ProtocolIoError>
where
    F: std::future::Future<Output = std::io::Result<T>>,
{
    match tokio::time::timeout(timeout, fut).await {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(source)) => Err(ProtocolIoError::Io { operation, source }),
        Err(_) => Err(ProtocolIoError::Timeout {
            operation,
            timeout_ms: timeout.as_millis(),
        }),
    }
}

async fn write_all_timeout(
    stream: &mut TcpStream,
    bytes: &[u8],
    timeout: Duration,
    operation: &'static str,
) -> Result<(), ProtocolIoError> {
    with_timeout(timeout, operation, async {
        stream.write_all(bytes).await?;
        stream.flush().await
    })
    .await
}

async fn read_line_timeout(
    reader: &mut BufReader<TcpStream>,
    timeout: Duration,
    operation: &'static str,
) -> Result<String, ProtocolIoError> {
    let mut line = String::new();
    let n = with_timeout(timeout, operation, reader.read_line(&mut line)).await?;
    if n == 0 {
        return Err(ProtocolIoError::Io {
            operation,
            source: std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "peer closed TCP connection unexpectedly",
            ),
        });
    }
    Ok(line)
}

async fn read_exact_timeout(
    reader: &mut BufReader<TcpStream>,
    buf: &mut [u8],
    timeout: Duration,
    operation: &'static str,
) -> Result<(), ProtocolIoError> {
    let _ = with_timeout(timeout, operation, reader.read_exact(buf)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;

    #[derive(Debug, Default)]
    struct CapturedSmtpMessage {
        ehlo: String,
        auth_plain: Option<String>,
        mail_from: String,
        rcpt_to: Vec<String>,
        data: String,
    }

    async fn spawn_mock_smtp_server(
        expected_user: &'static str,
        expected_pass: &'static str,
    ) -> Result<(u16, Arc<Mutex<Vec<CapturedSmtpMessage>>>), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let mut reader = BufReader::new(stream);
            let _ = reader
                .get_mut()
                .write_all(b"220 mock-smtp.local ESMTP Ready\r\n")
                .await;

            let mut msg = CapturedSmtpMessage::default();
            let mut line = String::new();
            loop {
                line.clear();
                let Ok(n) = reader.read_line(&mut line).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if let Some(domain) = trimmed.strip_prefix("EHLO ") {
                    msg.ehlo = domain.to_string();
                    let _ = reader
                        .get_mut()
                        .write_all(b"250-mock-smtp.local\r\n250 AUTH PLAIN\r\n")
                        .await;
                } else if let Some(b64) = trimmed.strip_prefix("AUTH PLAIN ") {
                    msg.auth_plain = Some(b64.to_string());
                    let expected = base64::engine::general_purpose::STANDARD
                        .encode(format!("\0{expected_user}\0{expected_pass}"));
                    if b64 == expected {
                        let _ = reader
                            .get_mut()
                            .write_all(b"235 2.7.0 Authentication successful\r\n")
                            .await;
                    } else {
                        let _ = reader
                            .get_mut()
                            .write_all(b"535 5.7.8 Authentication credentials invalid\r\n")
                            .await;
                    }
                } else if let Some(from) = trimmed.strip_prefix("MAIL FROM:") {
                    msg.mail_from = from.to_string();
                    let _ = reader.get_mut().write_all(b"250 OK\r\n").await;
                } else if let Some(rcpt) = trimmed.strip_prefix("RCPT TO:") {
                    msg.rcpt_to.push(rcpt.to_string());
                    let _ = reader.get_mut().write_all(b"250 OK\r\n").await;
                } else if trimmed == "DATA" {
                    let _ = reader
                        .get_mut()
                        .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                        .await;
                    let mut body = String::new();
                    loop {
                        line.clear();
                        let Ok(dn) = reader.read_line(&mut line).await else {
                            break;
                        };
                        if dn == 0 {
                            break;
                        }
                        if line == ".\r\n" || line == ".\n" {
                            break;
                        }
                        if let Some(unstuffed) = line.strip_prefix("..") {
                            body.push('.');
                            body.push_str(unstuffed);
                        } else {
                            body.push_str(&line);
                        }
                    }
                    msg.data = body;
                    let _ = reader
                        .get_mut()
                        .write_all(b"250 2.0.0 Queued as MOCK-MSG-1\r\n")
                        .await;
                } else if trimmed == "QUIT" {
                    let _ = reader.get_mut().write_all(b"221 Bye\r\n").await;
                    break;
                } else {
                    let _ = reader
                        .get_mut()
                        .write_all(b"500 Unrecognized command\r\n")
                        .await;
                }
            }

            captured_clone.lock().await.push(msg);
        });

        Ok((port, captured))
    }

    async fn spawn_mock_imap_server(
        expected_user: &'static str,
        expected_pass: &'static str,
        messages: Vec<Vec<u8>>,
    ) -> Result<u16, Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();

        tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let mut reader = BufReader::new(stream);
            let _ = reader
                .get_mut()
                .write_all(b"* OK mock-imap.local IMAP4rev1 ready\r\n")
                .await;

            let mut line = String::new();
            loop {
                line.clear();
                let Ok(n) = reader.read_line(&mut line).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
                let trimmed = line.trim_end_matches(['\r', '\n']);
                let mut parts = trimmed.splitn(3, ' ');
                let Some(tag) = parts.next() else {
                    continue;
                };
                let cmd = parts.next().unwrap_or("").to_ascii_uppercase();
                let rest = parts.next().unwrap_or("");

                match cmd.as_str() {
                    "LOGIN" => {
                        let expected = format!("\"{expected_user}\" \"{expected_pass}\"");
                        if rest == expected {
                            let resp = format!("{tag} OK LOGIN completed\r\n");
                            let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                        } else {
                            let resp = format!("{tag} NO Authentication failed\r\n");
                            let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                        }
                    }
                    "SELECT" => {
                        let resp = format!(
                            "* {} EXISTS\r\n{tag} OK [READ-WRITE] SELECT completed\r\n",
                            messages.len()
                        );
                        let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                    }
                    "FETCH" => {
                        for (idx, raw) in messages.iter().enumerate() {
                            let seq = idx + 1;
                            let header = format!("* {seq} FETCH (RFC822 {{{}}}\r\n", raw.len());
                            let _ = reader.get_mut().write_all(header.as_bytes()).await;
                            let _ = reader.get_mut().write_all(raw).await;
                            let _ = reader.get_mut().write_all(b")\r\n").await;
                        }
                        let done = format!("{tag} OK FETCH completed\r\n");
                        let _ = reader.get_mut().write_all(done.as_bytes()).await;
                    }
                    "LOGOUT" => {
                        let resp = format!("* BYE closing\r\n{tag} OK LOGOUT completed\r\n");
                        let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                        break;
                    }
                    _ => {
                        let resp = format!("{tag} BAD unknown command\r\n");
                        let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                    }
                }
            }
        });

        Ok(port)
    }

    #[tokio::test]
    async fn smtp_client_sends_with_auth_plain_threading_and_dot_stuffing()
    -> Result<(), Box<dyn std::error::Error>> {
        let (port, captured) = spawn_mock_smtp_server("bot@example.com", "s3cr3t").await?;

        let mut cfg = SmtpConfig::new("127.0.0.1", port, "bot@example.com");
        cfg.ehlo_domain = "fdbase.local".to_string();
        cfg.username = Some("bot@example.com".to_string());
        cfg.password = Some("s3cr3t".to_string());

        let client = SmtpClient::new(cfg);
        let receipt = client
            .send(&OutboundEmail {
                from: Some("FDBase Bot <bot@example.com>".to_string()),
                to: vec!["Alice <alice@example.com>".to_string()],
                cc: vec!["audit@example.com".to_string()],
                subject: "Re: Quarterly Audit".to_string(),
                body_text: "Line one\n.Leading dot line\nLine three".to_string(),
                in_reply_to: Some("<root-1@example.com>".to_string()),
                references: vec!["<root-1@example.com>".to_string()],
                message_id: Some("<reply-2@fdbase.local>".to_string()),
            })
            .await?;

        assert_eq!(receipt.message_id, "<reply-2@fdbase.local>");
        assert!(receipt.server_response.contains("MOCK-MSG-1"));

        // Allow server task a brief moment to push captured message.
        tokio::time::sleep(Duration::from_millis(20)).await;
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].ehlo, "fdbase.local");
        assert_eq!(msgs[0].mail_from, "<bot@example.com>");
        assert_eq!(
            msgs[0].rcpt_to,
            vec!["<alice@example.com>", "<audit@example.com>"]
        );
        assert!(msgs[0].data.contains("In-Reply-To: <root-1@example.com>"));
        assert!(msgs[0].data.contains("\r\n.Leading dot line\r\n"));
        Ok(())
    }

    #[tokio::test]
    async fn smtp_client_rejects_bad_auth_and_crlf_injection()
    -> Result<(), Box<dyn std::error::Error>> {
        let (port, _) = spawn_mock_smtp_server("bot@example.com", "good-pass").await?;
        let mut cfg = SmtpConfig::new("127.0.0.1", port, "bot@example.com");
        cfg.username = Some("bot@example.com".to_string());
        cfg.password = Some("wrong-pass".to_string());

        let client = SmtpClient::new(cfg.clone());
        let err = client
            .send(&OutboundEmail {
                from: None,
                to: vec!["alice@example.com".to_string()],
                cc: Vec::new(),
                subject: "Hello".to_string(),
                body_text: "Body".to_string(),
                in_reply_to: None,
                references: Vec::new(),
                message_id: None,
            })
            .await
            .err()
            .ok_or("expected SMTP auth failure")?;
        assert!(matches!(err, ProtocolIoError::SmtpAuthFailed(_)));

        let inject_err = client
            .send(&OutboundEmail {
                from: None,
                to: vec!["alice@example.com".to_string()],
                cc: Vec::new(),
                subject: "Bad\r\nBcc: evil@attacker.com".to_string(),
                body_text: "Body".to_string(),
                in_reply_to: None,
                references: Vec::new(),
                message_id: None,
            })
            .await
            .err()
            .ok_or("expected CRLF injection rejection")?;
        assert!(matches!(inject_err, ProtocolIoError::InvalidInput(_)));
        Ok(())
    }

    #[tokio::test]
    async fn imap_client_fetches_rfc822_messages_and_handles_auth_error()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw_1 = b"From: a@example.com\r\nTo: inbox@example.com\r\nSubject: First\r\nMessage-ID: <1@example.com>\r\n\r\nHello 1\r\n".to_vec();
        let raw_2 = b"From: b@example.com\r\nTo: inbox@example.com\r\nSubject: Re: First\r\nMessage-ID: <2@example.com>\r\nIn-Reply-To: <1@example.com>\r\n\r\nHello 2\r\n".to_vec();
        let port = spawn_mock_imap_server("inbox", "imap-pass", vec![raw_1.clone(), raw_2.clone()])
            .await?;

        let cfg = ImapConfig::new("127.0.0.1", port, "inbox", "imap-pass");
        let client = ImapClient::new(cfg);
        let fetched = client.fetch_inbox(None, 10).await?;

        assert_eq!(fetched.len(), 2);
        assert_eq!(fetched[0].seq, 1);
        assert_eq!(fetched[0].raw_rfc822, raw_1);
        assert_eq!(fetched[1].seq, 2);
        assert_eq!(fetched[1].raw_rfc822, raw_2);

        // Negative test: wrong password returns ImapAuthFailed cleanly.
        let bad_port = spawn_mock_imap_server("inbox", "imap-pass", Vec::new()).await?;
        let bad_client = ImapClient::new(ImapConfig::new("127.0.0.1", bad_port, "inbox", "nope"));
        let auth_err = bad_client
            .fetch_inbox(None, 5)
            .await
            .err()
            .ok_or("expected IMAP auth error")?;
        assert!(matches!(auth_err, ProtocolIoError::ImapAuthFailed(_)));
        Ok(())
    }

    #[tokio::test]
    async fn imap_client_enforces_clean_timeout_on_stalled_server()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        tokio::spawn(async move {
            let Ok((_stream, _)) = listener.accept().await else {
                return;
            };
            // Intentionally hold connection open without sending greeting.
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let mut cfg = ImapConfig::new("127.0.0.1", port, "u", "p");
        cfg.timeout = Duration::from_millis(80);
        let client = ImapClient::new(cfg);
        let err = client
            .fetch_inbox(None, 5)
            .await
            .err()
            .ok_or("expected timeout")?;
        assert!(matches!(err, ProtocolIoError::Timeout { .. }));
        Ok(())
    }
}
