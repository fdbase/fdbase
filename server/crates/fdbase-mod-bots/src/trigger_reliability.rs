//! Reliability primitives for `core.bots` autonomous duty triggers (C7):
//! - IANA timezone & DST-aware Cron scheduling (`chrono-tz`) with `FixedTimeRule::NoWildcard`,
//! - Host single-source-of-truth Chinese schedule summaries (8+ schedule classes),
//! - Quiet `(pass)` detection (excluding checklist/list items like `- lint (pass)`) and
//!   consecutive empty-run folding,
//! - Side-effect-aware (`acted`) tiered retry backoff (`1/5/15m`) vs manual retry & `setup_wait`,
//! - Overwrite-only `progress_note` (`<= 2,000` tokens) wrapped in nonce-fenced user tags.

use chrono::{DateTime, Datelike, Duration, LocalResult, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use fdbase_proto::AppError;
use fdbase_proto::dto::bots::{BotThreadMessageDto, BotTriggerRunDto};
use uuid::Uuid;

use crate::trigger_domain::{parse_cron_schedule_parts, validate_cron_expr};

/// Default IANA timezone when none is provided.
pub const DEFAULT_TRIGGER_TIME_ZONE: &str = "UTC";

/// Canonical quiet-pass status label.
pub const TRIGGER_STATUS_PASSED: &str = "passed";
/// Canonical authentication/setup wait status label.
pub const TRIGGER_STATUS_SETUP_WAIT: &str = "setup_wait";

/// Maximum allowed token budget for `bot_triggers.progress_note`.
pub const MAX_PROGRESS_NOTE_TOKENS: usize = 2_000;

/// Automatic retry backoff ladder in minutes for non-side-effect (`acted = false`) failures.
pub const RETRY_BACKOFF_MINUTES: [i64; 3] = [1, 5, 15];

/// Probe interval in hours when a trigger enters `setup_wait`.
pub const SETUP_WAIT_PROBE_HOURS: i64 = 24;

/// Recovery action planned after a trigger execution failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TriggerFailureRecovery {
    /// Automatically retry after a quiet backoff (`1m -> 5m -> 15m`).
    AutoRetry {
        next_attempt: i16,
        retry_not_before: DateTime<Utc>,
    },
    /// Stop automatic retries and require manual human retry (already `acted` or retries exhausted).
    ManualRetryRequired,
    /// Suspend schedule into `setup_wait` due to auth/login/credential failure; probe every 24h.
    SetupWait {
        reason: String,
        next_probe_at: DateTime<Utc>,
    },
}

/// Folded representation of trigger run history for UI & reporting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FoldedTriggerRunEntry {
    /// A single non-collapsed run record.
    Single(BotTriggerRunDto),
    /// Two or more consecutive quiet `(pass)` runs folded into one summary line.
    CollapsedPasses {
        count: usize,
        label: String,
        latest_started_at: DateTime<Utc>,
        earliest_started_at: DateTime<Utc>,
        run_ids: Vec<Uuid>,
    },
}

/// Validates and normalizes an IANA timezone name (defaults to `"UTC"` when omitted/empty).
pub fn validate_time_zone(raw: Option<&str>) -> Result<String, AppError> {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_TRIGGER_TIME_ZONE);
    let tz: Tz = candidate.parse().map_err(|_| {
        AppError::BadRequest(format!(
            "invalid IANA time_zone '{candidate}'; expected e.g. 'Asia/Shanghai' or 'UTC'"
        ))
    })?;
    Ok(tz.name().to_string())
}

