//! Pure Sans-I/O calendar synchronization planner:
//! - Deterministic `sync_hash` computation
//! - Full-snapshot & incremental diffing on `(external_uid, COALESCE(recurrence_id, ''))`
//! - RFC 5545 `RECURRENCE-ID` master `exdates` merging
//! - Per-item fault isolation (malformed items are recorded without aborting the batch)
//! - Soft-deletion tombstones (`source_deleted_at`) & Full-Jitter backoff calculation.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::connector::{CanonicalEvent, DeletedEventKey, DeltaBatch, DeltaMode, ItemParseError};

/// Maximum title length accepted from remote feeds (truncated cleanly if longer).
const MAX_SYNC_TITLE_LEN: usize = 240;

/// Snapshot of an existing persisted event used by [`compute_sync_plan`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExistingEventFingerprint {
    pub external_uid: String,
    pub recurrence_id: Option<String>,
    pub sync_hash: Option<String>,
    pub remote_etag: Option<String>,
    pub is_deleted: bool,
}

/// Validated event paired with its canonical SHA-256 `sync_hash`, ready for upsert.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedUpsert {
    pub event: CanonicalEvent,
    pub sync_hash: String,
}

/// Result of Sans-I/O diff planning for a single sync pull.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncPlan {
    pub not_modified: bool,
    pub upserts: Vec<PlannedUpsert>,
    pub unchanged_count: usize,
    pub soft_deletes: Vec<DeletedEventKey>,
    pub item_errors: Vec<ItemParseError>,
}

/// Summary statistics returned after applying a [`SyncPlan`] to storage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SyncApplyStats {
    pub upserted: usize,
    pub unchanged: usize,
    pub soft_deleted: usize,
    pub item_errors: usize,
    pub not_modified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CompositeKey {
    external_uid: String,
    recurrence_id: String,
}

impl CompositeKey {
    fn new(external_uid: &str, recurrence_id: Option<&str>) -> Self {
        Self {
            external_uid: external_uid.to_string(),
            recurrence_id: recurrence_id.unwrap_or("").to_string(),
        }
    }
}

/// Computes a deterministic SHA-256 hex digest over all semantically meaningful fields of a
/// [`CanonicalEvent`] so unchanged items skip redundant PG17 writes and echo loops can be detected.
#[must_use]
pub fn compute_canonical_sync_hash(ev: &CanonicalEvent) -> String {
    let mut exdates = ev.exdates.clone();
    exdates.sort();
    exdates.dedup();
    let mut attendees = ev.attendees.clone();
    attendees.sort();
    attendees.dedup();
    let mut linked_uris = ev.linked_uris.clone();
    linked_uris.sort();
    linked_uris.dedup();

    let mut hasher = Sha256::new();
    let push_field = |h: &mut Sha256, label: &str, val: &str| {
        h.update(label.as_bytes());
        h.update(b"=");
        h.update((val.len() as u64).to_le_bytes());
        h.update(val.as_bytes());
        h.update(b"\n");
    };

    push_field(&mut hasher, "uid", &ev.external_uid);
    push_field(
        &mut hasher,
        "rid",
        ev.recurrence_id.as_deref().unwrap_or(""),
    );
    push_field(&mut hasher, "title", &ev.title);
    push_field(&mut hasher, "desc", &ev.description);
    push_field(&mut hasher, "loc", &ev.location);
    push_field(&mut hasher, "start", &ev.starts_at.to_rfc3339());
    push_field(&mut hasher, "end", &ev.ends_at.to_rfc3339());
    push_field(&mut hasher, "all_day", if ev.all_day { "1" } else { "0" });
    push_field(&mut hasher, "tz", &ev.timezone);
    push_field(&mut hasher, "rrule", ev.rrule.as_deref().unwrap_or(""));
    push_field(&mut hasher, "status", ev.status.as_str());
    push_field(&mut hasher, "transp", ev.transparency.as_str());
    push_field(&mut hasher, "exdates", &exdates.join("|"));
    push_field(&mut hasher, "attendees", &attendees.join("|"));
    push_field(&mut hasher, "uris", &linked_uris.join("|"));
    push_field(&mut hasher, "etag", ev.remote_etag.as_deref().unwrap_or(""));

    hex::encode(hasher.finalize())
}

