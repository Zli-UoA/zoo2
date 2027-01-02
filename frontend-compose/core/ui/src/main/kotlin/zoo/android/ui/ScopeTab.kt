package zoo.android.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.sp

@Composable
fun ScopeTab(
    label: String, selected: Boolean, colors: AndroidColors, modifier: Modifier = Modifier,
    enabled: Boolean = true, select: () -> Unit,
) {
    val interactions = remember { MutableInteractionSource() }
    val shape = ScopeSelectionDesign.shape
    val outline = if (selected && enabled) Modifier.border(ScopeSelectionDesign.outline(colors), shape) else Modifier
    val ink = when {
        !enabled -> colors.foreground.copy(alpha = disabledControlAlpha)
        selected -> colors.foreground
        else -> colors.secondary
    }
    Box(modifier.heightIn(min = AndroidControlSize.target).widthIn(min = AndroidControlSize.target)
        .selectable(selected, interactions, indication = null, enabled = enabled, role = Role.Tab, onClick = select),
        contentAlignment = Alignment.Center) {
        Text(label, Modifier.clip(shape).selectionBackground(selected, colors.headerLight).then(outline)
            .indication(interactions, ripple(bounded = false))
            .padding(horizontal = ScopeSelectionDesign.pillInset, vertical = ScopeSelectionDesign.pillVerticalInset), color = ink,
            textAlign = TextAlign.Center,
            fontSize = 14.sp, fontWeight = if (selected) AndroidWeights.emphasis else AndroidWeights.body)
    }
}