/// Computes the next UTC execution timestamp strictly after `now` for a 5-field Cron expression
/// evaluated in an IANA `time_zone`, with explicit DST handling:
/// - **Spring-forward gap** (`LocalResult::None`): fixed wall-clock triggers fire once right after
///   the gap so the scheduled duty is not silently skipped;
/// - **Fall-back overlap** (`LocalResult::Ambiguous`): fixed-time triggers (`NoWildcard` on hour
///   and minute) fire once (earliest pass); stepped/wildcard triggers fire on both passes.
pub fn compute_next_cron_run_in_tz(
    expr: &str,
    tz_name: &str,
    now: DateTime<Utc>,
) -> Result<DateTime<Utc>, AppError> {
    let normalized = validate_cron_expr(expr)?;
    let parts: Vec<&str> = normalized.split_whitespace().collect();
    let schedule = parse_cron_schedule_parts(&parts)?;
    let tz: Tz = tz_name
        .parse()
        .map_err(|_| AppError::BadRequest(format!("invalid IANA time_zone '{tz_name}'")))?;

    let is_fixed_time = !schedule.hours.is_wildcard && !schedule.minutes.is_wildcard;
    let now_local = now.with_timezone(&tz);
    let lookback_local = (now - Duration::hours(2)).with_timezone(&tz);
    let start_naive = lookback_local
        .naive_local()
        .date()
        .and_hms_opt(lookback_local.hour(), lookback_local.minute(), 0)
        .ok_or_else(|| AppError::Internal("failed computing base local cron timestamp".into()))?;
    let ambiguity_cutoff = now_local.naive_local() + Duration::hours(2);

    // Start 2 hours before `now` in local wall time so ambiguous fall-back second passes (whose
    // local clock is earlier than `now_local` while their UTC instant is after `now`) are found,
    // and track the earliest UTC instant across the ambiguity window.
    let mut candidate = start_naive;
    let mut best_utc: Option<DateTime<Utc>> = None;
    let max_year = now_local.year() + 5;

    while candidate.year() <= max_year {
        if let Some(best) = best_utc
            && candidate > ambiguity_cutoff
        {
            return Ok(best);
        }

        let month = candidate.month() as usize;
        if !schedule.months.matches(month) {
            candidate = advance_naive_month(candidate)?;
            continue;
        }

        let dom = candidate.day() as usize;
        let dow = candidate.weekday().num_days_from_sunday() as usize;
        let day_matches =
            if !schedule.days_of_month.is_wildcard && !schedule.days_of_week.is_wildcard {
                schedule.days_of_month.matches(dom) || schedule.days_of_week.matches(dow)
            } else {
                schedule.days_of_month.matches(dom) && schedule.days_of_week.matches(dow)
            };
        if !day_matches {
            candidate = advance_naive_day(candidate)?;
            continue;
        }

        let hour = candidate.hour() as usize;
        if !schedule.hours.matches(hour) {
            candidate = advance_naive_hour(candidate)?;
            continue;
        }

        let minute = candidate.minute() as usize;
        if !schedule.minutes.matches(minute) {
            candidate += Duration::minutes(1);
            continue;
        }

        if let Some(resolved_utc) = resolve_local_candidate(&tz, candidate, now, is_fixed_time) {
            best_utc = Some(best_utc.map_or(resolved_utc, |cur| cur.min(resolved_utc)));
            if candidate > ambiguity_cutoff {
                return Ok(best_utc.unwrap_or(resolved_utc));
            }
        }

        candidate += Duration::minutes(1);
    }

    if let Some(best) = best_utc {
        return Ok(best);
    }

    Err(AppError::BadRequest(format!(
        "cron_expr '{expr}' in '{tz_name}' has no matching execution date within the next 5 years"
    )))
}

fn resolve_local_candidate(
    tz: &Tz,
    naive: chrono::NaiveDateTime,
    now: DateTime<Utc>,
    is_fixed_time: bool,
) -> Option<DateTime<Utc>> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => {
            let utc = dt.with_timezone(&Utc);
            (utc > now).then_some(utc)
        }
        LocalResult::Ambiguous(earliest, latest) => {
            let earliest_utc = earliest.with_timezone(&Utc);
            if earliest_utc > now {
                return Some(earliest_utc);
            }
            if !is_fixed_time {
                let latest_utc = latest.with_timezone(&Utc);
                if latest_utc > now {
                    return Some(latest_utc);
                }
            }
            None
        }
        LocalResult::None => {
            // Spring-forward non-existent local wall time: for fixed-time schedules, fire once at
            // the first valid post-gap instant (typically +60m, probed minute-by-minute up to 3h).
            if !is_fixed_time {
                return None;
            }
            for offset_min in 1..=180 {
                let probed = naive + Duration::minutes(offset_min);
                if let LocalResult::Single(dt) = tz.from_local_datetime(&probed) {
                    let utc = dt.with_timezone(&Utc);
                    return (utc > now).then_some(utc);
                }
            }
            None
        }
    }
}

