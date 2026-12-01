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
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight

internal enum class TextActionStyle { Primary, Neutral, Plain, CompactWhite }

@Composable
internal fun TextAction(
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
        TextActionStyle.Neutral -> colors.inputSurface
        TextActionStyle.Plain -> Color.Transparent
        TextActionStyle.CompactWhite -> if (enabled) Color.White else colors.inputSurface
    }
    val ink = when {
        !enabled -> colors.inputHint
        style == TextActionStyle.Primary || compact -> Color.Black
        else -> colors.foreground
    }
    val shape = if (compact) RoundedCornerShape(AndroidControlSize.compactTextCorner) else CircleShape
    val outline = if (compact) Modifier.border(1.dp, colors.inputBoundary, shape) else Modifier
    val target = if (compact) Modifier else Modifier.heightIn(min = AndroidControlSize.target)
    val horizontalInset = when {
        compact -> AndroidControlSize.compactTextInset
        icon != null -> 16.dp
        else -> AndroidControlSize.textInset
    }
    val verticalInset = if (compact) AndroidControlSize.compactTextVerticalInset else AndroidControlSize.textVerticalInset
    val action: @Composable () -> Unit = {
        Row(
            modifier.then(target)
                .clip(shape).background(fill).then(outline)
                .clickable(enabled = enabled, role = Role.Button, onClick = click)
                .padding(horizontal = horizontalInset, vertical = verticalInset),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) UiGlyph(icon, ink, iconSize = AndroidControlSize.inlineIcon)
            Text(title, color = ink, fontSize = 15.sp, fontWeight = labelWeight)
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

@Composable
internal fun DialogAction(title: String, icon: UiIcon, enabled: Boolean = true, click: () -> Unit) {
    TextButton(onClick = click, enabled = enabled) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            UiGlyph(icon, androidx.compose.material3.LocalContentColor.current, iconSize = AndroidControlSize.inlineIcon)
            Text(title, fontWeight = AndroidWeights.emphasis)
        }
    }
}
