package com.fdbase.mobile.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
data class FieldError(
    val location: String? = null,
    val message: String,
    val value: JsonElement? = null,
)

@Serializable
data class ProblemError(
    val type: String? = null,
    val code: String? = null,
    val status: Int = 500,
    val title: String? = null,
    val detail: String? = null,
    val instance: String? = null,
    val errors: List<FieldError> = emptyList(),
)