/// Produces the host single-source-of-truth Chinese schedule summary for a trigger.
#[must_use]
pub fn describe_trigger_schedule_zh(
    kind: &str,
    cron_expr: Option<&str>,
    event_type: Option<&str>,
    time_zone: &str,
) -> String {
    match kind {
        "cron" => match cron_expr {
            Some(expr) if !expr.trim().is_empty() => describe_cron_schedule_zh(expr, time_zone),
            _ => format!("未设置定时计划（{time_zone}）"),
        },
        "event" => match event_type.unwrap_or("") {
            "file.ingested" => "事件触发 · 文件入库完成".to_string(),
            "table.row_created" => "事件触发 · 数据表新增记录".to_string(),
            "webhook.received" => "事件触发 · 收到外部 Webhook".to_string(),
            "page.updated" => "事件触发 · 知识页更新".to_string(),
            other if !other.is_empty() => format!("事件触发 · {other}"),
            _ => "事件触发".to_string(),
        },
        _ => "手动触发".to_string(),
    }
}

/// Produces a natural Chinese summary for standard 5-field Cron expressions across 8+ schedule
/// classes: every-minute, every-N-minutes, hourly, every-N-hours, daily, weekdays, weekends,
/// weekly, monthly, and custom fallback.
#[must_use]
pub fn describe_cron_schedule_zh(expr: &str, tz_name: &str) -> String {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return format!("自定义计划 {expr}（{tz_name}）");
    }
    let (min_s, hour_s, dom_s, mon_s, dow_s) = (parts[0], parts[1], parts[2], parts[3], parts[4]);

    if mon_s == "*" && dom_s == "*" && dow_s == "*" {
        // 1. Every minute
        if min_s == "*" && hour_s == "*" {
            return format!("每分钟（{tz_name}）");
        }
        // 2. Every N minutes
        if let Some(step) = min_s.strip_prefix("*/").and_then(|s| s.parse::<u32>().ok())
            && hour_s == "*"
        {
            return format!("每 {step} 分钟（{tz_name}）");
        }
        // 3. Hourly
        if let Ok(min) = min_s.parse::<u32>()
            && hour_s == "*"
        {
            return if min == 0 {
                format!("每小时整点（{tz_name}）")
            } else {
                format!("每小时第 {min:02} 分（{tz_name}）")
            };
        }
        // 4. Every N hours
        if let Ok(min) = min_s.parse::<u32>()
            && let Some(step) = hour_s
                .strip_prefix("*/")
                .and_then(|s| s.parse::<u32>().ok())
        {
            return format!("每 {step} 小时 {min:02} 分（{tz_name}）");
        }
        // 5. Daily at HH:MM
        if let (Ok(min), Ok(hour)) = (min_s.parse::<u32>(), hour_s.parse::<u32>()) {
            return format!("每天 {hour:02}:{min:02}（{tz_name}）");
        }
    }

    if let (Ok(min), Ok(hour)) = (min_s.parse::<u32>(), hour_s.parse::<u32>())
        && mon_s == "*"
    {
        if dom_s == "*" && dow_s != "*" {
            // 6. Weekdays
            if dow_s == "1-5" {
                return format!("每个工作日 {hour:02}:{min:02}（{tz_name}）");
            }
            // 7. Weekends
            if matches!(dow_s, "0,6" | "6,0" | "6,7" | "7,6") {
                return format!("每周末 {hour:02}:{min:02}（{tz_name}）");
            }
            // 8. Weekly specific weekday(s)
            if let Some(days) = format_zh_weekdays(dow_s) {
                return format!("每周{days} {hour:02}:{min:02}（{tz_name}）");
            }
        }
        // 9. Monthly on specific day of month
        if dow_s == "*"
            && let Ok(dom) = dom_s.parse::<u32>()
        {
            return format!("每月 {dom} 日 {hour:02}:{min:02}（{tz_name}）");
        }
    }

    // 10. Custom fallback
    format!("自定义计划 {}（{tz_name}）", parts.join(" "))
}

