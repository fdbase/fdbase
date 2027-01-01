//! Offline meeting transcript export and structured minutes/action-item JSON payload builder.
//!
//! **PIPL Compliance**: `enable_cross_meeting_voiceprint` is permanently hard-locked to `false`.
//! Speaker labels are strictly ephemeral per-session channel tags (`mic` / `system` / `speaker_n`)
//! and never persist biometric voiceprints across meetings.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::RecordingConsentMode;
use crate::recorder::AudioSegmentChunk;

/// Single timestamped offline transcript segment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSegment {
    pub segment_id: String,
    pub index: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    /// Audio track origin (`"mic"` | `"system"` | `"mixed"`).
    #[serde(default = "default_channel")]
    pub channel: String,
    /// Ephemeral session-local speaker label (e.g. `"我 (本机麦克风)"` or `"参会人 (系统音频)"`).
    #[serde(default)]
    pub speaker_label: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f32>,
}

fn default_channel() -> String {
    "mixed".to_string()
}

/// Complete offline meeting transcript export ready for preview, download, or summarization.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingTranscriptExport {
    pub session_id: String,
    pub title: String,
    pub consent_mode: RecordingConsentMode,
    pub enable_cross_meeting_voiceprint: bool,
    pub generated_at: String,
    pub duration_ms: u64,
    pub segment_count: usize,
    pub segments: Vec<TranscriptSegment>,
    pub markdown: String,
}

/// Extracted actionable task item mapped to FDBase Table rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingActionItem {
    pub title: String,
    pub owner: Option<String>,
    pub due_date: Option<String>,
    pub priority: String,
    pub status: String,
    pub source_segment_id: Option<String>,
}

/// Ready-to-dispatch structured meeting minutes payload for Wave 2 `MeetingsView`:
/// - `page_payload`: structured Markdown & frontmatter for saving into a FDBase Page
/// - `table_rows`: extracted action items formatted for batch insertion into a FDBase Table
/// - `memory_proposals`: concise distilled facts/decisions for MemoryHub review
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredMeetingMinutesPayload {
    pub session_id: String,
    pub title: String,
    pub space_slug: String,
    pub consent_mode: RecordingConsentMode,
    pub enable_cross_meeting_voiceprint: bool,
    pub generated_at: String,
    pub summary: String,
    pub decisions: Vec<String>,
    pub action_items: Vec<MeetingActionItem>,
    pub page_payload: Value,
    pub table_rows: Vec<Value>,
    pub memory_proposals: Vec<Value>,
}

/// Converts raw `AudioSegmentChunk` metadata into placeholder offline transcript segments when
/// local ASR text has not yet been attached, preserving exact timestamps.
pub fn segments_from_audio_chunks(chunks: &[AudioSegmentChunk]) -> Vec<TranscriptSegment> {
    let mut cursor_ms: u64 = 0;
    chunks
        .iter()
        .map(|c| {
            let start_ms = cursor_ms;
            let end_ms = cursor_ms.saturating_add(c.duration_ms);
            cursor_ms = end_ms;
            TranscriptSegment {
                segment_id: format!(
                    "{}-seg-{:04}",
                    c.session_id.as_deref().unwrap_or("session"),
                    c.segment_seq
                ),
                index: c.segment_seq,
                start_ms,
                end_ms,
                channel: if c.channels >= 2 {
                    "dual_lr".to_string()
                } else {
                    "mic".to_string()
                },
                speaker_label: None,
                text: String::new(),
                confidence: None,
            }
        })
        .collect()
}

/// Formats a timestamp in milliseconds as `MM:SS` (or `HH:MM:SS` when >= 1 hour).
pub fn format_timestamp_ms(ms: u64) -> String {
    let total_secs = ms / 1000;
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    let secs = total_secs % 60;
    if hours > 0 {
        format!("{hours:02}:{mins:02}:{secs:02}")
    } else {
        format!("{mins:02}:{secs:02}")
    }
}

/// Builds a normalized offline transcript export (JSON + Markdown) with PIPL compliance enforced.
pub fn export_meeting_transcript(
    session_id: impl Into<String>,
    title: impl Into<String>,
    consent_mode: RecordingConsentMode,
    mut segments: Vec<TranscriptSegment>,
) -> MeetingTranscriptExport {
    let session_id = session_id.into();
    let title = title.into();
    segments.sort_by_key(|s| (s.start_ms, s.index));

    let duration_ms = segments.iter().map(|s| s.end_ms).max().unwrap_or(0);
    let mut md = String::new();
    md.push_str(&format!("# {title}\n\n"));
    md.push_str(&format!(
        "- 会话 ID: `{session_id}`\n- 合规模式: `{}`\n- 跨会议声纹: `false`\n\n## 离线听写分段\n\n",
        consent_mode.as_str()
    ));

    for seg in &segments {
        let ts = format_timestamp_ms(seg.start_ms);
        let speaker = seg
            .speaker_label
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(match seg.channel.as_str() {
                "mic" => "本机麦克风",
                "system" => "系统音频",
                _ => "参会人",
            });
        let text = seg.text.trim();
        if !text.is_empty() {
            md.push_str(&format!("- **[{ts}] {speaker}**: {text}\n"));
        }
    }

    MeetingTranscriptExport {
        session_id,
        title,
        consent_mode,
        enable_cross_meeting_voiceprint: false,
        generated_at: Utc::now().to_rfc3339(),
        duration_ms,
        segment_count: segments.len(),
        segments,
        markdown: md,
    }
}

