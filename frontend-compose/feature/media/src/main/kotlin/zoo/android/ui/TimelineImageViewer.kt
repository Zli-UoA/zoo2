package zoo.android.ui

import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.activity.compose.PredictiveBackHandler
import androidx.activity.findViewTreeOnBackPressedDispatcherOwner
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.IntOffset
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.sign
import kotlin.math.roundToInt

@Composable
fun TimelineImageViewer(
    selection: TimelineMediaSelection, dismiss: () -> Unit, openOriginal: (TimelineMedia) -> Unit,
    origin: ImageMotionOrigin.Source? = null,
    export: (TimelineMedia, ImageExport) -> Unit,
) {
    val dismissRequest = remember(selection) { ViewerDismiss() }
    Dialog(onDismissRequest = { dismissRequest.close?.invoke() ?: dismiss() }, properties = DialogProperties(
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
        Box(Modifier.fillMaxSize().safeDrawingPadding()) {
            TimelineImagePages(selection, openOriginal, export, origin, dismissRequest, dismiss)
        }
    }
}

private class ViewerDismiss { var close: (() -> Unit)? = null }

@Composable
fun TimelineImagePages(
    selection: TimelineMediaSelection, openOriginal: (TimelineMedia) -> Unit = {},
    export: (TimelineMedia, ImageExport) -> Unit = { _, _ -> }, dismiss: () -> Unit,
) = TimelineImagePages(selection, openOriginal, export, null, null, dismiss)

@Composable
private fun TimelineImagePages(
    selection: TimelineMediaSelection, openOriginal: (TimelineMedia) -> Unit,
    export: (TimelineMedia, ImageExport) -> Unit, origin: ImageMotionOrigin.Source?,
    dismissRequest: ViewerDismiss?, dismiss: () -> Unit,
) {
    val pager = rememberPagerState(initialPage = selection.initialPage) { selection.items.size }
    val revealed = remember(selection) { mutableStateMapOf(selection.initialPage to true) }
    var offset by remember(selection) { mutableFloatStateOf(0f) }
    val zoom = remember(selection, pager.currentPage) { ImageZoom() }
    val originalSize by remember(zoom) { derivedStateOf { zoom.scale == 1f } }
    val reduced = LocalReducedMotion.current
    val reducedMotion = rememberUpdatedState(reduced)
    val transition = remember(selection) { Animatable(if (!reduced && origin?.location?.screenBounds() != null) 0f else 1f) }
    val backProgress = remember(selection) { Animatable(0f) }
    var backFromThumbnail by remember(selection) { mutableStateOf(false) }
    var backDirection by remember(selection) { mutableFloatStateOf(1f) }
    var closing by remember(selection) { mutableStateOf<Job?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(zoom, reduced) {
        if (reduced) zoom.completeAnimation()
    }
    val close by rememberUpdatedState(dismiss)
    fun matchingOrigin() = origin?.takeIf { pager.currentPage == selection.initialPage && originalSize &&
        !pager.isScrollInProgress && it.location.screenBounds() != null }
    LaunchedEffect(selection, reduced) {
        if (reduced) {
            val closingNow = closing?.isActive == true
            closing?.cancel()
            transition.snapTo(1f)
            if (closingNow) close()
        } else if (transition.value < 1f && closing?.isActive != true) {
            transition.animateTo(1f, ExpressiveMotion.expand())
        }
    }
    fun requestClose(): Boolean {
        if (closing?.isActive == true) return true
        if (reducedMotion.value || matchingOrigin() == null) return false
        closing = scope.launch {
            transition.animateTo(0f, ExpressiveMotion.contract())
            close()
        }
        return true
    }
    fun dismissWithMotion() { if (!requestClose()) close() }
    SideEffect { dismissRequest?.close = ::dismissWithMotion }
    // 画像の窓が戻る操作を受け、背後の Activity の履歴には渡さない。
    val dialogBack = LocalView.current.findViewTreeOnBackPressedDispatcherOwner().takeIf { dismissRequest != null }
    if (dialogBack != null) CompositionLocalProvider(LocalOnBackPressedDispatcherOwner provides dialogBack) {
        PredictiveBackHandler(!reduced) { events ->
            backFromThumbnail = matchingOrigin() != null
            backProgress.snapTo(0f)
            try {
                events.collect {
                    if (backFromThumbnail && matchingOrigin() == null) backFromThumbnail = false
                    backDirection = if (it.swipeEdge == androidx.activity.BackEventCompat.EDGE_RIGHT) -1f else 1f
                    backProgress.snapTo(it.progress)
                }
            } catch (cancelled: CancellationException) {
                scope.launch { backProgress.animateTo(0f, ExpressiveMotion.settle()) }
                throw cancelled
            }
            if (backFromThumbnail && matchingOrigin() != null) {
                val fraction = 1f - ExpressiveMotionDesign.backPreviewFraction * backProgress.value
                transition.snapTo(minOf(transition.value, fraction))
                backProgress.snapTo(0f)
                dismissWithMotion()
            } else if (backProgress.value > 0f) {
                backFromThumbnail = false
                backProgress.animateTo(1f, ExpressiveMotion.contract())
                close()
            } else dismissWithMotion()
        }
    }
    fun surfaceProgress() = minOf(transition.value,
        if (backFromThumbnail) 1f - ExpressiveMotionDesign.backPreviewFraction * backProgress.value else 1f)
    fun unanchoredBack() = if (backFromThumbnail) 0f else backProgress.value
    val closeLabel = androidLabel("common.close", "閉じる")
    BoxWithConstraints(Modifier.fillMaxSize().testTag("timeline-image-viewer")) {
        val height = with(LocalDensity.current) { maxHeight.toPx().coerceAtLeast(1f) }
        Box(Modifier.matchParentSize().drawBehind {
            val dragAlpha = 1f - (abs(offset) / height).coerceIn(0f, 1f)
            drawRect(Color.Black, alpha = dragAlpha * surfaceProgress() * (1f - unanchoredBack()))
        })
        HorizontalPager(
            state = pager, userScrollEnabled = originalSize, beyondViewportPageCount = 1, pageSpacing = 12.dp,
            modifier = Modifier.matchParentSize()
                .graphicsLayer {
                    val back = unanchoredBack()
                    translationY = offset
                    translationX = backDirection * size.width * BackMotion.travelFraction * back
                    scaleX = 1f - ExpressiveMotionDesign.unanchoredTravel * back
                    scaleY = scaleX
                    alpha = 1f - back
                }
                .pointerInput(zoom, originalSize, reduced, height) {
                    if (!originalSize) return@pointerInput
                    try {
                        coroutineScope {
                            var settling: Job? = null
                            fun settle(exits: Boolean) {
                                if (exits && requestClose()) return
                                settling = launch {
                                    val target = if (exits) sign(offset) * height else 0f
                                    val duration = if (exits) BackMotion.closeMillis else BackMotion.cancelMillis
                                    if (reduced) offset = target
                                    else animate(offset, target, animationSpec = tween(duration, easing = ExpressiveMotion.spatial)) { value, _ ->
                                        offset = value
                                    }
                                    if (exits) close()
                                }
                            }
                            // OS に操作を取り消されたときは、しきい値を越えていても画像を閉じない。
                            detectVerticalDragGestures(
                                onDragStart = {
                                    settling?.cancel()
                                    if (closing?.isActive == true) {
                                        closing?.cancel()
                                        launch { transition.animateTo(1f, ExpressiveMotion.settle()) }
                                    }
                                },
                                onDragCancel = { settle(false) },
                                onDragEnd = { settle(zoom.scale == 1f && abs(offset) >= height * ImageViewerDesign.dismissFraction) },
                            ) { _, delta -> offset = (offset + delta).coerceIn(-height, height) }
                        }
                    } finally {
                        offset = 0f
                    }
                }
                .semantics { customActions = listOf(CustomAccessibilityAction(closeLabel) { dismissWithMotion(); true }) },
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
            val imageStage = when {
                hidden -> "hidden"
                denied || result.failed -> "failed"
                result.original != null -> "original"
                result.preview != null -> "preview"
                else -> "loading"
            }
            Box(Modifier.fillMaxSize().contentArrival(imageStage, enabled = !reduced && !hidden && !denied),
                contentAlignment = Alignment.Center) {
                if (bitmap != null) {
                    val current = index == pager.currentPage
                    val thumbnail = origin.takeIf { index == selection.initialPage && current }
                    if (thumbnail != null) DisposableEffect(thumbnail) {
                        val show = thumbnail.location.hideThumbnailWhileViewing()
                        onDispose(show)
                    }
                    val source = thumbnail.takeIf { originalSize }
                    DisposableEffect(current, zoom) { onDispose { if (current) zoom.reset() } }
                    Image(bitmap, image.description ?: image.name, Modifier.fillMaxSize().testTag("viewer-image-$index")
                        .then(if (source != null && !reduced) Modifier.imageSurface(bitmap, source, ::surfaceProgress) else Modifier)
                        .then(if (current) Modifier.zoomableImage(zoom, bitmap, reducedMotion) else Modifier),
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
                    Row(Modifier.align(Alignment.TopEnd).graphicsLayer { alpha = surfaceProgress() }
                        .padding(AndroidControlSize.postActionInset),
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

@Composable
private fun Modifier.imageSurface(
    image: ImageBitmap, source: ImageMotionOrigin.Source, progress: () -> Float,
): Modifier {
    val surface = rememberMotionOrigin()
    return then(surface.modifier).drawWithCache {
        val path = Path()
        val corner = ImageViewerDesign.thumbnailCorner.toPx()
        val imageSize = Size(image.width.toFloat(), image.height.toFloat())
        val fit = ContentScale.Fit.computeScaleFactor(imageSize, size)
        val fitted = Size(imageSize.width * fit.scaleX, imageSize.height * fit.scaleY)
        val end = Rect(Offset((size.width - fitted.width) / 2, (size.height - fitted.height) / 2), fitted)
        onDrawWithContent {
            val fraction = progress().coerceIn(0f, 1f)
            val start = source.location.screenBounds()
            val local = surface.screenPosition()
            if (start == null || local == null || fraction == 1f) {
                drawContent()
                return@onDrawWithContent
            }
            val originScale = source.scale.computeScaleFactor(imageSize, start.size)
            val visible = IntSize(
                minOf(start.width, imageSize.width * originScale.scaleX).roundToInt(),
                minOf(start.height, imageSize.height * originScale.scaleY).roundToInt(),
            )
            val aligned = source.alignment.align(visible, IntSize(start.width.roundToInt(), start.height.roundToInt()), layoutDirection)
            val origin = Rect(start.topLeft - local + Offset(aligned.x.toFloat(), aligned.y.toFloat()),
                Size(visible.width.toFloat(), visible.height.toFloat()))
            val bounds = Rect(
                lerp(origin.left, end.left, fraction), lerp(origin.top, end.top, fraction),
                lerp(origin.right, end.right, fraction), lerp(origin.bottom, end.bottom, fraction),
            )
            val crop = ContentScale.Crop.computeScaleFactor(imageSize, bounds.size)
            val width = (bounds.width / crop.scaleX).roundToInt().coerceIn(1, image.width)
            val height = (bounds.height / crop.scaleY).roundToInt().coerceIn(1, image.height)
            val src = source.alignment.align(IntSize(width, height), IntSize(image.width, image.height), layoutDirection)
            path.rewind()
            path.addRoundRect(RoundRect(bounds, CornerRadius(corner * (1f - fraction))))
            clipPath(path) {
                drawImage(image, srcOffset = src, srcSize = IntSize(width, height),
                    dstOffset = IntOffset(bounds.left.roundToInt(), bounds.top.roundToInt()),
                    dstSize = IntSize(bounds.width.roundToInt(), bounds.height.roundToInt()), filterQuality = FilterQuality.Medium)
            }
        }
    }
}

enum class ImageExport { Save, Share }

private data class ViewerImage(
    val original: ImageBitmap? = null,
    val preview: ImageBitmap? = null,
    val failed: Boolean = false,
)

private class ImageZoom {
    var animation: Job? = null
    var target: (() -> Unit)? = null
    var scale by mutableFloatStateOf(1f)
        private set
    var translation by mutableStateOf(Offset.Zero)
        private set

    fun reset() {
        animation?.cancel()
        target = null
        scale = 1f
        translation = Offset.Zero
    }

    fun completeAnimation() {
        target?.invoke()
        animation?.cancel()
        target = null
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

private fun Modifier.zoomableImage(zoom: ImageZoom, bitmap: ImageBitmap, reduced: State<Boolean>) = clipToBounds()
    .pointerInput(zoom, bitmap) {
        coroutineScope {
            detectTapGestures(onDoubleTap = { point ->
                zoom.animation?.cancel()
                val target = if (zoom.scale > 1f) 1f else ImageViewerDesign.doubleTapScale
                fun scaleTo(next: Float) = zoom.transform(size, bitmap, point, next / zoom.scale, Offset.Zero)
                if (reduced.value) scaleTo(target)
                else {
                    val finish = { scaleTo(target) }
                    zoom.target = finish
                    zoom.animation = launch {
                        try {
                            animate(zoom.scale, target, animationSpec = tween(ImageViewerDesign.zoomMillis)) { next, _ -> scaleTo(next) }
                        } finally {
                            if (zoom.target === finish) zoom.target = null
                        }
                    }
                }
            })
        }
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
                    if (transforming) {
                        zoom.animation?.cancel()
                        zoom.target = null
                    }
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
