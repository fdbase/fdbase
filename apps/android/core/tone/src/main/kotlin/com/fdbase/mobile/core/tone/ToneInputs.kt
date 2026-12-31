package com.fdbase.mobile.core.tone

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp

/**
 * Pure Foundation [BasicTextField] primitive enforcing P1-11:
 * - Input text strictly `>= 16.sp` ([ToneTypography.input])
 * - Solid `bgInput` fill and `borderControl` (`>= 3:1` WCAG 1.4.11)
 * - Minimum `48.dp` touch target height
 * - Accessibility `label` and `errorText` semantics wired directly to the editable node
 * - **IME composition-safe submit**: never fires [onSubmit] while CJK/IME `composition != null`
 */
@Composable
fun ToneTextField(
    value: TextFieldValue,
    onValueChange: (TextFieldValue) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    placeholder: String? = null,
    supportingText: String? = null,
    errorText: String? = null,
    enabled: Boolean = true,
    readOnly: Boolean = false,
    singleLine: Boolean = true,
    maxLines: Int = if (singleLine) 1 else Int.MAX_VALUE,
    minLines: Int = 1,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    onSubmit: (() -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val shape = ToneTheme.shapes.md
    val interactionSource = remember { MutableInteractionSource() }
    val isFocused by interactionSource.collectIsFocusedAsState()
    val hasError = !errorText.isNullOrBlank()

    val borderColor = when {
        !enabled -> colors.border
        hasError -> colors.danger
        isFocused -> colors.primary
        else -> colors.borderControl
    }
    val borderWidth = if (isFocused || hasError) 1.5.dp else 1.dp
    val containerColor = if (enabled) colors.bgInput else colors.bgDisabled
    val textColor = if (enabled) colors.ink else colors.inkDisabled

    val triggerSafeSubmit: () -> Unit = {
        if (onSubmit != null && value.composition == null) {
            onSubmit()
        }
    }

    val effectiveKeyboardOptions = if (onSubmit != null && keyboardOptions.imeAction == ImeAction.Default && singleLine) {
        keyboardOptions.copy(imeAction = ImeAction.Done)
    } else {
        keyboardOptions
    }

    val keyboardActions = KeyboardActions(
        onDone = { triggerSafeSubmit() },
        onGo = { triggerSafeSubmit() },
        onSearch = { triggerSafeSubmit() },
        onSend = { triggerSafeSubmit() },
    )

    Column(modifier = modifier.fillMaxWidth()) {
        if (!label.isNullOrBlank()) {
            ToneText(
                text = label,
                color = if (hasError) colors.dangerInk else colors.inkSecondary,
                style = ToneTheme.typography.sm,
            )
            Spacer(modifier = Modifier.height(spacing.inlineGap))
        }

        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = spacing.minTouchTarget)
                .semantics {
                    if (!label.isNullOrBlank()) {
                        contentDescription = label
                    }
                    if (hasError) {
                        error(errorText.orEmpty())
                    }
                }
                .onPreviewKeyEvent { event ->
                    if (
                        singleLine &&
                        onSubmit != null &&
                        event.type == KeyEventType.KeyDown &&
                        (event.key == Key.Enter || event.key == Key.NumPadEnter) &&
                        value.composition == null
                    ) {
                        onSubmit()
                        true
                    } else {
                        false
                    }
                },
            enabled = enabled,
            readOnly = readOnly,
            textStyle = ToneTheme.typography.input.copy(color = textColor),
            keyboardOptions = effectiveKeyboardOptions,
            keyboardActions = keyboardActions,
            singleLine = singleLine,
            maxLines = maxLines,
            minLines = minLines,
            visualTransformation = visualTransformation,
            interactionSource = interactionSource,
            cursorBrush = SolidColor(colors.primary),
            decorationBox = { innerTextField ->
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .defaultMinSize(minHeight = spacing.minTouchTarget)
                        .clip(shape)
                        .background(containerColor, shape)
                        .border(borderWidth, borderColor, shape)
                        .padding(horizontal = spacing.space3, vertical = spacing.space3),
                    contentAlignment = if (singleLine) Alignment.CenterStart else Alignment.TopStart,
                ) {
                    if (value.text.isEmpty() && !placeholder.isNullOrBlank()) {
                        ToneText(
                            text = placeholder,
                            color = colors.inkFaint,
                            style = ToneTheme.typography.input,
                        )
                    }
                    innerTextField()
                }
            },
        )

        if (hasError) {
            Spacer(modifier = Modifier.height(spacing.space1))
            ToneText(
                text = errorText.orEmpty(),
                color = colors.dangerInk,
                style = ToneTheme.typography.xs,
            )
        } else if (!supportingText.isNullOrBlank()) {
            Spacer(modifier = Modifier.height(spacing.space1))
            ToneText(
                text = supportingText,
                color = colors.inkMuted,
                style = ToneTheme.typography.xs,
            )
        }
    }
}

/**
 * Convenience [String]-backed [ToneTextField] that preserves internal [TextFieldValue.composition]
 * so CJK IME composition protection remains active.
 */
