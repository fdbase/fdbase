//! Cleanroom `.zip` bot archive importer & exporter (C17).
//!
//! Enforces `<= 5,000` files / `<= 500 MB`, hard-blocks 6 malicious archive classes
//! (`..` Zip Slip, symlinks, `> 500 MB`, `.env*`, `*key*`/`*.pem`, nested `.zip`) plus
//! `.git`/`node_modules`, supports per-bot partial rollback, and bundles `export-skill.md`.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::domain::{DEFAULT_HARNESS_ENGINE, validate_bot_slug};

pub const MAX_ARCHIVE_FILES: usize = 5_000;
pub const MAX_ARCHIVE_BYTES: u64 = 500 * 1024 * 1024;
pub const BOT_ARCHIVE_FORMAT_VERSION: u32 = 1;

const ZIP_LOCAL_SIG: u32 = 0x0403_4b50;
const ZIP_CD_SIG: u32 = 0x0201_4b50;
const ZIP_EOCD_SIG: u32 = 0x0605_4b50;
const ZIP_METHOD_STORED: u16 = 0;
const UNIX_TYPE_MASK: u32 = 0o170_000;
const UNIX_SYMLINK: u32 = 0o120_000;
const UNIX_REGULAR: u32 = 0o100_644;

/// Universal migration skill bundled into every exported bot archive.
pub const UNIVERSAL_EXPORT_SKILL_MD: &str = "\
# FDBase Bot Cleanroom Export Skill\n\n\
Export external AI bots into an FDBase cleanroom `.zip`:\n\
- `manifest.json` (`format_version: 1`, `bots[]`)\n\
- `bots/<slug>/bot.json` and `bots/<slug>/SYSTEM.md`\n\n\
## Strict Exclusions\n\
- NEVER include `.env*`, `*key*`, `*.pem`, Vault secrets, chat history, symlinks, `..`, nested `.zip`, `.git/`, or `node_modules/`.\n\
- Keep archive `<= 5,000` files and `<= 500 MB`.\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveRejectionKind {
    InvalidArchive,
    ZipSlip,
    Symlink,
    SizeLimitExceeded,
    FileCountExceeded,
    DotEnvFile,
    SecretKeyFile,
    NestedArchive,
    ForbiddenDirectory,
    UnsupportedCompression,
    ChecksumMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveCleanroomError {
    pub kind: ArchiveRejectionKind,
    pub entry: Option<String>,
    pub detail: String,
}

fn reject(kind: ArchiveRejectionKind, entry: Option<&str>, detail: &str) -> ArchiveCleanroomError {
    ArchiveCleanroomError {
        kind,
        entry: entry.map(str::to_string),
        detail: detail.to_string(),
    }
}

