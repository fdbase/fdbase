package com.fdbase.mobile.feature.approvals

import java.util.Locale

data class ApprovalContextEntry(
    val rawKey: String,
    val label: String,
    val value: String,
    val isMapped: Boolean,
)

data class FormattedApprovalContextSummary(
    val primarySummary: String,
    val l2OverflowEntries: List<ApprovalContextEntry> = emptyList(),
)

data class FormattedApprovalParameters(
    val l0Entries: List<ApprovalContextEntry>,
    val l2OverflowEntries: List<ApprovalContextEntry>,
)

/**
 * Localizes technical/snake_case approval context keys to natural Simplified Chinese labels
 * and enforces Tone UI P0-07 (at most 2 unmapped fallback segments at L0; overflow tucked into L2).
 */
object ApprovalContextFormatter {
    const val MAX_FALLBACK_SEGMENTS = 2

    private val KEY_LABELS_ZH: Map<String, String> = mapOf(
        "space_slug" to "所属空间",
        "space" to "所属空间",
        "file_path" to "文件路径",
        "rel_path" to "文件路径",
        "path" to "文件路径",
        "action_uri" to "执行动作",
        "action" to "执行动作",
        "target" to "目标对象",
        "target_id" to "目标编号",
        "target_uri" to "目标地址",
        "amount" to "金额",
        "total_amount" to "总金额",
        "currency" to "币种",
        "reason" to "申请原因",
        "rationale" to "说明理由",
        "requester" to "申请人",
        "requested_by" to "申请人",
        "requested_by_name" to "申请人",
        "workspace" to "工作区",
        "workspace_id" to "工作区编号",
        "workspace_slug" to "工作区",
        "document_id" to "文档编号",
        "doc_id" to "文档编号",
        "meeting_id" to "会议编号",
        "conversation_id" to "对话编号",
        "thread_id" to "对话编号",
        "status" to "当前状态",
        "state" to "当前状态",
        "risk_level" to "风险等级",
        "risk" to "风险等级",
        "title" to "标题",
        "name" to "名称",
        "summary" to "摘要说明",
        "description" to "详细说明",
        "recipient" to "接收方",
        "recipients" to "接收方",
        "channel" to "渠道",
        "channel_id" to "渠道编号",
        "env" to "运行环境",
        "environment" to "运行环境",
        "expires_at" to "截止时间",
        "created_at" to "发起时间",
    )

    private val KEY_VALUE_SEGMENT_RE = Regex("^([A-Za-z][A-Za-z0-9_.-]{0,63})\\s*[:：]\\s*(.+)$")

    fun localizeKeyOrNull(rawKey: String): String? {
        val normalized = rawKey.trim().lowercase(Locale.ROOT)
        return KEY_LABELS_ZH[normalized]
    }

    fun formatDisplayLabel(rawKey: String): String {
        val localized = localizeKeyOrNull(rawKey)
        if (localized != null) return localized
        return rawKey
            .trim()
            .replace('_', ' ')
            .replace('-', ' ')
            .split(' ')
            .filter { it.isNotBlank() }
            .joinToString(" ") { part ->
                part.replaceFirstChar { ch ->
                    if (ch.isLowerCase()) ch.titlecase(Locale.ROOT) else ch.toString()
                }
            }
            .ifBlank { "附加信息" }
    }

    fun formatContextSummary(rawSummary: String): FormattedApprovalContextSummary {
        val trimmed = rawSummary.trim()
        if (trimmed.isEmpty()) return FormattedApprovalContextSummary(primarySummary = "")

        val rawSegments = trimmed
            .split("·", "\n")
            .map { it.trim() }
            .filter { it.isNotEmpty() }

        if (rawSegments.isEmpty()) return FormattedApprovalContextSummary(primarySummary = "")

        val parsedEntries = rawSegments.mapNotNull { seg ->
            val match = KEY_VALUE_SEGMENT_RE.matchEntire(seg) ?: return@mapNotNull null
            val key = match.groupValues[1].trim()
            val value = match.groupValues[2].trim()
            if (value.isEmpty()) return@mapNotNull null
            val mapped = localizeKeyOrNull(key)
            ApprovalContextEntry(
                rawKey = key,
                label = mapped ?: formatDisplayLabel(key),
                value = value,
                isMapped = mapped != null,
            )
        }

        // Plain prose summary (no structured key:value segments)
        if (parsedEntries.isEmpty()) {
            val cappedSegments = rawSegments.take(MAX_FALLBACK_SEGMENTS)
            val overflow = rawSegments.drop(MAX_FALLBACK_SEGMENTS).mapIndexed { idx, value ->
                ApprovalContextEntry(
                    rawKey = "extra_${idx + 1}",
                    label = "补充信息 ${idx + 1}",
                    value = value,
                    isMapped = false,
                )
            }
            return FormattedApprovalContextSummary(
                primarySummary = cappedSegments.joinToString("，"),
                l2OverflowEntries = overflow,
            )
        }

        val l0Parts = mutableListOf<String>()
        val overflow = mutableListOf<ApprovalContextEntry>()
        var fallbackCount = 0

        for (entry in parsedEntries) {
            if (entry.isMapped) {
                if (l0Parts.size < MAX_FALLBACK_SEGMENTS) {
                    l0Parts.add("${entry.label}：${entry.value}")
                } else {
                    overflow.add(entry)
                }
            } else if (fallbackCount < MAX_FALLBACK_SEGMENTS && l0Parts.size < MAX_FALLBACK_SEGMENTS) {
                fallbackCount += 1
                l0Parts.add("${entry.label}：${entry.value}")
            } else {
                overflow.add(entry)
            }
        }

        return FormattedApprovalContextSummary(
            primarySummary = l0Parts.joinToString("，"),
            l2OverflowEntries = overflow,
        )
    }

    fun partitionParameters(parameters: Map<String, String>): FormattedApprovalParameters {
        if (parameters.isEmpty()) {
            return FormattedApprovalParameters(emptyList(), emptyList())
        }
        val l0 = mutableListOf<ApprovalContextEntry>()
        val l2 = mutableListOf<ApprovalContextEntry>()
        var unmappedCount = 0

        for ((rawKey, rawValue) in parameters) {
            val value = rawValue.trim()
            if (value.isEmpty()) continue
            val mapped = localizeKeyOrNull(rawKey)
            val entry = ApprovalContextEntry(
                rawKey = rawKey,
                label = mapped ?: formatDisplayLabel(rawKey),
                value = value,
                isMapped = mapped != null,
            )
            if (entry.isMapped) {
                l0.add(entry)
            } else if (unmappedCount < MAX_FALLBACK_SEGMENTS) {
                unmappedCount += 1
                l0.add(entry)
            } else {
                l2.add(entry)
            }
        }
        return FormattedApprovalParameters(l0Entries = l0, l2OverflowEntries = l2)
    }
}
