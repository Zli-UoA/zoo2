package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun ScopeTab(
    label: String, selected: Boolean, colors: AndroidColors, modifier: Modifier = Modifier,
    enabled: Boolean = true, select: () -> Unit,
) {
    val interactions = remember { MutableInteractionSource() }
    Box(modifier.heightIn(min = AndroidControlSize.target).widthIn(min = AndroidControlSize.target)
        .selectable(selected, interactions, indication = null, enabled = enabled, role = Role.Tab, onClick = select),
        contentAlignment = Alignment.Center) {
        Text(label, Modifier.clip(CircleShape).background(if (selected) colors.headerLight else Color.Transparent)
            .indication(interactions, ripple(bounded = false))
            .padding(horizontal = 12.dp, vertical = 3.dp), color = if (selected) colors.foreground else colors.secondary,
            fontSize = 14.sp, fontWeight = if (selected) AndroidWeights.emphasis else AndroidWeights.body)
    }
}
