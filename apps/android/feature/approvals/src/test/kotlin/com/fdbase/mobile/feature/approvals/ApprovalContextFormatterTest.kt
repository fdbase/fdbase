package com.fdbase.mobile.feature.approvals

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ApprovalContextFormatterTest {

    @Test
    fun `known snake_case keys localize to natural Simplified Chinese labels`() {
        assertEquals("所属空间", ApprovalContextFormatter.localizeKeyOrNull("space_slug"))
        assertEquals("文件路径", ApprovalContextFormatter.localizeKeyOrNull("file_path"))
        assertEquals("执行动作", ApprovalContextFormatter.localizeKeyOrNull("action_uri"))
        assertEquals("目标对象", ApprovalContextFormatter.localizeKeyOrNull("target"))
        assertEquals("金额", ApprovalContextFormatter.localizeKeyOrNull("amount"))
        assertEquals("币种", ApprovalContextFormatter.localizeKeyOrNull("currency"))
        assertEquals("申请原因", ApprovalContextFormatter.localizeKeyOrNull("reason"))
        assertEquals("申请人", ApprovalContextFormatter.localizeKeyOrNull("requester"))
        assertEquals("工作区", ApprovalContextFormatter.localizeKeyOrNull("workspace"))
        assertEquals("文档编号", ApprovalContextFormatter.localizeKeyOrNull("document_id"))
        assertEquals("会议编号", ApprovalContextFormatter.localizeKeyOrNull("meeting_id"))
        assertEquals("对话编号", ApprovalContextFormatter.localizeKeyOrNull("conversation_id"))
        assertEquals("当前状态", ApprovalContextFormatter.localizeKeyOrNull("status"))
        assertEquals("风险等级", ApprovalContextFormatter.localizeKeyOrNull("risk_level"))
    }

    @Test
    fun `unmapped fallback parameters are capped at 2 segments in L0 with overflow in L2`() {
        val params = linkedMapOf(
            "space_slug" to "finance",
            "amount" to "12000",
            "custom_alpha" to "v1",
            "custom_beta" to "v2",
            "custom_gamma" to "v3",
            "custom_delta" to "v4",
        )

        val formatted = ApprovalContextFormatter.partitionParameters(params)

        // 2 mapped + 2 unmapped fallback = 4 in L0; remaining 2 unmapped tucked into L2
        assertEquals(4, formatted.l0Entries.size)
        assertEquals(2, formatted.l2OverflowEntries.size)
        assertEquals("所属空间", formatted.l0Entries[0].label)
        assertEquals("金额", formatted.l0Entries[1].label)
        assertEquals(2, formatted.l0Entries.count { !it.isMapped })
        assertTrue(formatted.l0Entries.none { it.label.contains('_') })
        assertEquals(listOf("custom_gamma", "custom_delta"), formatted.l2OverflowEntries.map { it.rawKey })
    }

    @Test
    fun `structured context_summary localizes keys and caps L0 fallback segments to at most 2`() {
        val raw = "space_slug: finance · file_path: reports/q4.md · custom_x: 1 · custom_y: 2 · custom_z: 3"
        val formatted = ApprovalContextFormatter.formatContextSummary(raw)

        assertTrue(formatted.primarySummary.contains("所属空间：finance"))
        assertTrue(formatted.primarySummary.contains("文件路径：reports/q4.md"))
        assertFalse(formatted.primarySummary.contains("space_slug"))
        assertFalse(formatted.primarySummary.contains("file_path"))
        assertEquals(3, formatted.l2OverflowEntries.size)
    }
}
