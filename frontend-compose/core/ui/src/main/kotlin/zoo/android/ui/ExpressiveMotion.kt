package zoo.android.ui

import android.os.SystemClock
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.Alignment
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.layout.positionOnScreen
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp

object ExpressiveMotion {
    val spatial = CubicBezierEasing(0.2f, 0f, 0f, 1f)
    val effects = CubicBezierEasing(0.2f, 0f, 0.4f, 1f)

    fun <T> expand() = tween<T>(ExpressiveMotionDesign.expandMillis, easing = spatial)
    fun <T> contract() = tween<T>(ExpressiveMotionDesign.contractMillis, easing = spatial)
    fun <T> settle() = tween<T>(ExpressiveMotionDesign.settleMillis, easing = spatial)
    fun <T> effect() = tween<T>(ExpressiveMotionDesign.settleMillis, easing = effects)
}

val LocalNavigationMotionOrigin = staticCompositionLocalOf<(AndroidUiAction, Rect) -> Unit> { { _, _ -> } }

/** 座標は押したときに測る。Lazy 行が移動した場合にも最新の位置を使う。 */
class MotionOrigin {
    internal var coordinates: LayoutCoordinates? by mutableStateOf(null)
        private set

    private var hideThumbnail by mutableStateOf(false)

    fun hideThumbnailWhileViewing(): () -> Unit {
        hideThumbnail = true
        return { hideThumbnail = false }
    }

    internal val thumbnailVisibility = Modifier.drawWithContent { if (!hideThumbnail) drawContent() }

    val modifier = Modifier.onGloballyPositioned { coordinates = it }

    fun bounds(): Rect? = coordinates?.takeIf { it.isAttached }?.boundsInWindow()
        ?.takeUnless { it.isEmpty || !it.isFinite }

    fun screenBounds(): Rect? {
        val current = coordinates?.takeIf { it.isAttached } ?: return null
        return bounds()?.translate(current.positionOnScreen() - current.positionInWindow())?.takeIf { it.isFinite }
    }

    fun screenPosition(): Offset? = coordinates?.takeIf { it.isAttached }?.positionOnScreen()?.takeIf { it.x.isFinite() && it.y.isFinite() }
}

@Composable
fun rememberMotionOrigin() = remember { MotionOrigin() }

class ImageMotionOrigin {
    data class Source(val location: MotionOrigin, val scale: ContentScale, val alignment: Alignment)

    private data class Capture(val key: String, val source: Source, val capturedAt: Long)
    private var pending: Capture? = null

    internal fun capture(media: TimelineMedia, source: Source?) {
        pending = source?.let { Capture(media.key, it, SystemClock.uptimeMillis()) }
    }

    fun take(media: TimelineMedia): Source? {
        val source = pending?.takeIf {
            it.key == media.key && SystemClock.uptimeMillis() - it.capturedAt < ExpressiveMotionDesign.originExpiryMillis
        }?.source
        pending = null
        return source
    }
}

val LocalImageMotionOrigin = staticCompositionLocalOf<ImageMotionOrigin?> { null }
val LocalComposerSheetOrigin = staticCompositionLocalOf<(Float?) -> Unit> { {} }

@Composable
fun rememberNavigationMotionOrigin(): NavigationMotionOrigin {
    val report = LocalNavigationMotionOrigin.current
    return remember(report) { NavigationMotionOrigin(report) }
}

class NavigationMotionOrigin internal constructor(private val report: (AndroidUiAction, Rect) -> Unit) {
    private val origin = MotionOrigin()
    val modifier get() = origin.modifier
    fun screenBounds() = origin.screenBounds()

    fun report(action: AndroidUiAction) {
        origin.bounds()?.let { report(action, it) }
    }

    fun dispatch(action: AndroidUiAction, dispatch: (AndroidUiAction) -> Unit) {
        report(action)
        dispatch(action)
    }
}

/** レイアウトやセマンティクスを移動させず、一覧の行と画面を一枚の面として描く。 */
@Composable
fun Modifier.expandFrom(origin: Rect, colors: AndroidColors, progress: () -> Float): Modifier {
    val surface = rememberMotionOrigin()
    return then(surface.modifier).drawWithCache {
        val path = Path()
        val paint = Paint()
        val corner = ExpressiveMotionDesign.originCorner.toPx()
        val stroke = Stroke(ExpressiveMotionDesign.surfaceOutline.toPx())
        onDrawWithContent {
            val fraction = progress().coerceIn(0f, 1f)
            if (fraction == 1f) {
                drawContent()
                return@onDrawWithContent
            }
            if (fraction == 0f) return@onDrawWithContent
            val windowOffset = surface.coordinates?.takeIf { it.isAttached }?.localToWindow(Offset.Zero) ?: Offset.Zero
            // 別ペインの行は詳細ペインに近い辺へ投影する。ペインの縦位置がずれても面を描き続ける。
            val start = projectMotionOrigin(origin.translate(-windowOffset), size)
            val bounds = Rect(
                lerp(start.left, 0f, fraction), lerp(start.top, 0f, fraction),
                lerp(start.right, size.width, fraction), lerp(start.bottom, size.height, fraction),
            )
            val radius = corner * (1f - fraction)
            path.rewind()
            path.addRoundRect(RoundRect(bounds, CornerRadius(radius)))
            clipPath(path) {
                drawRect(colors.background, alpha = (fraction / ExpressiveMotionDesign.contentRevealEnd).coerceAtMost(1f))
                val reveal = ((fraction - ExpressiveMotionDesign.contentRevealStart) /
                    (ExpressiveMotionDesign.contentRevealEnd - ExpressiveMotionDesign.contentRevealStart)).coerceIn(0f, 1f)
                if (reveal > 0f) {
                    drawIntoCanvas { canvas ->
                        if (reveal < 1f) {
                            paint.alpha = reveal
                            canvas.saveLayer(bounds, paint)
                        }
                        translate(bounds.left * (1f - fraction), bounds.top * (1f - fraction)) {
                            this@onDrawWithContent.drawContent()
                        }
                        if (reveal < 1f) canvas.restore()
                    }
                }
            }
            drawPath(path, colors.inputBoundary, alpha = 1f - fraction, style = stroke)
        }
    }
}


internal fun projectMotionOrigin(origin: Rect, surface: Size): Rect {
    // 接していない辺も最小1pxの範囲に収めて、位置とサイズの補間を続ける。
    val minWidth = minOf(1f, surface.width)
    val minHeight = minOf(1f, surface.height)
    val left = origin.left.coerceIn(0f, surface.width - minWidth)
    val top = origin.top.coerceIn(0f, surface.height - minHeight)
    return Rect(left, top, origin.right.coerceIn(left + minWidth, surface.width),
        origin.bottom.coerceIn(top + minHeight, surface.height))
}