/// Computes a pure Sans-I/O [`SyncPlan`] from existing persisted fingerprints and an incoming
/// [`DeltaBatch`].
///
/// Guarantees:
/// - `batch.not_modified == true` returns an empty no-op plan (zero upserts, zero tombstones).
/// - Malformed items are isolated into `plan.item_errors` and never abort valid siblings.
/// - Duplicate `(external_uid, recurrence_id)` entries keep the highest `sequence`.
/// - `RECURRENCE-ID` overrides automatically merge their recurrence slot into the matching master
///   event's `exdates` so recurring expansion never double-renders overridden instances.
/// - Missing items in `FullSnapshot` mode become soft-delete tombstones (protecting any UID that
///   failed to parse in the current batch so a transient bad item does not destroy an existing row).
#[must_use]
pub fn compute_sync_plan(existing: &[ExistingEventFingerprint], batch: &DeltaBatch) -> SyncPlan {
    if batch.not_modified {
        return SyncPlan {
            not_modified: true,
            upserts: Vec::new(),
            unchanged_count: existing.iter().filter(|e| !e.is_deleted).count(),
            soft_deletes: Vec::new(),
            item_errors: batch.item_errors.clone(),
        };
    }

    let mut item_errors = batch.item_errors.clone();
    let mut protected_uids: HashSet<String> = item_errors
        .iter()
        .filter_map(|e| e.external_uid.clone())
        .collect();

    // 1. Validate each incoming event independently (per-item fault isolation) and deduplicate
    //    by (external_uid, recurrence_id), keeping the highest SEQUENCE.
    let mut deduped: Vec<CanonicalEvent> = Vec::with_capacity(batch.upserts.len());
    let mut key_to_idx: HashMap<CompositeKey, usize> = HashMap::new();

    for raw in &batch.upserts {
        match validate_and_normalize_event(raw) {
            Ok(ev) => {
                let key = CompositeKey::new(&ev.external_uid, ev.recurrence_id.as_deref());
                if let Some(&idx) = key_to_idx.get(&key) {
                    let prev_seq = deduped[idx].sequence.unwrap_or(0);
                    let next_seq = ev.sequence.unwrap_or(0);
                    if next_seq >= prev_seq {
                        deduped[idx] = ev;
                    }
                } else {
                    key_to_idx.insert(key, deduped.len());
                    deduped.push(ev);
                }
            }
            Err(reason) => {
                let uid_opt = (!raw.external_uid.trim().is_empty())
                    .then(|| raw.external_uid.trim().to_string());
                if let Some(uid) = uid_opt.as_ref() {
                    protected_uids.insert(uid.clone());
                }
                item_errors.push(ItemParseError {
                    external_uid: uid_opt,
                    recurrence_id: raw.recurrence_id.clone(),
                    reason,
                });
            }
        }
    }

    // 2. Collect RECURRENCE-ID slots per UID and merge into matching master event's `exdates`.
    let mut overrides_by_uid: HashMap<String, Vec<String>> = HashMap::new();
    for ev in &deduped {
        if let Some(rid) = ev.recurrence_id.as_ref() {
            overrides_by_uid
                .entry(ev.external_uid.clone())
                .or_default()
                .push(rid.clone());
        }
    }
    for ev in &mut deduped {
        if ev.recurrence_id.is_none()
            && let Some(rids) = overrides_by_uid.get(&ev.external_uid)
        {
            let mut merged: BTreeSet<String> = ev.exdates.iter().cloned().collect();
            for rid in rids {
                merged.insert(rid.clone());
            }
            ev.exdates = merged.into_iter().collect();
        } else if ev.recurrence_id.is_some() {
            // RFC 5545 §3.8.4.4: overridden instances must not carry RRULE.
            ev.rrule = None;
        }
    }

    // 3. Index existing persisted fingerprints.
    let existing_map: HashMap<CompositeKey, &ExistingEventFingerprint> = existing
        .iter()
        .map(|fp| {
            (
                CompositeKey::new(&fp.external_uid, fp.recurrence_id.as_deref()),
                fp,
            )
        })
        .collect();

    // 4. Diff incoming events against existing fingerprints.
    let mut seen_keys: HashSet<CompositeKey> = HashSet::with_capacity(deduped.len());
    let mut upserts: Vec<PlannedUpsert> = Vec::new();
    let mut unchanged_count = 0usize;

    for ev in deduped {
        let key = CompositeKey::new(&ev.external_uid, ev.recurrence_id.as_deref());
        seen_keys.insert(key.clone());
        let hash = compute_canonical_sync_hash(&ev);

        if let Some(prev) = existing_map.get(&key)
            && !prev.is_deleted
            && prev.sync_hash.as_deref() == Some(hash.as_str())
        {
            unchanged_count += 1;
            continue;
        }

        upserts.push(PlannedUpsert {
            event: ev,
            sync_hash: hash,
        });
    }

    // 5. Compute soft-delete tombstones.
    let mut soft_deletes: Vec<DeletedEventKey> = Vec::new();
    match batch.mode {
        DeltaMode::FullSnapshot => {
            for fp in existing {
                if fp.is_deleted {
                    continue;
                }
                if protected_uids.contains(&fp.external_uid) {
                    continue;
                }
                let key = CompositeKey::new(&fp.external_uid, fp.recurrence_id.as_deref());
                if !seen_keys.contains(&key) {
                    soft_deletes.push(DeletedEventKey {
                        external_uid: fp.external_uid.clone(),
                        recurrence_id: fp.recurrence_id.clone(),
                    });
                }
            }
        }
        DeltaMode::Incremental => {
            let mut deleted_seen: HashSet<CompositeKey> = HashSet::new();
            for del in &batch.deletions {
                let key = CompositeKey::new(&del.external_uid, del.recurrence_id.as_deref());
                if deleted_seen.insert(key.clone())
                    && existing_map.get(&key).is_some_and(|fp| !fp.is_deleted)
                {
                    soft_deletes.push(del.clone());
                }
            }
        }
    }

    SyncPlan {
        not_modified: false,
        upserts,
        unchanged_count,
        soft_deletes,
        item_errors,
    }
}

