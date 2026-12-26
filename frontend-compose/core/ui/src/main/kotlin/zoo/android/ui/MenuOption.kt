package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun ZooDropdownMenu(
    colors: AndroidColors, expanded: Boolean, onDismissRequest: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    DropdownMenu(
        expanded, onDismissRequest, shape = PopupDesign.menuShape,
        containerColor = colors.background, border = PopupDesign.border(colors),
        tonalElevation = 0.dp, content = content,
    )
}

@Composable
internal fun MenuOption(label: String, colors: AndroidColors, icon: UiIcon? = null,
    chosen: Boolean? = null, selectedSurface: Color = colors.mentionBackground, click: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label, color = colors.foreground,
            fontWeight = if (chosen == true) AndroidWeights.emphasis else AndroidWeights.label) },
        leadingIcon = icon?.let { { UiGlyph(it, colors.secondary, AndroidControlSize.inlineIcon) } },
        trailingIcon = chosen?.let { active -> {
            Box(Modifier.size(AndroidControlSize.inlineIcon)) {
                if (active) UiGlyph(UiIcon.Check, colors.foreground, AndroidControlSize.inlineIcon)
            }
        } },
        modifier = if (chosen == null) Modifier else Modifier
            .then(if (chosen) Modifier.background(selectedSurface) else Modifier)
            .semantics { selected = chosen; role = Role.RadioButton },
        onClick = click,
    )
}
