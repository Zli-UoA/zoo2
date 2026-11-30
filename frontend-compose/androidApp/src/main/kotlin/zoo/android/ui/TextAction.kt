package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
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
    val outline = if (compact) Modifier.border(1.dp, colors.inputBoundary, CircleShape) else Modifier
    val horizontalInset = when {
        compact -> AndroidControlSize.compactTextInset
        icon != null -> 16.dp
        else -> AndroidControlSize.textInset
    }
    val verticalInset = if (compact) AndroidControlSize.compactTextVerticalInset else AndroidControlSize.textVerticalInset
    Box(
        modifier.heightIn(min = AndroidControlSize.target).clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = click),
        contentAlignment = Alignment.Center,
        propagateMinConstraints = !compact,
    ) {
        Row(
            Modifier.clip(CircleShape).background(fill).then(outline)
                .padding(horizontal = horizontalInset, vertical = verticalInset),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) UiGlyph(icon, ink, iconSize = AndroidControlSize.inlineIcon)
            Text(title, color = ink, fontSize = 15.sp, fontWeight = labelWeight)
        }
    }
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