fn validate_and_normalize_event(raw: &CanonicalEvent) -> Result<CanonicalEvent, String> {
    let uid = raw.external_uid.trim();
    if uid.is_empty() {
        return Err("missing required VEVENT UID".to_string());
    }
    if raw.ends_at <= raw.starts_at {
        return Err(format!(
            "event ends_at ({}) must be strictly after starts_at ({})",
            raw.ends_at, raw.starts_at
        ));
    }

    let trimmed_title = raw.title.trim();
    let title = if trimmed_title.is_empty() {
        "(Untitled)".to_string()
    } else if trimmed_title.chars().count() > MAX_SYNC_TITLE_LEN {
        trimmed_title.chars().take(MAX_SYNC_TITLE_LEN).collect()
    } else {
        trimmed_title.to_string()
    };

    let recurrence_id = raw
        .recurrence_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut normalized = raw.clone();
    normalized.external_uid = uid.to_string();
    normalized.recurrence_id = recurrence_id;
    normalized.title = title;
    if normalized.timezone.trim().is_empty() {
        normalized.timezone = "UTC".to_string();
    }
    Ok(normalized)
}

/// Computes Full-Jitter exponential backoff duration while honoring any upstream `Retry-After`
/// hint (bounded by `max_secs`). `jitter_unit` is clamped to `[0.0, 1.0]`.
#[must_use]
pub fn compute_backoff_delay(
    attempt: u32,
    retry_after: Option<Duration>,
    base_secs: u64,
    max_secs: u64,
    jitter_unit: f64,
) -> Duration {
    let safe_base = base_secs.max(1);
    let safe_max = max_secs.max(safe_base);
    let clamped_jitter = jitter_unit.clamp(0.0, 1.0);

    let shift = attempt.min(16);
    let exp_secs = safe_base.saturating_mul(1u64.checked_shl(shift).unwrap_or(u64::MAX));
    let capped_secs = exp_secs.min(safe_max);

    // Full jitter in [safe_base, capped_secs] so retries never spin at 0s.
    let spread = capped_secs.saturating_sub(safe_base);
    let jittered_secs = safe_base.saturating_add((spread as f64 * clamped_jitter).round() as u64);
    let jittered = Duration::from_secs(jittered_secs.min(safe_max));

    match retry_after {
        Some(ra) => {
            let capped_ra = ra.min(Duration::from_secs(safe_max));
            // Respect Retry-After as floor, adding up to 10% jitter to avoid thundering herd.
            let extra_ms = ((capped_ra.as_millis() as f64) * 0.1 * clamped_jitter).round() as u64;
            capped_ra
                .saturating_add(Duration::from_millis(extra_ms))
                .min(Duration::from_secs(safe_max))
        }
        None => jittered,
    }
}

#[cfg(test)]
mod tests {
    use chrono::{DateTime, TimeZone, Utc};
    use fdbase_proto::CalendarEventStatus;
    use fdbase_proto::dto::calendar::CalendarEventTransparency;