fn format_zh_weekdays(dow_s: &str) -> Option<String> {
    let mut labels = Vec::new();
    for seg in dow_s.split(',') {
        let num = seg.parse::<u32>().ok()?;
        let ch = match num {
            0 | 7 => "日",
            1 => "一",
            2 => "二",
            3 => "三",
            4 => "四",
            5 => "五",
            6 => "六",
            _ => return None,
        };
        if !labels.contains(&ch) {
            labels.push(ch);
        }
    }
    if labels.is_empty() {
        None
    } else {
        Some(labels.join("、"))
    }
}

/// Detects whether a bot reply represents a quiet `(pass)` completion.
///
/// Matches empty replies, standalone `(pass)`, or trailing `(pass)` at the end of a non-list
/// message, while explicitly excluding Markdown list/checklist items such as `- lint (pass)`,
/// `* test (pass)`, or `1. build (pass)`.
#[must_use]
pub fn is_quiet_pass_reply(content: &str) -> bool {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.eq_ignore_ascii_case("(pass)") {
        return true;
    }

    let Some(last_line) = trimmed
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
    else {
        return true;
    };

    if is_markdown_list_line(last_line) {
        return false;
    }

    let lower = last_line.to_ascii_lowercase();
    lower == "(pass)" || lower.ends_with(" (pass)") || lower.ends_with("。(pass)")
}

fn is_markdown_list_line(line: &str) -> bool {
    if line.starts_with("- ") || line.starts_with("* ") || line.starts_with("+ ") {
        return true;
    }
    let digits_len = line.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len > 0 {
        let rest = &line[digits_len..];
        if rest.starts_with(". ") || rest.starts_with(") ") {
            return true;
        }
    }
    false
}

/// Folds consecutive quiet-pass runs (`status == "passed"`) of length `>= 2` into a single
/// collapsed summary entry `值班巡检 · <name>（N 次无异常）`.
#[must_use]
pub fn fold_consecutive_pass_runs(
    trigger_name: &str,
    runs: &[BotTriggerRunDto],
) -> Vec<FoldedTriggerRunEntry> {
    let mut result = Vec::with_capacity(runs.len());
    let mut idx = 0;

    while idx < runs.len() {
        if runs[idx].status == TRIGGER_STATUS_PASSED {
            let start = idx;
            while idx < runs.len() && runs[idx].status == TRIGGER_STATUS_PASSED {
                idx += 1;
            }
            let slice = &runs[start..idx];
            if slice.len() >= 2 {
                let latest = slice
                    .iter()
                    .map(|r| r.started_at)
                    .max()
                    .unwrap_or(slice[0].started_at);
                let earliest = slice
                    .iter()
                    .map(|r| r.started_at)
                    .min()
                    .unwrap_or(slice[0].started_at);
                result.push(FoldedTriggerRunEntry::CollapsedPasses {
                    count: slice.len(),
                    label: format!("值班巡检 · {trigger_name}（{} 次无异常）", slice.len()),
                    latest_started_at: latest,
                    earliest_started_at: earliest,
                    run_ids: slice.iter().map(|r| r.id).collect(),
                });
            } else {
                result.push(FoldedTriggerRunEntry::Single(slice[0].clone()));
            }
        } else {
            result.push(FoldedTriggerRunEntry::Single(runs[idx].clone()));
            idx += 1;
        }
    }

    result
}

/// Returns `true` if `err_msg` indicates an authentication, login, or provider setup failure
/// that should pause scheduled retries into `setup_wait` instead of burning short retries.
#[must_use]
pub fn is_auth_or_setup_error(err_msg: &str) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("unauthenticated")
        || lower.contains("invalid api key")
        || lower.contains("api key")
        || lower.contains("token expired")
        || lower.contains("not logged in")
        || lower.contains("authentication")
        || lower.contains("provider not configured")
}

