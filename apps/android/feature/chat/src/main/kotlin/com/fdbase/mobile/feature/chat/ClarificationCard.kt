package com.fdbase.mobile.feature.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSurface
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme

/**
 * Pure native Jetpack Compose L1 Tone IR v2 structured clarification card.
 *
 * - Supports single-select and multi-select option lists.
 * - Strips `(Recommended)` / `（推荐）` suffixes into a dedicated Tone badge while
 *   submitting the original option value.
 * - Supports free-text elaboration and preserves uncommitted draft text back to the
 *   main composer if the card is dismissed or unmounted on run abort.
 */
@Composable
fun ClarificationCard(
    clarification: ClarifyRequiredUiModel,
    onSubmit: (selectedValues: List<String>, freeText: String) -> Unit,
    onDismiss: (uncommittedDraft: String) -> Unit,
    onPreserveDraftOnDispose: (uncommittedDraft: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    var selectedValues by remember(clarification.questionId) {
        mutableStateOf<Set<String>>(emptySet())
    }
    var freeText by rememberSaveable(clarification.questionId) {
        mutableStateOf("")
    }
    var submitted by remember(clarification.questionId) {
        mutableStateOf(false)
    }

    val latestFreeText by rememberUpdatedState(freeText)
    val latestSubmitted by rememberUpdatedState(submitted)
    val latestPreserve by rememberUpdatedState(onPreserveDraftOnDispose)

    DisposableEffect(clarification.questionId) {
        onDispose {
            val draft = latestFreeText.trim()
            if (!latestSubmitted && draft.isNotEmpty()) {
                latestPreserve(draft)
            }
        }
    }

    val canSubmit = !clarification.isSubmitting &&
        (selectedValues.isNotEmpty() || freeText.isNotBlank())

    ToneSurface(
        color = colors.bgCard,
        contentColor = colors.ink,
        shape = ToneTheme.shapes.lg,
        border = BorderStroke(1.dp, colors.border),
        topHighlightInDark = true,
        modifier = modifier
            .fillMaxWidth()
            .semantics { testTag = "chat_clarification_card" },
    ) {
        Column(
            modifier = Modifier.padding(spacing.space4),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneBadge(
                    label = if (clarification.multiSelect) "需要确认（可多选）" else "需要确认",
                    tone = ToneSemanticTone.Ai,
                )
            }

            ToneText(
                text = clarification.prompt,
                color = colors.ink,
                style = ToneTheme.typography.base,
            )

            if (clarification.options.isNotEmpty()) {
                Column(
                    verticalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    clarification.options.forEachIndexed { idx, option ->
                        val isSelected = option.value in selectedValues
                        ClarificationOptionRow(
                            option = option,
                            selected = isSelected,
                            multiSelect = clarification.multiSelect,
                            enabled = !clarification.isSubmitting,
                            testTagValue = "clarify_option_$idx",
                            onClick = {
                                selectedValues = if (clarification.multiSelect) {
                                    if (isSelected) selectedValues - option.value else selectedValues + option.value
                                } else {
                                    if (isSelected) emptySet() else setOf(option.value)
                                }
                            },
                        )
                    }
                }
            }

            if (clarification.allowFreeText) {
                ToneTextField(
                    value = freeText,
                    onValueChange = { freeText = it },
                    placeholder = "补充说明或自定义回答…",
                    singleLine = false,
                    maxLines = 3,
                    enabled = !clarification.isSubmitting,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    onSubmit = {
                        if (canSubmit) {
                            submitted = true
                            onSubmit(selectedValues.toList(), freeText.trim())
                        }
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { testTag = "clarify_free_text_input" },
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space2, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneButton(
                    label = "稍后补充",
                    onClick = {
                        submitted = true
                        onDismiss(freeText.trim())
                    },
                    variant = ToneButtonVariant.Secondary,
                    enabled = !clarification.isSubmitting,
                    modifier = Modifier.semantics { testTag = "clarify_dismiss_btn" },
                )
                ToneButton(
                    label = "确认回复",
                    onClick = {
                        submitted = true
                        onSubmit(selectedValues.toList(), freeText.trim())
                    },
                    variant = ToneButtonVariant.Primary,
                    enabled = canSubmit,
                    loading = clarification.isSubmitting,
                    modifier = Modifier.semantics { testTag = "clarify_submit_btn" },
                )
            }
        }
    }
}

@Composable
private fun ClarificationOptionRow(
    option: ClarificationOptionUiModel,
    selected: Boolean,
    multiSelect: Boolean,
    enabled: Boolean,
    testTagValue: String,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val bgColor = if (selected) colors.bgRecessed else colors.bgSurface
    val borderColor = if (selected) colors.accent else colors.border
    val indicator = when {
        multiSelect && selected -> "☑"
        multiSelect -> "☐"
        selected -> "●"
        else -> "○"
    }

    ToneSurface(
        color = bgColor,
        contentColor = colors.ink,
        shape = ToneTheme.shapes.md,
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .semantics(mergeDescendants = true) {
                testTag = testTagValue
                this.selected = selected
                if (multiSelect) {
                    toggleableState = ToggleableState(selected)
                }
            }
            .clickable(
                enabled = enabled,
                role = if (multiSelect) Role.Checkbox else Role.RadioButton,
                onClick = onClick,
            ),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = spacing.space3, vertical = spacing.space2),
            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ToneText(
                text = indicator,
                color = if (selected) colors.accent else colors.inkMuted,
                style = ToneTheme.typography.sm,
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(spacing.space1),
            ) {
                ToneText(
                    text = option.displayLabel,
                    color = colors.ink,
                    style = ToneTheme.typography.sm,
                )
                if (!option.description.isNullOrBlank()) {
                    ToneText(
                        text = option.description,
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs,
                    )
                }
            }
            if (option.isRecommended) {
                ToneBadge(
                    label = "推荐",
                    tone = ToneSemanticTone.Ai,
                )
            }
        }
    }
}
