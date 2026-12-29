package zoo.android.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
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
    val scheme = MaterialTheme.colorScheme
    val outline = if (enabled && scheme.surface.luminance() < 0.5f) scheme.onSurface else null
    val progress = animateFloatAsState(
        if (checked) 1f else 0f, if (LocalReducedMotion.current) snap() else tween(design.durationMillis), label = "SettingsSwitch",
    )
    var track = Modifier.size(design.width, design.height)
    val target = if (onCheckedChange == null) modifier else {
        val interactions = remember { MutableInteractionSource() }
        val ink = if (checked) colors.checkedThumbColor else colors.uncheckedThumbColor
        track = track.clip(CircleShape).indication(interactions, ripple(bounded = false, color = ink))
        modifier.heightIn(min = AndroidControlSize.target).toggleable(
            checked, interactions, indication = null, enabled = enabled, role = Role.Switch, onValueChange = onCheckedChange,
        )
    }
    Box(target, contentAlignment = Alignment.Center) {
        Canvas(track) {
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
            val center = Offset(x, radius)
            val thumbRadius = (design.offRadius + (design.onRadius - design.offRadius) * t).toPx()
            drawCircle(thumb, thumbRadius, center)
            // 暗いテーマでは途中でつまみとトラックの明度が一致する。両端では輪郭を消す。
            if (outline != null && t > 0f && t < 1f) {
                val width = design.thumbOutline.toPx()
                drawCircle(outline, thumbRadius - width / 2, center,
                    alpha = 0.85f * 4 * t * (1 - t), style = Stroke(width))
            }
        }
    }
}
