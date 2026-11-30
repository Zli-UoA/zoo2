package zoo.android.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import com.hrm.latex.renderer.measure.LatexMeasurerState
import com.hrm.latex.renderer.model.LatexConfig
import com.hrm.latex.renderer.model.LatexTheme

internal fun LatexMeasurerState.entryMath(
    source: String,
    size: TextUnit,
    color: Color,
    display: Boolean,
    maxWidth: Dp,
    density: Density,
): InlineTextContent? {
    if (source.isBlank() || source.length > 2048) return null
    val latex = if (display) "\\[$source\\]" else "\$$source\$"
    val config = LatexConfig(fontSize = size, theme = LatexTheme.light(color = color))
    val content = try {
        inlineContent(latex, config)
    } catch (_: StackOverflowError) {
        // Deeply nested expressions in received posts can exceed the library's call stack.
        null
    } ?: return null
    val width = with(density) { content.placeholder.width.toDp() }
    val height = with(density) { content.placeholder.height.toPx() }
    if (height !in 1f..4096f || with(density) { width.toPx() } !in 1f..32768f) return null
    if (width <= maxWidth) return content
    val placeholder = Placeholder(
        with(density) { maxWidth.toSp() },
        content.placeholder.height,
        content.placeholder.placeholderVerticalAlign,
    )
    return InlineTextContent(placeholder) { alternate ->
        Box(Modifier.horizontalScroll(rememberScrollState())) {
            Box(Modifier.requiredWidth(width)) { content.children(alternate) }
        }
    }
}