/// Plans failure recovery based on whether side-effects already occurred (`acted`), retry count,
/// and error classification.
#[must_use]
pub fn plan_trigger_failure_recovery(
    acted: bool,
    current_attempt: i16,
    error_msg: &str,
    now: DateTime<Utc>,
) -> TriggerFailureRecovery {
    if is_auth_or_setup_error(error_msg) {
        return TriggerFailureRecovery::SetupWait {
            reason: format!("鉴权或配置待修复：{error_msg}"),
            next_probe_at: now + Duration::hours(SETUP_WAIT_PROBE_HOURS),
        };
    }

    if acted {
        return TriggerFailureRecovery::ManualRetryRequired;
    }

    let attempt_idx = usize::try_from(current_attempt.max(0)).unwrap_or(usize::MAX);
    if let Some(&delay_mins) = RETRY_BACKOFF_MINUTES.get(attempt_idx) {
        TriggerFailureRecovery::AutoRetry {
            next_attempt: current_attempt.saturating_add(1),
            retry_not_before: now + Duration::minutes(delay_mins),
        }
    } else {
        TriggerFailureRecovery::ManualRetryRequired
    }
}

/// Heuristically detects whether posted bot messages indicate a mutating/external tool action
/// was already executed during this trigger turn.
#[must_use]
pub fn detect_acted_from_messages(messages: &[BotThreadMessageDto]) -> bool {
    messages.iter().any(|msg| {
        if msg.sender_type != "bot" {
            return false;
        }
        msg.content.contains("\"tool_name\"")
            || msg.content.contains("\"status\":\"succeeded\"")
            || msg.content.contains("\"status\":\"executed\"")
            || msg.content.contains("<!--fdbase:trace:")
    })
}

/// Estimates token count conservatively for mixed ASCII/CJK text (`progress_note` budget guard).
#[must_use]
pub fn estimate_token_count(text: &str) -> usize {
    let mut non_ascii_chars = 0usize;
    let mut non_ascii_bytes = 0usize;
    for ch in text.chars() {
        if !ch.is_ascii() {
            non_ascii_chars += 1;
            non_ascii_bytes += ch.len_utf8();
        }
    }
    let ascii_bytes = text.len().saturating_sub(non_ascii_bytes);
    non_ascii_chars + ascii_bytes.div_ceil(4)
}

/// Validates an overwrite-only `progress_note` (`<= 2,000` tokens, rejected with 400 on overflow
/// instead of silently truncating).
pub fn validate_progress_note(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let estimated = estimate_token_count(trimmed);
    if estimated > MAX_PROGRESS_NOTE_TOKENS {
        return Err(AppError::BadRequest(format!(
            "progress_note exceeds maximum limit of {MAX_PROGRESS_NOTE_TOKENS} tokens (estimated {estimated}); please rewrite concisely"
        )));
    }
    Ok(trimmed.to_string())
}

/// Wraps a trigger's `progress_note` inside a nonce-fenced XML tag for user-side prompt injection
/// (keeping `<system>` frozen for Prompt Cache preservation).
#[must_use]
pub fn wrap_progress_note_with_nonce(note: &str, nonce: &str) -> String {
    let trimmed = note.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let sanitized = trimmed
        .replace(nonce, "[NONCE_REDACTED]")
        .replace("</progress_note", "&lt;/progress_note");
    format!("<progress_note nonce=\"{nonce}\">\n{sanitized}\n</progress_note>")
}

fn advance_naive_month(dt: chrono::NaiveDateTime) -> Result<chrono::NaiveDateTime, AppError> {
    let (year, month) = if dt.month() == 12 {
        (dt.year() + 1, 1)
    } else {
        (dt.year(), dt.month() + 1)
    };
    NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .ok_or_else(|| AppError::Internal("failed advancing local cron month".into()))
}

fn advance_naive_day(dt: chrono::NaiveDateTime) -> Result<chrono::NaiveDateTime, AppError> {
    dt.date()
        .succ_opt()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .ok_or_else(|| AppError::Internal("failed advancing local cron day".into()))
}