    use super::*;

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .ok_or_else(|| format!("invalid date {y}-{m}-{d} {hh}:{mm}"))
    }

    fn sample_event(uid: &str, rid: Option<&str>, title: &str) -> Result<CanonicalEvent, String> {
        Ok(CanonicalEvent {
            external_uid: uid.to_string(),
            recurrence_id: rid.map(str::to_string),
            title: title.to_string(),
            description: String::new(),
            location: String::new(),
            starts_at: utc(2026, 6, 1, 9, 0)?,
            ends_at: utc(2026, 6, 1, 10, 0)?,
            all_day: false,
            timezone: "UTC".to_string(),
            rrule: None,
            status: CalendarEventStatus::Confirmed,
            transparency: CalendarEventTransparency::Opaque,
            exdates: Vec::new(),
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            remote_etag: None,
            remote_href: None,
            sync_origin: Some("ics_subscription".to_string()),
            sequence: Some(0),
        })
    }

    #[test]
    fn isolates_malformed_items_and_computes_tombstones_and_recurrence_overrides()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut master = sample_event("series-1", None, "Weekly Sync")?;
        master.rrule = Some("FREQ=DAILY;COUNT=5".to_string());

        let mut override_ev = sample_event(
            "series-1",
            Some("2026-06-03T09:00:00Z"),
            "Weekly Sync (Moved)",
        )?;
        override_ev.starts_at = utc(2026, 6, 3, 14, 0)?;
        override_ev.ends_at = utc(2026, 6, 3, 15, 0)?;
        override_ev.rrule = Some("FREQ=DAILY".to_string()); // should be stripped on override

        // Bad event: ends_at <= starts_at -> must be isolated, not abort batch
        let mut bad_ev = sample_event("broken-uid", None, "Broken Range")?;
        bad_ev.ends_at = bad_ev.starts_at;

        // Unchanged existing event
        let steady = sample_event("steady-1", None, "Steady Event")?;
        let steady_hash = compute_canonical_sync_hash(&steady);

        let existing = vec![
            ExistingEventFingerprint {
                external_uid: "steady-1".to_string(),
                recurrence_id: None,
                sync_hash: Some(steady_hash),
                remote_etag: None,
                is_deleted: false,
            },
            ExistingEventFingerprint {
                external_uid: "vanished-1".to_string(),
                recurrence_id: None,
                sync_hash: Some("old-hash".to_string()),
                remote_etag: None,
                is_deleted: false,
            },
            // Existing row for broken-uid must NOT be tombstoned when broken-uid fails parsing
            ExistingEventFingerprint {
                external_uid: "broken-uid".to_string(),
                recurrence_id: None,
                sync_hash: Some("prev-good-hash".to_string()),
                remote_etag: None,
                is_deleted: false,
            },
        ];

        let batch = DeltaBatch {
            mode: DeltaMode::FullSnapshot,
            not_modified: false,
            upserts: vec![master, override_ev, bad_ev, steady],
            deletions: Vec::new(),
            item_errors: Vec::new(),
            next_cursor: None,
            used_url: None,
        };

        let plan = compute_sync_plan(&existing, &batch);
        assert!(!plan.not_modified);
        assert_eq!(plan.unchanged_count, 1);
        assert_eq!(plan.item_errors.len(), 1);
        assert_eq!(
            plan.item_errors[0].external_uid.as_deref(),
            Some("broken-uid")
        );
        // Master + override upserted; master exdates includes override's recurrence_id
        assert_eq!(plan.upserts.len(), 2);
        let planned_master = &plan.upserts[0].event;
        assert_eq!(planned_master.external_uid, "series-1");
        assert_eq!(planned_master.recurrence_id, None);
        assert_eq!(
            planned_master.exdates,
            vec!["2026-06-03T09:00:00Z".to_string()]
        );
        let planned_override = &plan.upserts[1].event;
        assert_eq!(planned_override.external_uid, "series-1");
        assert_eq!(
            planned_override.recurrence_id.as_deref(),
            Some("2026-06-03T09:00:00Z")
        );
        assert_eq!(planned_override.rrule, None);

        // Only vanished-1 is soft-deleted; broken-uid is protected
        assert_eq!(plan.soft_deletes.len(), 1);
        assert_eq!(plan.soft_deletes[0].external_uid, "vanished-1");
        Ok(())
    }

    #[test]
    fn not_modified_plan_performs_zero_upserts_and_zero_deletions() {
        let existing = vec![ExistingEventFingerprint {
            external_uid: "keep-me".to_string(),
            recurrence_id: None,
            sync_hash: Some("h".to_string()),
            remote_etag: None,
            is_deleted: false,
        }];
        let batch = DeltaBatch {
            mode: DeltaMode::FullSnapshot,
            not_modified: true,
            upserts: Vec::new(),
            deletions: Vec::new(),
            item_errors: Vec::new(),
            next_cursor: None,
            used_url: None,
        };
        let plan = compute_sync_plan(&existing, &batch);
        assert!(plan.not_modified);
        assert!(plan.upserts.is_empty());
        assert!(plan.soft_deletes.is_empty());
        assert_eq!(plan.unchanged_count, 1);
    }

    #[test]
    fn backoff_respects_retry_after_and_caps_at_max() {
        let d0 = compute_backoff_delay(0, None, 30, 3600, 0.5);
        assert_eq!(d0, Duration::from_secs(30));

        let d3 = compute_backoff_delay(3, None, 30, 3600, 1.0);
        assert_eq!(d3, Duration::from_secs(240));

        let ra = compute_backoff_delay(0, Some(Duration::from_secs(120)), 30, 3600, 0.5);
        assert_eq!(ra, Duration::from_secs(126));

        let capped = compute_backoff_delay(20, Some(Duration::from_secs(99999)), 30, 3600, 1.0);
        assert_eq!(capped, Duration::from_secs(3600));
    }
}
