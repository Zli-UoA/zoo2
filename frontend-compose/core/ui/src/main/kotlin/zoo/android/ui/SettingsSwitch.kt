package zoo.android.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.SwitchDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.LayoutDirection

/** 行全体で切り替える場合は行だけが操作と読み上げを受け持つ。 */
@Composable
fun SettingsSwitch(
    checked: Boolean,
    onCheckedChange: ((Boolean) -> Unit)?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val design = SettingsSwitchDesign
    val colors = SwitchDefaults.colors()
    val progress = animateFloatAsState(
        if (checked) 1f else 0f, tween(design.durationMillis), label = "SettingsSwitch",
    )
    val target = if (onCheckedChange == null) modifier else modifier
        .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = onCheckedChange)
        .heightIn(min = AndroidControlSize.target)
    Box(target, contentAlignment = Alignment.Center) {
        Canvas(Modifier.size(design.width, design.height)) {
            // 進捗はここだけで読み、つまみの移動・拡縮と配色を同じフレームで描く。
            val t = progress.value
            val track = if (enabled) lerp(colors.uncheckedTrackColor, colors.checkedTrackColor, t)
                else lerp(colors.disabledUncheckedTrackColor, colors.disabledCheckedTrackColor, t)
            val border = if (enabled) lerp(colors.uncheckedBorderColor, colors.checkedBorderColor, t)
                else lerp(colors.disabledUncheckedBorderColor, colors.disabledCheckedBorderColor, t)
            val thumb = if (enabled) lerp(colors.uncheckedThumbColor, colors.checkedThumbColor, t)
                else lerp(colors.disabledUncheckedThumbColor, colors.disabledCheckedThumbColor, t)
            val radius = size.height / 2
            drawRoundRect(track, cornerRadius = CornerRadius(radius))
            val stroke = design.border.toPx()
            val inset = stroke / 2
            drawRoundRect(border, Offset(inset, inset), Size(size.width - stroke, size.height - stroke),
                CornerRadius(radius - inset), style = Stroke(stroke))
            val position = if (layoutDirection == LayoutDirection.Rtl) 1f - t else t
            val x = radius + (size.width - size.height) * position
            drawCircle(thumb, (design.offRadius + (design.onRadius - design.offRadius) * t).toPx(), Offset(x, radius))
        }
    }
}
