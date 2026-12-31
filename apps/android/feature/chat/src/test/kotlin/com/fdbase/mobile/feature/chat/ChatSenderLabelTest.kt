package com.fdbase.mobile.feature.chat

import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatSenderLabelTest {

    @Test
    fun `single agent 1v1 conversation hides redundant sender labels`() {
        val messages = listOf(
            ChatMessageUiItem(
                ChatMessage(
                    id = "m1",
                    conversationId = "c1",
                    role = ChatMessageRole.USER,
                    content = "帮我总结本季度财报",
                    senderName = "陈大黄",
                ),
            ),
            ChatMessageUiItem(
                ChatMessage(
                    id = "m2",
                    conversationId = "c1",
                    role = ChatMessageRole.ASSISTANT,
                    content = "好的，以下是摘要。",
                    senderName = "财务助手",
                ),
            ),
            ChatMessageUiItem(
                ChatMessage(
                    id = "m3",
                    conversationId = "c1",
                    role = ChatMessageRole.ASSISTANT,
                    content = "补充：毛利率同比提升 3%。",
                    senderName = "财务助手",
                ),
            ),
        )

        assertFalse(shouldShowAssistantSenderLabels(messages))
        assertNull(resolveAssistantSenderLabel(messages[1].message, showSenderLabels = false))
        assertNull(resolveAssistantSenderLabel(messages[2].message, showSenderLabels = false))
    }

    @Test
    fun `multi agent room displays distinct sender labels above assistant bubbles only`() {
        val userMsg = ChatMessage(
            id = "m1",
            conversationId = "c2",
            role = ChatMessageRole.USER,
            content = "请法务和财务一起评审这份合同",
            senderName = "陈大黄",
        )
        val legalMsg = ChatMessage(
            id = "m2",
            conversationId = "c2",
            role = ChatMessageRole.ASSISTANT,
            content = "法务条款第 4 条存在无限责任风险。",
            senderName = "法务顾问",
        )
        val financeMsg = ChatMessage(
            id = "m3",
            conversationId = "c2",
            role = ChatMessageRole.ASSISTANT,
            content = "财务建议付款周期调整为 30 天。",
            senderName = "财务分析 Agent",
        )
        val unnamedMsg = ChatMessage(
            id = "m4",
            conversationId = "c2",
            role = ChatMessageRole.ASSISTANT,
            content = "系统自动归档。",
            senderName = "   ",
        )
        val items = listOf(userMsg, legalMsg, financeMsg, unnamedMsg).map { ChatMessageUiItem(it) }

        assertTrue(shouldShowAssistantSenderLabels(items))
        assertNull(resolveAssistantSenderLabel(userMsg, showSenderLabels = true))
        assertEquals("法务顾问", resolveAssistantSenderLabel(legalMsg, showSenderLabels = true))
        assertEquals("财务分析 Agent", resolveAssistantSenderLabel(financeMsg, showSenderLabels = true))
        assertNull(resolveAssistantSenderLabel(unnamedMsg, showSenderLabels = true))
    }
}