fn advance_naive_hour(dt: chrono::NaiveDateTime) -> Result<chrono::NaiveDateTime, AppError> {
    let truncated = dt - Duration::minutes(i64::from(dt.minute()));
    Ok(truncated + Duration::hours(1))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::{OrgId, SpaceId};

    use super::*;

    fn sample_run(status: &str, mins_ago: i64) -> BotTriggerRunDto {
        let now = Utc
            .with_ymd_and_hms(2026, 6, 15, 12, 0, 0)
            .single()
            .unwrap_or_else(Utc::now);
        BotTriggerRunDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            trigger_id: Uuid::new_v4(),
            bot_id: Uuid::new_v4(),
            thread_id: None,
            status: status.to_string(),
            trigger_source: "cron".to_string(),
            summary: String::new(),
            output_message_id: None,
            error_message: None,
            acted: false,
            started_at: now - Duration::minutes(mins_ago),
            finished_at: Some(now - Duration::minutes(mins_ago)),
        }
    }

    #[test]
    fn dst_spring_forward_and_fall_back_schedule_behavior() -> Result<(), Box<dyn std::error::Error>>
    {
        // America/New_York spring forward on 2026-03-08: 02:00 jumps to 03:00 EDT (UTC-4).
        // 06:30 UTC == 01:30 EST. Fixed trigger at 02:30 local falls in the gap -> fires at 03:00 EDT (07:00 UTC).
        let before_gap = Utc
            .with_ymd_and_hms(2026, 3, 8, 6, 30, 0)
            .single()
            .unwrap_or_else(Utc::now);
        let next_spring =
            compute_next_cron_run_in_tz("30 2 * * *", "America/New_York", before_gap)?;
        assert_eq!(
            next_spring,
            Utc.with_ymd_and_hms(2026, 3, 8, 7, 0, 0)
                .single()
                .unwrap_or(next_spring)
        );

        // America/New_York fall back on 2026-11-01: 01:00..02:00 happens twice (05:00 UTC EDT and 06:00 UTC EST).
        // At 05:31 UTC (just after 01:30 EDT), a fixed-time 01:30 trigger must NOT fire again at 06:30 UTC;
        // it must advance to 2026-11-02 01:30 EST (06:30 UTC next day).
        let after_first_pass = Utc
            .with_ymd_and_hms(2026, 11, 1, 5, 31, 0)
            .single()
            .unwrap_or_else(Utc::now);
        let next_fixed_fall =
            compute_next_cron_run_in_tz("30 1 * * *", "America/New_York", after_first_pass)?;
        assert_eq!(
            next_fixed_fall,
            Utc.with_ymd_and_hms(2026, 11, 2, 6, 30, 0)
                .single()
                .unwrap_or(next_fixed_fall)
        );

        // By contrast, a stepped trigger (`*/30 * * * *`) fires on BOTH passes (06:00 UTC).
        let next_step_fall =
            compute_next_cron_run_in_tz("*/30 * * * *", "America/New_York", after_first_pass)?;
        assert_eq!(
            next_step_fall,
            Utc.with_ymd_and_hms(2026, 11, 1, 6, 0, 0)
                .single()
                .unwrap_or(next_step_fall)
        );

        Ok(())
    }

    #[test]
    fn chinese_schedule_summary_covers_eight_plus_classes() {
        assert_eq!(
            describe_cron_schedule_zh("* * * * *", "Asia/Shanghai"),
            "每分钟（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("*/15 * * * *", "Asia/Shanghai"),
            "每 15 分钟（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("0 * * * *", "UTC"),
            "每小时整点（UTC）"
        );
        assert_eq!(
            describe_cron_schedule_zh("30 */2 * * *", "Asia/Shanghai"),
            "每 2 小时 30 分（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("0 9 * * *", "Asia/Shanghai"),
            "每天 09:00（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("30 8 * * 1-5", "Asia/Shanghai"),
            "每个工作日 08:30（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("0 10 * * 0,6", "Asia/Shanghai"),
            "每周末 10:00（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("0 18 * * 1,3,5", "Asia/Shanghai"),
            "每周一、三、五 18:00（Asia/Shanghai）"
        );
        assert_eq!(
            describe_cron_schedule_zh("0 9 1 * *", "Asia/Shanghai"),
            "每月 1 日 09:00（Asia/Shanghai）"
        );
    }

    #[test]
    fn quiet_pass_detection_excludes_list_items_and_folds_three_consecutive_passes() {
        assert!(is_quiet_pass_reply(""));
        assert!(is_quiet_pass_reply("   "));
        assert!(is_quiet_pass_reply("(pass)"));
        assert!(is_quiet_pass_reply("(PASS)"));
        assert!(is_quiet_pass_reply("今日巡检无异常 (pass)"));
        assert!(is_quiet_pass_reply("检查完毕。\n(pass)"));

        // Must NOT false-positive on checklist / bullet items
        assert!(!is_quiet_pass_reply("- lint (pass)"));
        assert!(!is_quiet_pass_reply("* unit tests (pass)"));
        assert!(!is_quiet_pass_reply("1. build (pass)"));
        assert!(!is_quiet_pass_reply("巡检清单：\n- lint (pass)"));
        assert!(!is_quiet_pass_reply("发现 1 条高危告警，请立即处理。"));

        // 3 consecutive passes collapse into 1 entry
        let runs = vec![
            sample_run(TRIGGER_STATUS_PASSED, 10),
            sample_run(TRIGGER_STATUS_PASSED, 20),
            sample_run(TRIGGER_STATUS_PASSED, 30),
            sample_run("succeeded", 40),
        ];
        let folded = fold_consecutive_pass_runs("磁盘监控", &runs);
        assert_eq!(folded.len(), 2);
        match &folded[0] {
            FoldedTriggerRunEntry::CollapsedPasses { count, label, .. } => {
                assert_eq!(*count, 3);
                assert_eq!(label, "值班巡检 · 磁盘监控（3 次无异常）");
            }
            FoldedTriggerRunEntry::Single(_) => panic!("expected collapsed pass entry"),
        }
    }

    #[test]
    fn failure_recovery_retries_unacted_1m_5m_15m_and_blocks_auto_retry_when_acted() {
        let now = Utc
            .with_ymd_and_hms(2026, 6, 15, 10, 0, 0)
            .single()
            .unwrap_or_else(Utc::now);

        // acted = false -> 1m, 5m, 15m, then manual
        assert_eq!(
            plan_trigger_failure_recovery(false, 0, "timeout", now),
            TriggerFailureRecovery::AutoRetry {
                next_attempt: 1,
                retry_not_before: now + Duration::minutes(1),
            }
        );
        assert_eq!(
            plan_trigger_failure_recovery(false, 1, "timeout", now),
            TriggerFailureRecovery::AutoRetry {
                next_attempt: 2,
                retry_not_before: now + Duration::minutes(5),
            }
        );
        assert_eq!(
            plan_trigger_failure_recovery(false, 2, "timeout", now),
            TriggerFailureRecovery::AutoRetry {
                next_attempt: 3,
                retry_not_before: now + Duration::minutes(15),
            }
        );
        assert_eq!(
            plan_trigger_failure_recovery(false, 3, "timeout", now),
            TriggerFailureRecovery::ManualRetryRequired
        );

        // acted = true -> NEVER auto-retry
        assert_eq!(
            plan_trigger_failure_recovery(true, 0, "upstream 500 after write", now),
            TriggerFailureRecovery::ManualRetryRequired
        );

        // Auth failure -> setup_wait (24h probe)
        assert!(matches!(
            plan_trigger_failure_recovery(false, 0, "HTTP 401 unauthorized: invalid api key", now),
            TriggerFailureRecovery::SetupWait { .. }
        ));
    }

    #[test]
    fn progress_note_rejects_over_2000_tokens_and_fences_with_nonce() {
        assert!(validate_progress_note("上次已排查到节点 A，下次继续检查磁盘。").is_ok());

        let oversized = "巡".repeat(MAX_PROGRESS_NOTE_TOKENS + 1);
        let err = validate_progress_note(&oversized);
        assert!(matches!(err, Err(AppError::BadRequest(_))));

        let wrapped =
            wrap_progress_note_with_nonce("note with </progress_note> and abc123", "abc123");
        assert!(wrapped.starts_with("<progress_note nonce=\"abc123\">"));
        assert!(wrapped.contains("[NONCE_REDACTED]"));
        assert!(!wrapped.contains("and abc123"));
        assert!(wrapped.contains("&lt;/progress_note"));
    }
}