/// Deterministically extracts structured meeting minutes, decisions, action items, Page payload,
/// Table rows, and MemoryHub proposals from offline transcript segments.
pub fn build_structured_minutes_payload(
    session_id: impl Into<String>,
    title: impl Into<String>,
    space_slug: impl Into<String>,
    consent_mode: RecordingConsentMode,
    segments: &[TranscriptSegment],
) -> StructuredMeetingMinutesPayload {
    let session_id = session_id.into();
    let title = title.into();
    let space_slug = space_slug.into();
    let generated_at = Utc::now().to_rfc3339();

    let mut summary_lines = Vec::new();
    let mut decisions = Vec::new();
    let mut action_items = Vec::new();

    for seg in segments {
        let text = seg.text.trim();
        if text.is_empty() {
            continue;
        }
        if summary_lines.len() < 4 {
            summary_lines.push(text.to_string());
        }

        let lower = text.to_ascii_lowercase();
        if lower.contains("decided")
            || lower.contains("decision:")
            || lower.contains("agreed to")
            || text.contains("决定")
            || text.contains("结论")
            || text.contains("确定")
        {
            decisions.push(text.to_string());
        }

        if lower.contains("todo")
            || lower.contains("action:")
            || lower.contains("follow up")
            || lower.contains("will ")
            || text.contains("待办")
            || text.contains("跟进")
            || text.contains("负责")
            || text.contains("完成")
        {
            action_items.push(MeetingActionItem {
                title: text.to_string(),
                owner: seg.speaker_label.clone(),
                due_date: None,
                priority: "medium".to_string(),
                status: "open".to_string(),
                source_segment_id: Some(seg.segment_id.clone()),
            });
        }
    }

    let summary = if summary_lines.is_empty() {
        format!("会议「{title}」已完成离线录音与分段记录。")
    } else {
        summary_lines.join(" ")
    };

    let mut page_md = String::new();
    page_md.push_str(&format!("# {title} — 会议纪要\n\n"));
    page_md.push_str(&format!("## 摘要\n\n{summary}\n\n"));
    if !decisions.is_empty() {
        page_md.push_str("## 关键结论\n\n");
        for d in &decisions {
            page_md.push_str(&format!("- {d}\n"));
        }
        page_md.push('\n');
    }
    if !action_items.is_empty() {
        page_md.push_str("## 待办事项\n\n");
        for item in &action_items {
            let owner = item.owner.as_deref().unwrap_or("待认领");
            page_md.push_str(&format!("- [ ] {}（负责人：{}）\n", item.title, owner));
        }
        page_md.push('\n');
    }

    let page_payload = serde_json::json!({
        "spaceSlug": space_slug,
        "title": format!("{title} — 会议纪要"),
        "markdown": page_md,
        "metadata": {
            "source": "desktop_meetings_offline",
            "sessionId": session_id,
            "consentMode": consent_mode.as_str(),
            "enableCrossMeetingVoiceprint": false,
            "generatedAt": generated_at,
        }
    });

    let table_rows: Vec<Value> = action_items
        .iter()
        .map(|item| {
            serde_json::json!({
                "title": item.title,
                "owner": item.owner,
                "dueDate": item.due_date,
                "priority": item.priority,
                "status": item.status,
                "meetingTitle": title,
                "sessionId": session_id,
                "sourceSegmentId": item.source_segment_id,
            })
        })
        .collect();

    let memory_proposals: Vec<Value> = decisions
        .iter()
        .map(|d| {
            serde_json::json!({
                "spaceSlug": space_slug,
                "kind": "meeting_decision",
                "content": d,
                "sourceSessionId": session_id,
                "enableCrossMeetingVoiceprint": false,
            })
        })
        .collect();

    StructuredMeetingMinutesPayload {
        session_id,
        title,
        space_slug,
        consent_mode,
        enable_cross_meeting_voiceprint: false,
        generated_at,
        summary,
        decisions,
        action_items,
        page_payload,
        table_rows,
        memory_proposals,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_transcript_and_builds_structured_minutes_payload() {
        let segments = vec![
            TranscriptSegment {
                segment_id: "seg-1".to_string(),
                index: 0,
                start_ms: 0,
                end_ms: 12_000,
                channel: "mic".to_string(),
                speaker_label: Some("Alice".to_string()),
                text: "今天决定采用 Rustls 作为桌面端唯一 TLS 后端。".to_string(),
                confidence: Some(0.96),
            },
            TranscriptSegment {
                segment_id: "seg-2".to_string(),
                index: 1,
                start_ms: 12_500,
                end_ms: 25_000,
                channel: "system".to_string(),
                speaker_label: Some("Bob".to_string()),
                text: "待办：Bob 负责跟进 macOS 公证脚本验收。".to_string(),
                confidence: Some(0.92),
            },
        ];

        let export = export_meeting_transcript(
            "cap-123",
            "周会同步",
            RecordingConsentMode::ExplicitBanner,
            segments.clone(),
        );
        assert!(!export.enable_cross_meeting_voiceprint);
        assert_eq!(export.segment_count, 2);
        assert_eq!(export.duration_ms, 25_000);
        assert!(export.markdown.contains("[00:00] Alice"));
        assert!(export.markdown.contains("[00:12] Bob"));

        let payload = build_structured_minutes_payload(
            "cap-123",
            "周会同步",
            "eng",
            RecordingConsentMode::ExplicitBanner,
            &segments,
        );
        assert!(!payload.enable_cross_meeting_voiceprint);
        assert_eq!(payload.decisions.len(), 1);
        assert_eq!(payload.action_items.len(), 1);
        assert_eq!(payload.table_rows.len(), 1);
        assert_eq!(payload.memory_proposals.len(), 1);
        assert_eq!(payload.page_payload["spaceSlug"], "eng");
        assert_eq!(
            payload.page_payload["metadata"]["enableCrossMeetingVoiceprint"],
            false
        );
    }
}
