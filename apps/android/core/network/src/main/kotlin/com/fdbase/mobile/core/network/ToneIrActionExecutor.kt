package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ParsedToneActionTarget
import com.fdbase.mobile.core.model.ToneActionUriParser
import com.fdbase.mobile.core.model.ToneIrDocument
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.util.UUID

sealed interface ToneIrActionOutcome {
    data class Succeeded(
        val message: String,
        val shouldRefresh: Boolean = true,
        val updatedToneIrJson: String? = null,
    ) : ToneIrActionOutcome

    data class PendingApproval(
        val message: String,
        val approvalId: String? = null,
    ) : ToneIrActionOutcome

    data class OpenDeepLink(
        val uri: String,
    ) : ToneIrActionOutcome

    data class Failed(
        val error: HumanError,
    ) : ToneIrActionOutcome
}

/**
 * Executes real network actions behind native Tone IR interactive callbacks (`onAction`,
 * `onFormSubmit`, `onApprove`, `onReject`):
 * - `/api/v1/ext/routes/<slug>/<subpath>` -> Control-plane authenticated extension proxy route
 * - `fdb://...` -> Native in-app deep link
 */
class ToneIrActionExecutor(
    private val apiClient: FdbaseApiClient,
    private val json: Json = FdbNetworkJson.instance,
) {
    suspend fun executeAction(
        endpoint: ServerEndpoint,
        actionUri: String?,
        params: Map<String, String> = emptyMap(),
        spaceSlug: String? = null,
        expectedPluginSlug: String? = null,
        idempotencyKey: String? = null,
    ): ToneIrActionOutcome {
        return when (val parsed = ToneActionUriParser.parse(actionUri, expectedPluginSlug)) {
            is ParsedToneActionTarget.DeepLink -> ToneIrActionOutcome.OpenDeepLink(parsed.uri)

            is ParsedToneActionTarget.ExtensionProxyRoute -> executeExtensionProxy(
                endpoint = endpoint,
                parsed = parsed,
                params = params,
                idempotencyKey = idempotencyKey,
            )

            is ParsedToneActionTarget.Invalid -> ToneIrActionOutcome.Failed(
                HumanError(
                    title = "无法执行此操作",
                    message = "操作地址无效或未通过安全校验。",
                    recoveryAction = ErrorRecoveryAction.DISMISS,
                    diagnostic = parsed.reason,
                ),
            )
        }
    }

    suspend fun submitForm(
        endpoint: ServerEndpoint,
        actionUri: String?,
        values: Map<String, String>,
        spaceSlug: String? = null,
        expectedPluginSlug: String? = null,
        idempotencyKey: String? = null,
    ): ToneIrActionOutcome = executeAction(
        endpoint = endpoint,
        actionUri = actionUri,
        params = values,
        spaceSlug = spaceSlug,
        expectedPluginSlug = expectedPluginSlug,
        idempotencyKey = idempotencyKey,
    )

    suspend fun decideApprovalCard(
        endpoint: ServerEndpoint,
        blockId: String,
        actionUri: String?,
        approve: Boolean,
        note: String? = null,
        spaceSlug: String? = null,
        expectedPluginSlug: String? = null,
        idempotencyKey: String = UUID.randomUUID().toString(),
    ): ToneIrActionOutcome {
        if (!actionUri.isNullOrBlank()) {
            val payload = buildMap {
                put("decision", if (approve) "approve" else "reject")
                if (!note.isNullOrBlank()) {
                    put("note", note.trim())
                }
                if (blockId.isNotBlank()) {
                    put("block_id", blockId)
                }
            }
            return executeAction(
                endpoint = endpoint,
                actionUri = actionUri,
                params = payload,
                spaceSlug = spaceSlug,
                expectedPluginSlug = expectedPluginSlug,
                idempotencyKey = idempotencyKey,
            )
        }

        val cleanApprovalId = blockId.trim()
        if (cleanApprovalId.isEmpty()) {
            return ToneIrActionOutcome.Failed(
                HumanError(
                    title = "无法提交审批决定",
                    message = "缺少对应的审批单标识。",
                    recoveryAction = ErrorRecoveryAction.DISMISS,
                ),
            )
        }

        val decision = ApprovalDecision(
            decision = if (approve) ApprovalDecisionAction.APPROVE else ApprovalDecisionAction.REJECT,
            note = note?.trim()?.takeIf { it.isNotEmpty() },
        )
        return when (val result = apiClient.decideApproval(endpoint, cleanApprovalId, decision, idempotencyKey)) {
            is AppResult.Success -> ToneIrActionOutcome.Succeeded(
                message = if (approve) "已批准该操作请求。" else "已拒绝该操作请求。",
                shouldRefresh = true,
            )

            is AppResult.Failure -> ToneIrActionOutcome.Failed(result.error)
        }
    }

    private suspend fun executeExtensionProxy(
        endpoint: ServerEndpoint,
        parsed: ParsedToneActionTarget.ExtensionProxyRoute,
        params: Map<String, String>,
        idempotencyKey: String?,
    ): ToneIrActionOutcome {
        val safeParams = sanitizeParams(params)
        val isGet = shouldUseReadOnlyGet(parsed.subpath, safeParams)
        val filteredParams = safeParams.filterKeys { !it.equals("method", ignoreCase = true) }

        val result = if (isGet) {
            val mergedQuery = linkedMapOf<String, String>().apply {
                putAll(parsed.queryParams)
                for ((k, v) in filteredParams) {
                    val trimmedVal = v.trim()
                    if (trimmedVal.isNotEmpty()) {
                        put(k, trimmedVal)
                    }
                }
            }
            apiClient.invokeExtensionRoute(
                endpoint = endpoint,
                slug = parsed.pluginSlug,
                path = parsed.subpath,
                method = "GET",
                queryParams = mergedQuery,
                bodyJson = null,
                idempotencyKey = null,
            )
        } else {
            val bodyJson = JsonObject(filteredParams.mapValues { (_, v) -> JsonPrimitive(v) }).toString()
            apiClient.invokeExtensionRoute(
                endpoint = endpoint,
                slug = parsed.pluginSlug,
                path = parsed.subpath,
                method = "POST",
                queryParams = parsed.queryParams,
                bodyJson = bodyJson,
                idempotencyKey = idempotencyKey,
            )
        }
        return when (result) {
            is AppResult.Success -> classifyExtensionProxyResponse(result.value, isGet = isGet)
            is AppResult.Failure -> ToneIrActionOutcome.Failed(result.error)
        }
    }

    private fun shouldUseReadOnlyGet(
        subpath: String,
        params: Map<String, String>,
    ): Boolean {
        val explicitMethod = params.entries
            .firstOrNull { it.key.equals("method", ignoreCase = true) }
            ?.value
            ?.trim()
            ?.uppercase()
        if (explicitMethod == "GET") return true
        val normalizedSubpath = subpath.trim().trimStart('/').lowercase()
        return normalizedSubpath == "mobile" || normalizedSubpath.startsWith("mobile/")
    }

    private fun classifyExtensionProxyResponse(
        rawBody: String,
        isGet: Boolean,
    ): ToneIrActionOutcome {
        val root = runCatching { json.parseToJsonElement(rawBody) as? JsonObject }.getOrNull()
        val schemaVersion = (root?.get("schema_version") as? JsonPrimitive)?.contentOrNull?.trim()
        if (isGet && schemaVersion == ToneIrDocument.SCHEMA_VERSION) {
            return ToneIrActionOutcome.Succeeded(
                message = "视图已更新。",
                shouldRefresh = false,
                updatedToneIrJson = rawBody,
            )
        }
        val status = (root?.get("status") as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase()
        val approvalId = (root?.get("approval_id") as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        if (status == "pending_approval" || approvalId != null) {
            return ToneIrActionOutcome.PendingApproval(
                message = "已提交人工审批，批准后将自动生效。",
                approvalId = approvalId,
            )
        }
        return ToneIrActionOutcome.Succeeded(
            message = if (isGet) "内容已刷新。" else "操作已执行完成。",
            shouldRefresh = !isGet,
        )
    }

    private fun sanitizeParams(params: Map<String, String>): Map<String, String> =
        params.filterKeys { key -> key.isNotBlank() && key !in FORBIDDEN_PARAM_KEYS }

    companion object {
        private val FORBIDDEN_PARAM_KEYS: Set<String> = setOf(
            "__proto__",
            "constructor",
            "prototype",
        )
    }
}
