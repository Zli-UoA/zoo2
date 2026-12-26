package zoo.android.ui

import androidx.compose.animation.core.animate
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.IntSize
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.runtime.*
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.flow.collectLatest
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sign

internal val LocalTimelineImageRetry = staticCompositionLocalOf<suspend (TimelineMedia) -> ImageBitmap?> { { null } }

@Composable
internal fun TimelineImageViewer(
    selection: TimelineMediaSelection, dismiss: () -> Unit, openOriginal: (TimelineMedia) -> Unit,
    export: (TimelineMedia, ImageExport) -> Unit,
) {
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(
        usePlatformDefaultWidth = false, decorFitsSystemWindows = false,
    )) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            window?.let {
                it.setDimAmount(0f)
                WindowCompat.getInsetsController(it, it.decorView).apply {
                    show(WindowInsetsCompat.Type.systemBars())
                }
            }
        }
        Box(Modifier.fillMaxSize().safeDrawingPadding()) { TimelineImagePages(selection, openOriginal, export, dismiss) }
    }
}

@Composable
internal fun TimelineImagePages(
    selection: TimelineMediaSelection, openOriginal: (TimelineMedia) -> Unit = {},
    export: (TimelineMedia, ImageExport) -> Unit = { _, _ -> }, dismiss: () -> Unit,
) {
    val pager = rememberPagerState(initialPage = selection.initialPage) { selection.items.size }
    val revealed = remember(selection) { mutableStateMapOf(selection.initialPage to true) }
    var offset by remember(selection) { mutableFloatStateOf(0f) }
    val zoom = remember(selection, pager.currentPage) { ImageZoom() }
    val closeLabel = androidLabel("common.close", "閉じる")
    BoxWithConstraints(Modifier.fillMaxSize().testTag("timeline-image-viewer")) {
        val height = with(LocalDensity.current) { maxHeight.toPx().coerceAtLeast(1f) }
        val drag = rememberDraggableState { delta -> offset = (offset + delta).coerceIn(-height, height) }
        Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 1f - (abs(offset) / height).coerceIn(0f, 1f))))
        HorizontalPager(
            state = pager, userScrollEnabled = zoom.scale == 1f, beyondViewportPageCount = 1, pageSpacing = 12.dp,
            modifier = Modifier.matchParentSize()
                .offset { IntOffset(0, offset.roundToInt()) }
                .draggable(drag, Orientation.Vertical, enabled = zoom.scale == 1f, onDragStopped = {
                    val exits = zoom.scale == 1f && abs(offset) >= height * 0.22f
                    if (exits) {
                        animate(offset, sign(offset) * height) { value, _ -> offset = value }
                        dismiss()
                    } else {
                        animate(offset, 0f) { value, _ -> offset = value }
                    }
                })
                .semantics { customActions = listOf(CustomAccessibilityAction(closeLabel) { dismiss(); true }) },
        ) { index ->
            val item = selection.items[index]
            val image = remember(item) { item.copy(useThumbnail = false) }
            val hidden = image.sensitive && revealed[index] != true
            val isDenied = LocalAttachmentImageDenied.current
            val denied = image.attachmentId?.let(isDenied) == true
            val cached = LocalCachedTimelineImage.current
            val load = LocalTimelineImage.current
            val loadWithPreview = LocalTimelineImageWithPreview.current
            val retry = LocalTimelineImageRetry.current
            var attempt by remember(image) { mutableIntStateOf(0) }
            val result = key(image, hidden, cached, load, loadWithPreview, retry, isDenied) {
                val initial = remember { if (hidden || denied) null else cached(image) }
                val thumbnail = remember { if (initial == null && !hidden && !denied) cached(item) else null }
                var state by remember { mutableStateOf(ViewerImage(original = initial, preview = thumbnail)) }
                LaunchedEffect(attempt) {
                    if (hidden) return@LaunchedEffect
                    state = state.copy(failed = false)
                    var first = true
                    snapshotFlow { image.attachmentId?.let(isDenied) == true }.collectLatest { blocked ->
                        val opening = first
                        first = false
                        if (blocked && !opening) {
                            state = ViewerImage(failed = true)
                            return@collectLatest
                        }
                        if (opening && initial != null && image.attachmentId == null) return@collectLatest

                        val loaded = when {
                            opening && attempt > 0 -> retry(image)
                            opening && loadWithPreview != null -> loadWithPreview(image) { state = state.copy(preview = it) }
                            else -> load(image)
                        }
                        state = if (image.attachmentId?.let(isDenied) == true) ViewerImage(failed = true)
                        else state.copy(original = loaded, failed = loaded == null)
                    }
                }
                state
            }
            val bitmap = (result.original ?: result.preview).takeUnless { denied }
            val blur = rememberMediaBlurHash(image.blurhash.takeIf { bitmap == null && !denied })
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                if (bitmap != null) {
                    val current = index == pager.currentPage
                    DisposableEffect(current, zoom) { onDispose { if (current) zoom.reset() } }
                    Image(bitmap, image.description ?: image.name, Modifier.fillMaxSize().testTag("viewer-image-$index")
                        .then(if (current) Modifier.zoomableImage(zoom, bitmap) else Modifier),
                        contentScale = ContentScale.Fit)
                } else {
                    blur?.let {
                        BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            val ratio = image.imageAspectRatio?.takeIf { it > 0f && it.isFinite() } ?: 4f / 3f
                            val width = minOf(maxWidth, maxHeight * ratio)
                            Image(it, null, Modifier.size(width, width / ratio), contentScale = ContentScale.FillBounds)
                        }
                    }
                }
                if (!hidden) {
                    val hasSource = image.attachmentId != null || image.url != null ||
                        image.previewUrl != null || image.thumbnailUrl != null
                    if (denied || (result.failed && (hasSource || blur == null))) {
                        Column(Modifier.background(Color.Black.copy(alpha = 0.75f)).padding(12.dp),
                            horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(androidLabel("attachments.imagePreviewFailed", "画像を読み込めませんでした"), color = Color.White)
                            UiIconButton(UiIcon.Refresh, androidLabel("attachments.retry", "再試行"), Color.White,
                                { attempt++ })
                        }
                    } else if (bitmap == null && blur == null) {
                        CircularProgressIndicator(color = Color.White)
                    }
                }
                if (hidden) {
                    val label = androidLabel("attachments.showSensitive", "画像を表示")
                    Box(Modifier.matchParentSize()
                        .clickable(role = Role.Button) { revealed[index] = true }
                        .semantics { contentDescription = label },
                        contentAlignment = Alignment.Center) {
                        if (blur == null) Text(label, color = Color.White)
                    }
                } else if (index == pager.currentPage && !denied) {
                    val fill = Color.Black.copy(alpha = 0.65f)
                    Row(Modifier.align(Alignment.TopEnd).padding(AndroidControlSize.postActionInset),
                        horizontalArrangement = Arrangement.spacedBy(AndroidControlSize.postActionInset)) {
                        if (result.original != null) {
                            UiIconButton(UiIcon.Download, androidLabel("common.save", "保存"), Color.White,
                                { export(item, ImageExport.Save) }, fill = fill)
                            UiIconButton(UiIcon.Share, androidLabel("attachments.share", "共有"), Color.White,
                                { export(item, ImageExport.Share) }, fill = fill)
                        }
                        if (image.attachmentId != null || image.url != null) {
                            UiIconButton(UiIcon.External, androidLabel("attachments.openOriginal", "元のファイル"),
                                Color.White, { openOriginal(item) }, fill = fill)
                        }
                    }
                }
            }
        }
    }
}