@Composable
fun ToneTextField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    placeholder: String? = null,
    supportingText: String? = null,
    errorText: String? = null,
    enabled: Boolean = true,
    readOnly: Boolean = false,
    singleLine: Boolean = true,
    maxLines: Int = if (singleLine) 1 else Int.MAX_VALUE,
    minLines: Int = 1,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    onSubmit: (() -> Unit)? = null,
) {
    var internalState by remember {
        mutableStateOf(TextFieldValue(text = value, selection = TextRange(value.length)))
    }
    val syncedValue = if (internalState.text == value) {
        internalState
    } else {
        TextFieldValue(text = value, selection = TextRange(value.length))
    }

    ToneTextField(
        value = syncedValue,
        onValueChange = { next ->
            internalState = next
            if (next.text != value) {
                onValueChange(next.text)
            }
        },
        modifier = modifier,
        label = label,
        placeholder = placeholder,
        supportingText = supportingText,
        errorText = errorText,
        enabled = enabled,
        readOnly = readOnly,
        singleLine = singleLine,
        maxLines = maxLines,
        minLines = minLines,
        keyboardOptions = keyboardOptions,
        visualTransformation = visualTransformation,
        onSubmit = onSubmit,
    )
}

/**
 * Native accessible checkbox primitive backed by [Modifier.toggleable] (`ToggleableState` + `Role.Checkbox`)
 * enforcing `>= 48.dp` touch target and WCAG 1.4.11 control contrast (`borderControl`).
 */
@Composable
fun ToneCheckbox(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    enabled: Boolean = true,
    errorText: String? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val interactionSource = remember { MutableInteractionSource() }
    val hasError = !errorText.isNullOrBlank()

    val boxFill = when {
        !enabled -> colors.bgDisabled
        checked -> colors.primary
        else -> colors.bgInput
    }
    val boxBorder = when {
        !enabled -> colors.border
        hasError -> colors.danger
        checked -> colors.primary
        else -> colors.borderControl
    }
    val checkColor = if (enabled) colors.inkOnPrimary else colors.inkDisabled
    val labelColor = when {
        !enabled -> colors.inkDisabled
        hasError -> colors.dangerInk
        else -> colors.ink
    }

    Column(modifier = modifier) {
        Row(
            modifier = Modifier
                .defaultMinSize(
                    minWidth = spacing.minTouchTarget,
                    minHeight = spacing.minTouchTarget,
                )
                .clip(ToneTheme.shapes.md)
                .semantics(mergeDescendants = true) {
                    if (hasError) {
                        error(errorText.orEmpty())
                    }
                }
                .toggleable(
                    value = checked,
                    enabled = enabled,
                    role = Role.Checkbox,
                    interactionSource = interactionSource,
                    indication = TonePressIndication,
                    onValueChange = onCheckedChange,
                )
                .padding(horizontal = spacing.space1, vertical = spacing.space2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            Box(
                modifier = Modifier
                    .size(22.dp)
                    .clip(ToneTheme.shapes.sm)
                    .background(boxFill, ToneTheme.shapes.sm)
                    .border(1.5.dp, boxBorder, ToneTheme.shapes.sm),
                contentAlignment = Alignment.Center,
            ) {
                if (checked) {
                    ToneText(
                        text = "✓",
                        color = checkColor,
                        style = ToneTheme.typography.xs,
                    )
                }
            }
            if (!label.isNullOrBlank()) {
                ToneText(
                    text = label,
                    color = labelColor,
                    style = ToneTheme.typography.base,
                )
            }
        }
        if (hasError) {
            ToneText(
                text = errorText.orEmpty(),
                color = colors.dangerInk,
                style = ToneTheme.typography.xs,
            )
        }
    }
}

/**
 * Native accessible switch primitive backed by [Modifier.toggleable] (`ToggleableState` + `Role.Switch`),
 * `>= 48.dp` touch target, and Tone UI single-source `snappy` spring motion.
 */
@Composable
fun ToneSwitch(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    enabled: Boolean = true,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val motion = ToneTheme.motion
    val interactionSource = remember { MutableInteractionSource() }

    val trackWidth = 48.dp
    val trackHeight = 28.dp
    val thumbSize = 22.dp
    val thumbInset = 3.dp
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) trackWidth - thumbSize - thumbInset else thumbInset,
        animationSpec = motion.snappySpec(),
        label = "toneSwitchThumbOffset",
    )

    val trackColor = when {
        !enabled -> colors.bgDisabled
        checked -> colors.primary
        else -> colors.switchTrack
    }
    val thumbColor = when {
        !enabled -> colors.inkDisabled
        checked -> colors.inkOnPrimary
        else -> colors.bg
    }
    val labelColor = if (enabled) colors.ink else colors.inkDisabled

    Row(
        modifier = modifier
            .defaultMinSize(
                minWidth = spacing.minTouchTarget,
                minHeight = spacing.minTouchTarget,
            )
            .clip(ToneTheme.shapes.md)
            .semantics(mergeDescendants = true) {}
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                interactionSource = interactionSource,
                indication = TonePressIndication,
                onValueChange = onCheckedChange,
            )
            .padding(horizontal = spacing.space1, vertical = spacing.space2),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(spacing.space3),
    ) {
        if (!label.isNullOrBlank()) {
            ToneText(
                text = label,
                color = labelColor,
                style = ToneTheme.typography.base,
                modifier = Modifier.weight(1f, fill = false),
            )
        }
        Box(
            modifier = Modifier
                .size(width = trackWidth, height = trackHeight)
                .clip(ToneTheme.shapes.pill)
                .background(trackColor, ToneTheme.shapes.pill),
            contentAlignment = Alignment.CenterStart,
        ) {
            Box(
                modifier = Modifier
                    .offset(x = thumbOffset)
                    .size(thumbSize)
                    .clip(ToneTheme.shapes.pill)
                    .background(thumbColor, ToneTheme.shapes.pill),
            )
        }
    }
}
