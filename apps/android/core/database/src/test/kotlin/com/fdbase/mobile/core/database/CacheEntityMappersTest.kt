package com.fdbase.mobile.core.database

import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.BrandAssets
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.BrandPalette
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStep
import com.fdbase.mobile.core.model.ChatToolStepStatus
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class CacheEntityMappersTest {

    @Test
    fun `round-trips all domain models through Room entities losslessly`() = with(CacheEntityMappers) {
        val profile = ServerProfile(
            id = "srv-1",
            name = "Corp Prod",
            baseUrl = "https://fdbase.corp.example",
            spkiPinSha256 = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            addedAtEpochMs = 1000L,
            lastConnectedAtEpochMs = 2000L,
            serverVersion = "0.5.0",
            isActive = true,
        )
        assertEquals(profile, profile.toEntity().toDomain())

        val space = SpaceSummary(
            id = "sp-1",
            slug = "engineering",
            name = "Engineering",
            description = "Core docs",
            icon = "book",
            role = "editor",
            fileCount = 42,
            updatedAt = "2026-12-24T12:00:00Z",
        )
        assertEquals(space, space.toEntity("srv-1", 3000L).toDomain())

        val conv = ConversationSummary(
            id = "conv-1",
            title = "Release Planning",
            spaceSlug = "engineering",
            lastMessagePreview = "Ready to deploy",
            unreadCount = 2,
            updatedAt = "2026-12-24T12:05:00Z",
            isPinned = true,
        )
        assertEquals(conv, conv.toEntity("srv-1", 3000L).toDomain())

        val message = ChatMessage(
            id = "msg-1",
            conversationId = "conv-1",
            role = ChatMessageRole.ASSISTANT,
            content = "Deployment checklist verified.",
            thinking = "Checked 3 documents",
            toolSteps = listOf(
                ChatToolStep(
                    id = "step-1",
                    toolName = "kb.search",
                    humanSummary = "Reviewed 3 documents",
                    status = ChatToolStepStatus.COMPLETED,
                    durationMs = 120L,
                ),
            ),
            createdAt = "2026-12-24T12:06:00Z",
            runId = "run-9",
            isStreaming = false,
        )
        assertEquals(message, message.toEntity("srv-1", 3000L).toDomain())

        val approval = ApprovalItem(
            id = "appr-1",
            title = "Approve production export",
            contextSummary = "Exports Q4 summary PDF",
            riskLevel = ApprovalRiskLevel.L3,
            status = ApprovalStatus.PENDING,
            requestedByName = "Alice",
            spaceSlug = "finance",
            actionUri = "action://finance/export_q4",
            scope = listOf("finance:read", "finance:export"),
            parameters = mapOf("quarter" to "Q4", "format" to "pdf"),
            createdAt = "2026-12-24T12:00:00Z",
            expiresAt = "2026-12-25T12:00:00Z",
        )
        assertEquals(approval, approval.toEntity("srv-1", 3000L).toDomain())

        val brand = BrandConfig(
            brandName = "Acme Base",
            brandNameZh = "艾克米底座",
            tagline = "Calm knowledge OS",
            defaultLocale = "zh-CN",
            palette = BrandPalette(accentColor = "#111111", canvasLight = "#FFFFFF"),
            assets = BrandAssets(logoUrl = "https://cdn.acme.example/logo.svg"),
        )
        assertEquals(brand, brand.toEntity("srv-1", etag = "\"b1\"", cachedAtEpochMs = 3000L).toDomain())
    }
}