internal enum class ImageExport { Save, Share }

private data class ViewerImage(
    val original: ImageBitmap? = null,
    val preview: ImageBitmap? = null,
    val failed: Boolean = false,
)

private class ImageZoom {
    var scale by mutableFloatStateOf(1f)
        private set
    var translation by mutableStateOf(Offset.Zero)
        private set

    fun reset() {
        scale = 1f
        translation = Offset.Zero
    }

    fun transform(view: IntSize, image: ImageBitmap, focus: Offset, factor: Float, pan: Offset) {
        val next = (scale * factor).coerceIn(1f, 4f)
        val center = Offset(view.width / 2f, view.height / 2f)
        val moved = translation + pan + (focus - center - translation) * (1f - next / scale)
        val fit = minOf(view.width.toFloat() / image.width, view.height.toFloat() / image.height)
        val x = (image.width * fit * next / 2 - center.x).coerceAtLeast(0f)
        val y = (image.height * fit * next / 2 - center.y).coerceAtLeast(0f)
        translation = Offset(moved.x.coerceIn(-x, x), moved.y.coerceIn(-y, y))
        scale = next
    }
}

private fun Modifier.zoomableImage(zoom: ImageZoom, bitmap: ImageBitmap) = clipToBounds()
    .pointerInput(zoom, bitmap) {
        detectTapGestures(onDoubleTap = { point ->
            if (zoom.scale > 1f) zoom.reset() else zoom.transform(size, bitmap, point, 2f, Offset.Zero)
        })
    }
    .pointerInput(zoom, bitmap) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            // 等倍に戻ったあとも、最後の指が離れるまでページ送りや閉じる操作に渡さない。
            var transforming = false
            do {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                if (!transforming) {
                    val pinch = event.changes.count { it.pressed } >= 2
                    val pan = zoom.scale > 1f && event.changes.any {
                        it.id == down.id && (it.position - down.position).getDistance() > viewConfiguration.touchSlop
                    }
                    transforming = pinch || pan
                }
                if (transforming) {
                    val focus = event.calculateCentroid(useCurrent = false)
                    if (focus != Offset.Unspecified && event.changes.any { it.pressed }) {
                        zoom.transform(size, bitmap, focus, event.calculateZoom(), event.calculatePan())
                    }
                    event.changes.forEach { it.consume() }
                }
            } while (event.changes.any { it.pressed })
        }
    }
    .graphicsLayer {
        scaleX = zoom.scale
        scaleY = zoom.scale
        translationX = zoom.translation.x
        translationY = zoom.translation.y
    }