impl From<ArchiveCleanroomError> for AppError {
    fn from(e: ArchiveCleanroomError) -> Self {
        let loc = e.entry.map(|p| format!(" at '{p}'")).unwrap_or_default();
        Self::BadRequest(format!(
            "cleanroom archive rejected [{:?}]{loc}: {}",
            e.kind, e.detail
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExportedBotSpec {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default = "default_harness")]
    pub harness_engine: String,
    #[serde(default)]
    pub model_hint: Option<String>,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
}
fn default_harness() -> String {
    DEFAULT_HARNESS_ENGINE.to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotArchiveManifest {
    pub format_version: u32,
    pub exported_at: DateTime<Utc>,
    pub includes_chat_history: bool,
    pub includes_vault_secrets: bool,
    pub bots: Vec<ExportedBotSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BotImportOutcome {
    Imported { slug: String, bot_id: String },
    RolledBack { slug: String, reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotArchiveImportReport {
    pub total_files: usize,
    pub total_bytes: u64,
    pub imported_count: usize,
    pub rolled_back_count: usize,
    pub outcomes: Vec<BotImportOutcome>,
}

#[derive(Debug, Clone)]
pub struct CleanroomArchive {
    pub files: BTreeMap<String, Vec<u8>>,
    pub total_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct ZipEntrySpec {
    pub path: String,
    pub data: Vec<u8>,
    pub unix_mode: u32,
}
impl ZipEntrySpec {
    #[must_use]
    pub fn regular_file(path: impl Into<String>, data: Vec<u8>) -> Self {
        Self {
            path: path.into(),
            data,
            unix_mode: UNIX_REGULAR,
        }
    }
}

/// Exports bots into a cleanroom `.zip` with `manifest.json`, bot specs, and `export-skill.md`.
pub fn export_bots_archive(bots: &[ExportedBotSpec]) -> Result<Vec<u8>, AppError> {
    let mut normalized = Vec::with_capacity(bots.len());
    for bot in bots {
        let slug = validate_bot_slug(&bot.slug)?;
        let engine = if bot.harness_engine.trim().is_empty() {
            DEFAULT_HARNESS_ENGINE
        } else {
            bot.harness_engine.trim()
        };
        normalized.push(ExportedBotSpec {
            slug,
            name: bot.name.trim().into(),
            description: bot.description.clone(),
            harness_engine: engine.into(),
            model_hint: bot.model_hint.clone(),
            system_prompt: bot.system_prompt.clone(),
            capabilities: bot.capabilities.clone(),
        });
    }
    let manifest = BotArchiveManifest {
        format_version: BOT_ARCHIVE_FORMAT_VERSION,
        exported_at: Utc::now(),
        includes_chat_history: false,
        includes_vault_secrets: false,
        bots: normalized.clone(),
    };
    let m_bytes =
        serde_json::to_vec_pretty(&manifest).map_err(|e| AppError::Internal(e.to_string()))?;
    let mut entries = vec![
        ZipEntrySpec::regular_file("manifest.json", m_bytes),
        ZipEntrySpec::regular_file(
            "export-skill.md",
            UNIVERSAL_EXPORT_SKILL_MD.as_bytes().to_vec(),
        ),
    ];
    for bot in &normalized {
        let json = serde_json::to_vec_pretty(bot).map_err(|e| AppError::Internal(e.to_string()))?;
        entries.push(ZipEntrySpec::regular_file(
            format!("bots/{}/bot.json", bot.slug),
            json,
        ));
        entries.push(ZipEntrySpec::regular_file(
            format!("bots/{}/SYSTEM.md", bot.slug),
            bot.system_prompt.as_bytes().to_vec(),
        ));
    }
    write_stored_zip(&entries)
}

/// Pre-scans the full Central Directory and unpacks verified entries in cleanroom memory.
pub fn inspect_and_unpack_cleanroom(
    data: &[u8],
) -> Result<CleanroomArchive, ArchiveCleanroomError> {
    use ArchiveRejectionKind as K;
    if (data.len() as u64) > MAX_ARCHIVE_BYTES {
        return Err(reject(K::SizeLimitExceeded, None, "archive > 500 MB"));
    }
    let eocd = find_eocd(data).ok_or_else(|| reject(K::InvalidArchive, None, "missing EOCD"))?;
    let count = u16_le(data, eocd + 10)? as usize;
    let cd_size = u32_le(data, eocd + 12)? as usize;
    let cd_off = u32_le(data, eocd + 16)? as usize;
    if count > MAX_ARCHIVE_FILES {
        return Err(reject(K::FileCountExceeded, None, "entry count > 5,000"));
    }
    let cd_end = cd_off
        .checked_add(cd_size)
        .filter(|&e| e <= data.len())
        .ok_or_else(|| reject(K::InvalidArchive, None, "invalid CD bounds"))?;

    let mut records = Vec::with_capacity(count);
    let (mut cur, mut declared) = (cd_off, 0u64);
    for _ in 0..count {
        if cur + 46 > cd_end || u32_le(data, cur)? != ZIP_CD_SIG {
            return Err(reject(K::InvalidArchive, None, "corrupted CD header"));
        }
        let method = u16_le(data, cur + 10)?;
        let crc = u32_le(data, cur + 16)?;
        let comp = u64::from(u32_le(data, cur + 20)?);
        let uncomp = u64::from(u32_le(data, cur + 24)?);
        let nlen = u16_le(data, cur + 28)? as usize;
        let elen = u16_le(data, cur + 30)? as usize;
        let clen = u16_le(data, cur + 32)? as usize;
        let ext_attrs = u32_le(data, cur + 38)?;
        let loff = u32_le(data, cur + 42)? as usize;
        let next = cur + 46 + nlen + elen + clen;
        if next > cd_end {
            return Err(reject(K::InvalidArchive, None, "truncated CD entry"));
        }
        let name = std::str::from_utf8(&data[cur + 46..cur + 46 + nlen])
            .map_err(|_| reject(K::InvalidArchive, None, "non-UTF-8 name"))?;
        if ((ext_attrs >> 16) & UNIX_TYPE_MASK) == UNIX_SYMLINK {
            return Err(reject(K::Symlink, Some(name), "symlink forbidden"));
        }
        validate_entry_path(name)?;
        declared = declared
            .checked_add(uncomp.max(comp))
            .ok_or_else(|| reject(K::SizeLimitExceeded, Some(name), "size overflow"))?;
        if declared > MAX_ARCHIVE_BYTES {
            return Err(reject(K::SizeLimitExceeded, Some(name), "total > 500 MB"));
        }
        if method != ZIP_METHOD_STORED {
            return Err(reject(
                K::UnsupportedCompression,
                Some(name),
                "only STORED=0 supported",
            ));
        }
        records.push((name.to_string(), loff, comp as usize, crc));
        cur = next;
    }

    let (mut files, mut extracted) = (BTreeMap::new(), 0u64);
    for (name, loff, comp, crc) in records {
        if name.ends_with('/') {
            continue;
        }
        if loff + 30 > data.len() || u32_le(data, loff)? != ZIP_LOCAL_SIG {
            return Err(reject(
                K::InvalidArchive,
                Some(&name),
                "invalid local header",
            ));
        }
        let start =
            loff + 30 + u16_le(data, loff + 26)? as usize + u16_le(data, loff + 28)? as usize;
        let end = start
            .checked_add(comp)
            .filter(|&e| e <= data.len())
            .ok_or_else(|| reject(K::InvalidArchive, Some(&name), "truncated payload"))?;
        let payload = &data[start..end];
        if payload.starts_with(b"PK\x03\x04") || payload.starts_with(b"PK\x05\x06") {
            return Err(reject(K::NestedArchive, Some(&name), "nested ZIP magic"));
        }
        if crc32_ieee(payload) != crc {
            return Err(reject(K::ChecksumMismatch, Some(&name), "CRC-32 mismatch"));
        }
        extracted = extracted.saturating_add(payload.len() as u64);
        if extracted > MAX_ARCHIVE_BYTES {
            return Err(reject(
                K::SizeLimitExceeded,
                Some(&name),
                "extracted > 500 MB",
            ));
        }
        files.insert(name, payload.to_vec());
    }
    Ok(CleanroomArchive {
        files,
        total_bytes: extracted,
    })
}

/// Imports bots with per-bot partial rollback so one failing bot never breaks sibling bots.
pub fn import_bots_archive_with_rollback<A, R>(
    archive_bytes: &[u8],
    mut apply_bot: A,
    mut rollback_bot: R,
) -> Result<BotArchiveImportReport, AppError>
where
    A: FnMut(&ExportedBotSpec) -> Result<String, AppError>,
    R: FnMut(&str),
{
    let unpacked = inspect_and_unpack_cleanroom(archive_bytes)?;
    let specs = extract_bot_specs(&unpacked)?;
    let mut outcomes = Vec::with_capacity(specs.len());
    let (mut imported_count, mut rolled_back_count) = (0, 0);
    for spec in &specs {
        match validate_bot_slug(&spec.slug).and_then(|_| apply_bot(spec)) {
            Ok(bot_id) => {
                imported_count += 1;
                outcomes.push(BotImportOutcome::Imported {
                    slug: spec.slug.clone(),
                    bot_id,
                });
            }
            Err(err) => {
                rollback_bot(&spec.slug);
                rolled_back_count += 1;
                outcomes.push(BotImportOutcome::RolledBack {
                    slug: spec.slug.clone(),
                    reason: err.to_string(),
                });
            }
        }
    }
    Ok(BotArchiveImportReport {
        total_files: unpacked.files.len(),
        total_bytes: unpacked.total_bytes,
        imported_count,
        rolled_back_count,
        outcomes,
    })
}

fn extract_bot_specs(unpacked: &CleanroomArchive) -> Result<Vec<ExportedBotSpec>, AppError> {
    if let Some(raw) = unpacked.files.get("manifest.json") {
        let m: BotArchiveManifest = serde_json::from_slice(raw)
            .map_err(|e| AppError::BadRequest(format!("invalid manifest.json: {e}")))?;
        return Ok(m.bots);
    }
    let mut specs = Vec::new();
    for (path, data) in &unpacked.files {
        if path.starts_with("bots/") && path.ends_with("/bot.json") {
            let mut spec: ExportedBotSpec = serde_json::from_slice(data)
                .map_err(|e| AppError::BadRequest(format!("invalid '{path}': {e}")))?;
            let sys = format!("{}/SYSTEM.md", path.trim_end_matches("/bot.json"));
            if let Some(txt) = unpacked
                .files
                .get(&sys)
                .and_then(|b| std::str::from_utf8(b).ok())
            {
                spec.system_prompt = txt.into();
            }
            specs.push(spec);
        }
    }
    if specs.is_empty() {
        return Err(AppError::BadRequest(
            "archive contains no bot definitions".into(),
        ));
    }
    Ok(specs)
}

fn validate_entry_path(raw: &str) -> Result<(), ArchiveCleanroomError> {
    use ArchiveRejectionKind as K;
    let is_abs = raw.starts_with('/') || raw.starts_with('\\') || raw.contains('\\');
    if raw.is_empty()
        || raw.contains('\0')
        || is_abs
        || (raw.len() >= 2 && raw.as_bytes()[1] == b':')
    {
        return Err(reject(K::ZipSlip, Some(raw), "unsafe path"));
    }
    for seg in raw.split('/').filter(|s| !s.is_empty()) {
        if seg == ".." || seg == "." {
            return Err(reject(K::ZipSlip, Some(raw), "parent traversal"));
        }
        let lower = seg.to_ascii_lowercase();
        if lower == ".git" || lower == "node_modules" {
            return Err(reject(K::ForbiddenDirectory, Some(raw), "forbidden dir"));
        }
        if lower == ".env" || lower.starts_with(".env.") {
            return Err(reject(K::DotEnvFile, Some(raw), ".env* forbidden"));
        }
        if lower.contains("key")
            || [".pem", ".p12", ".pfx", ".jks"]
                .iter()
                .any(|e| lower.ends_with(e))
        {
            return Err(reject(K::SecretKeyFile, Some(raw), "key/pem forbidden"));
        }
        if [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar"]
            .iter()
            .any(|e| lower.ends_with(e))
        {
            return Err(reject(K::NestedArchive, Some(raw), "nested archive"));
        }
    }
    Ok(())
}

/// Writes a deterministic PKZIP (method 0 STORED) archive from `entries`.
pub fn write_stored_zip(entries: &[ZipEntrySpec]) -> Result<Vec<u8>, AppError> {
    let (mut out, mut cd) = (Vec::new(), Vec::new());
    for e in entries {
        let name = e.path.as_bytes();
        let nlen =
            u16::try_from(name.len()).map_err(|_| AppError::BadRequest("path too long".into()))?;
        let dlen = u32::try_from(e.data.len())
            .map_err(|_| AppError::BadRequest("entry > 4 GiB".into()))?;
        let loff =
            u32::try_from(out.len()).map_err(|_| AppError::BadRequest("archive > 4 GiB".into()))?;
        let crc = crc32_ieee(&e.data);
        let mut lhdr = [0u8; 30];
        lhdr[0..4].copy_from_slice(&ZIP_LOCAL_SIG.to_le_bytes());
        lhdr[4..6].copy_from_slice(&20u16.to_le_bytes());
        lhdr[14..18].copy_from_slice(&crc.to_le_bytes());
        lhdr[18..22].copy_from_slice(&dlen.to_le_bytes());
        lhdr[22..26].copy_from_slice(&dlen.to_le_bytes());
        lhdr[26..28].copy_from_slice(&nlen.to_le_bytes());
        out.extend_from_slice(&lhdr);
        out.extend_from_slice(name);
        out.extend_from_slice(&e.data);

        let mut chdr = [0u8; 46];
        chdr[0..4].copy_from_slice(&ZIP_CD_SIG.to_le_bytes());
        chdr[4..6].copy_from_slice(&((3u16 << 8) | 20u16).to_le_bytes());
        chdr[6..8].copy_from_slice(&20u16.to_le_bytes());
        chdr[16..20].copy_from_slice(&crc.to_le_bytes());
        chdr[20..24].copy_from_slice(&dlen.to_le_bytes());
        chdr[24..28].copy_from_slice(&dlen.to_le_bytes());
        chdr[28..30].copy_from_slice(&nlen.to_le_bytes());
        chdr[38..42].copy_from_slice(&(e.unix_mode << 16).to_le_bytes());
        chdr[42..46].copy_from_slice(&loff.to_le_bytes());
        cd.extend_from_slice(&chdr);
        cd.extend_from_slice(name);
    }
    let cd_off =
        u32::try_from(out.len()).map_err(|_| AppError::BadRequest("cd off overflow".into()))?;
    let cd_size =
        u32::try_from(cd.len()).map_err(|_| AppError::BadRequest("cd size overflow".into()))?;
    let cnt =
        u16::try_from(entries.len()).map_err(|_| AppError::BadRequest("count > u16".into()))?;
    out.extend_from_slice(&cd);
    let mut eocd = [0u8; 22];
    eocd[0..4].copy_from_slice(&ZIP_EOCD_SIG.to_le_bytes());
    eocd[8..10].copy_from_slice(&cnt.to_le_bytes());
    eocd[10..12].copy_from_slice(&cnt.to_le_bytes());
    eocd[12..16].copy_from_slice(&cd_size.to_le_bytes());
    eocd[16..20].copy_from_slice(&cd_off.to_le_bytes());
    out.extend_from_slice(&eocd);
    Ok(out)
}

fn find_eocd(data: &[u8]) -> Option<usize> {
    if data.len() < 22 {
        return None;
    }
    let min_pos = data.len().saturating_sub(22 + 65_535);
    let mut pos = data.len() - 22;
    loop {
        if u32_le(data, pos).ok() == Some(ZIP_EOCD_SIG) {
            return Some(pos);
        }
        if pos == min_pos {
            return None;
        }
        pos -= 1;
    }
}
fn u16_le(data: &[u8], off: usize) -> Result<u16, ArchiveCleanroomError> {
    let s = data
        .get(off..off + 2)
        .ok_or_else(|| reject(ArchiveRejectionKind::InvalidArchive, None, "EOF u16"))?;
    Ok(u16::from_le_bytes([s[0], s[1]]))
}
fn u32_le(data: &[u8], off: usize) -> Result<u32, ArchiveCleanroomError> {
    let s = data
        .get(off..off + 4)
        .ok_or_else(|| reject(ArchiveRejectionKind::InvalidArchive, None, "EOF u32"))?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}
fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320 & (crc & 1).wrapping_neg());
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_bot(slug: &str) -> ExportedBotSpec {
        ExportedBotSpec {
            slug: slug.into(),
            name: format!("Bot {slug}"),
            description: Some("Duty".into()),
            harness_engine: "zeroclaw".into(),
            model_hint: None,
            system_prompt: format!("You are {slug}."),
            capabilities: vec!["kb.read".into()],
        }
    }

    #[test]
    fn cleanroom_blocks_all_six_malicious_archive_classes() {
        use ArchiveRejectionKind as K;
        let z = |p: &str, d: &[u8]| {
            write_stored_zip(&[ZipEntrySpec::regular_file(p, d.to_vec())]).unwrap()
        };
        let err = |b: &[u8]| inspect_and_unpack_cleanroom(b).unwrap_err().kind;
        assert_eq!(err(&z("bots/../../etc/passwd", b"x")), K::ZipSlip);
        let sym = write_stored_zip(&[ZipEntrySpec {
            path: "bots/ops/link".into(),
            data: b"/etc/shadow".to_vec(),
            unix_mode: 0o120_777,
        }])
        .unwrap();
        assert_eq!(err(&sym), K::Symlink);
        let mut big = z("bots/ops/big.txt", b"tiny");
        let cd_off = u32_le(&big, find_eocd(&big).unwrap() + 16).unwrap() as usize;
        big[cd_off + 24..cd_off + 28].copy_from_slice(&((501 * 1024 * 1024) as u32).to_le_bytes());
        assert_eq!(err(&big), K::SizeLimitExceeded);
        let many: Vec<_> = (0..=MAX_ARCHIVE_FILES)
            .map(|i| ZipEntrySpec::regular_file(format!("bots/f{i}.txt"), vec![]))
            .collect();
        assert_eq!(err(&write_stored_zip(&many).unwrap()), K::FileCountExceeded);
        assert_eq!(err(&z("bots/ops/.env.production", b"S=1")), K::DotEnvFile);
        for bad in ["bots/ops/api_key.txt", "bots/ops/private.pem", "tls.key"] {
            assert_eq!(err(&z(bad, b"k")), K::SecretKeyFile);
        }
        let inner = z("a.txt", b"hi");
        assert_eq!(err(&z("bots/ops/nested.zip", &inner)), K::NestedArchive);
        assert_eq!(err(&z("bots/ops/disguised.dat", &inner)), K::NestedArchive);
    }

    #[test]
    fn single_bot_failure_rolls_back_locally_without_affecting_sibling_bots() {
        let archive = export_bots_archive(&[
            sample_bot("oncall-triage"),
            sample_bot("broken-bot"),
            sample_bot("daily-briefing"),
        ])
        .unwrap();
        let (mut ok, mut rb) = (Vec::new(), Vec::new());
        let rep = import_bots_archive_with_rollback(
            &archive,
            |s| {
                if s.slug == "broken-bot" {
                    Err(AppError::Conflict("dup".into()))
                } else {
                    ok.push(s.slug.clone());
                    Ok(s.slug.clone())
                }
            },
            |slug| rb.push(slug.to_string()),
        )
        .unwrap();
        assert_eq!((rep.imported_count, rep.rolled_back_count), (2, 1));
        assert_eq!(ok, vec!["oncall-triage", "daily-briefing"]);
        assert_eq!(rb, vec!["broken-bot"]);
    }

    #[test]
    fn export_and_reimport_roundtrip_bundles_export_skill_and_excludes_secrets() {
        let archive = export_bots_archive(&[sample_bot("oncall-triage")]).unwrap();
        let unpacked = inspect_and_unpack_cleanroom(&archive).unwrap();
        assert!(
            std::str::from_utf8(&unpacked.files["export-skill.md"])
                .unwrap()
                .contains(".env*")
        );
        let m: BotArchiveManifest =
            serde_json::from_slice(&unpacked.files["manifest.json"]).unwrap();
        assert!(!m.includes_chat_history && !m.includes_vault_secrets && m.bots.len() == 1);
    }
}
