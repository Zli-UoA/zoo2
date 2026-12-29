package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight

enum class TextActionStyle { Primary, Destructive, Neutral, Outlined, Plain, CompactWhite }

@Composable
fun TextAction(
    title: String,
    colors: AndroidColors,
    enabled: Boolean = true,
    style: TextActionStyle = TextActionStyle.Primary,
    modifier: Modifier = Modifier,
    icon: UiIcon? = null,
    labelWeight: FontWeight = AndroidWeights.emphasis,
    click: () -> Unit,
) {
    val compact = style == TextActionStyle.CompactWhite
    val fill = when (style) {
        TextActionStyle.Primary -> if (enabled) colors.accent else colors.inputBoundary
        TextActionStyle.Destructive -> if (enabled) colors.destructive else colors.inputBoundary
        TextActionStyle.Neutral -> colors.inputSurface
        TextActionStyle.Outlined, TextActionStyle.Plain -> Color.Transparent
        TextActionStyle.CompactWhite -> if (enabled) Color.White else colors.inputSurface
    }
    val ink = when {
        !enabled -> colors.inputHint
        style == TextActionStyle.Destructive -> colors.background
        style == TextActionStyle.Primary || compact -> Color.Black
        else -> colors.foreground
    }
    val shape = if (compact) RoundedCornerShape(AndroidControlSize.compactTextCorner) else CircleShape
    val outline = when {
        compact -> Modifier.border(1.dp, colors.inputBoundary, shape)
        style == TextActionStyle.Outlined -> Modifier.border(1.dp, colors.sheetControlBoundary, shape)
        style == TextActionStyle.Neutral -> Modifier.sheetControlBorder(shape)
        else -> Modifier
    }
    val target = if (compact) Modifier else Modifier.heightIn(min = AndroidControlSize.target)
    val horizontalInset = when {
        compact -> AndroidControlSize.compactTextInset
        style == TextActionStyle.Outlined -> SettingsDesign.gap
        icon != null -> TextActionDesign.iconInset
        else -> AndroidControlSize.textInset
    }
    val verticalInset = if (compact) AndroidControlSize.compactTextVerticalInset else AndroidControlSize.textVerticalInset
    var focused by remember { mutableStateOf(false) }
    val focusOutline = if (focused && enabled) Modifier.drawWithContent {
        drawContent()
        val outline = shape.createOutline(size, layoutDirection, this)
        val stroke = TextActionDesign.focusOutline.toPx()
        val outer = if (colors.dark) Color.White else Color.Black
        val inner = if (colors.dark) Color.Black else Color.White
        // The shape clips half of each stroke. Two colors keep the ring visible on light and dark fills.
        drawOutline(outline, inner, style = Stroke(stroke * 4))
        drawOutline(outline, outer, style = Stroke(stroke * 2))
    } else Modifier
    val action: @Composable () -> Unit = {
        Row(
            modifier.then(target)
                .clip(shape).background(fill).then(outline).then(focusOutline)
                .onFocusChanged { focused = it.isFocused }
                .clickable(enabled = enabled, role = Role.Button, onClick = click)
                .padding(horizontal = horizontalInset, vertical = verticalInset),
            horizontalArrangement = Arrangement.spacedBy(TextActionDesign.iconGap, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) UiGlyph(icon, ink, iconSize = AndroidControlSize.inlineIcon)
            Text(title, color = ink, fontSize = TextActionDesign.labelSize, fontWeight = labelWeight)
        }
    }
    if (compact) {
        val configuration = LocalViewConfiguration.current
        val compactConfiguration = remember(configuration) {
            object : ViewConfiguration by configuration {
                override val minimumTouchTargetSize = DpSize.Zero
            }
        }
        CompositionLocalProvider(LocalViewConfiguration provides compactConfiguration, content = action)
    } else action()
}
