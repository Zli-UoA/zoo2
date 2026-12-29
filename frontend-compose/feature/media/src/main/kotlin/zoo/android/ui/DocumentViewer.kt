package zoo.android.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job

sealed interface DocumentViewerState {
    data object Loading : DocumentViewerState
    data object Failed : DocumentViewerState
    data class Ready(val pages: Int) : DocumentViewerState
}

/**
 * PDF のビューアーの拡大率（iOS の `PDFView` のピンチ拡大）。[scale] は操作中も変わる表示の倍率、
 * [renderScale] は描き直す倍率（操作が終わってから、段階に丸めて決める）。
 */
@Stable
class DocumentZoom(initial: Float = 1f) {
    var scale by mutableFloatStateOf(initial.coerceIn(1f, MAX_ZOOM))
        private set
    var renderScale by mutableFloatStateOf(renderStep(scale))
        private set

    /** 拡大率を [factor] 倍にし（1〜[MAX_ZOOM] 倍）、実際に変わった比を返す。 */
    fun zoomBy(factor: Float): Float {
        val previous = scale
        scale = (scale * factor).coerceIn(1f, MAX_ZOOM)
        return scale / previous
    }

    /** 指を離したら、今の倍率に合う解像度で描き直す。 */
    fun settle() { renderScale = renderStep(scale) }

    companion object {
        const val MAX_ZOOM = 4f
        /** 描き直す倍率の段階。拡大のたびに細かく描き直さないよう、今の倍率以上で最も小さい段階を使う。 */
        val RENDER_STEPS = listOf(1f, 1.5f, 2f, 3f, 4f)
        fun renderStep(scale: Float): Float = RENDER_STEPS.firstOrNull { it >= scale - 0.01f } ?: RENDER_STEPS.last()
        /** ページを描く幅（画素）。上限は描画側（`PdfPages.pageSize`）で抑える。 */
        fun renderWidth(viewport: Int, renderScale: Float): Int = (viewport * renderScale).toInt().coerceAtLeast(1)
    }
}

/**
 * 添付の PDF の全画面表示（iOS の `PDFPreviewView`）。ページを縦に並べてスクロールし、下に今のページを出す。
 * ヘッダーの戻るで閉じ、保存ボタンで端末の「ダウンロード」に保存する。ページの描画は呼び出し側が行う。
 */
@Composable
fun DocumentViewer(
    name: String,
    dark: Boolean,
    state: DocumentViewerState,
    ratio: suspend (Int) -> Float?,
    page: suspend (index: Int, width: Int) -> ImageBitmap?,
    save: () -> Unit,
    retry: () -> Unit,
    dismiss: () -> Unit,
    share: () -> Unit = {},
    canShare: Boolean = true,
    /** 保存できるか（暗号化した PDF は復号が終わるまで保存できない）。 */
    canSave: Boolean = true,
    /** 閲覧位置。呼び出し側が持てば、ビューアーを一度外しても同じページから続けられる。 */
    list: LazyListState = rememberLazyListState(),
    /** 拡大率。2 本指で拡大・縮小し、ダブルタップで 2 倍と等倍を切り替える。閲覧位置と同じく、呼び出し側が持てば復帰後も保つ。 */
    zoom: DocumentZoom = remember { DocumentZoom() },
    /** 拡大中の横の閲覧位置。 */
    horizontal: ScrollState = rememberScrollState(),
    /** ボタンや番号で選んだページ。リストと同じく呼び出し側が持てば、ビューアーを外して戻っても、前後の移動の基準を保つ。 */
    selectedPage: MutableIntState = remember { mutableIntStateOf(-1) },
) {
    DocumentDialog(name, dark, dismiss, share, canShare, save, canSave) { colors ->
        Box(Modifier.fillMaxSize().background(colors.quietSurface).contentArrival(state::class, animateFirst = true),
            contentAlignment = Alignment.Center) {
            when (state) {
                DocumentViewerState.Failed -> DocumentLoadFailure(colors, retry)
                DocumentViewerState.Loading -> CircularProgressIndicator(color = colors.accent)
                is DocumentViewerState.Ready -> DocumentPages(name, state.pages, ratio, page, colors, list, zoom, horizontal, selectedPage)
            }
        }
    }
}

@Composable
internal fun DocumentLoadFailure(colors: AndroidColors, retry: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = colors.foreground)
        TextAction(androidLabel("attachments.retry", "再試行"), colors, icon = UiIcon.Refresh, click = retry)
    }
}

@Composable
internal fun DocumentDialog(
    name: String, dark: Boolean, dismiss: () -> Unit, share: () -> Unit, canShare: Boolean,
    save: () -> Unit, canSave: Boolean, content: @Composable (AndroidColors) -> Unit,
) {
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        AndroidShell(null, dark, {}, allowRail = false) { colors ->
            PageHeader(name, colors, onBack = dismiss) {
                // 押せない間は、色を薄くして待っていることを示す。
                UiIconButton(UiIcon.Share, androidLabel("attachments.share", "共有"),
                    if (canShare) colors.foreground else colors.secondary, share,
                    enabled = canShare, modifier = Modifier.testTag("document-share"))
                UiIconButton(UiIcon.Download, androidLabel("attachments.downloadShort", "ダウンロード"),
                    if (canSave) colors.foreground else colors.secondary, save,
                    enabled = canSave, modifier = Modifier.testTag("document-save"))
            }
            content(colors)
        }
    }
}

@Composable
private fun DocumentPages(
    name: String, count: Int, ratio: suspend (Int) -> Float?, page: suspend (Int, Int) -> ImageBitmap?, colors: AndroidColors,
    list: LazyListState,
    zoom: DocumentZoom,
    horizontal: ScrollState,
    selectedPage: MutableIntState,
) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val viewport = constraints.maxWidth
        // 拡大した分だけページを描く幅を広げる（操作中は前の解像度のまま拡大して見せ、指を離してから描き直す）。
        val width = DocumentZoom.renderWidth(viewport, zoom.renderScale)
        // 横の位置は、広げた幅で並べ直してから当てる（並べ直す前は、広げる前の幅でスクロールの上限が決まっている）。
        val pendingX = remember { mutableStateOf<Float?>(null) }
        LaunchedEffect(zoom.scale) {
            withFrameNanos { }
            pendingX.value?.let { horizontal.scrollTo(it.toInt().coerceAtLeast(0)) }
            pendingX.value = null
        }
        val density = LocalDensity.current
        val contentWidth = with(density) { (viewport * zoom.scale).toDp() }
        Box(Modifier.fillMaxSize().testTag("document-zoom")
            // 2 本指のピンチは先に受け取り、縦のスクロールには渡さない。1 本指は縦・横のスクロールに任せる。
            .pointerInput(zoom, list, horizontal) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    var zoomed = false
                    do {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        if (event.changes.count { it.pressed } >= 2) {
                            val ratio = zoom.zoomBy(event.calculateZoom())
                            if (ratio != 1f) keepFocus(ratio, event.calculateCentroid(), list, horizontal, pendingX)
                            event.changes.forEach { it.consume() }
                            zoomed = true
                        }
                    } while (event.changes.any { it.pressed })
                    if (zoomed) zoom.settle()
                }
            }
            .pointerInput(zoom, list, horizontal) {
                detectTapGestures(onDoubleTap = { point ->
                    val ratio = zoom.zoomBy(if (zoom.scale > 1f) 1f / zoom.scale else 2f)
                    if (ratio != 1f) keepFocus(ratio, point, list, horizontal, pendingX)
                    zoom.settle()
                })
            }
            .horizontalScroll(horizontal, enabled = zoom.scale > 1f),
        ) {
        LazyColumn(Modifier.width(contentWidth).fillMaxHeight().testTag("document-pages"), state = list,
            contentPadding = PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            items(count) { index ->
                // 表示枠の縦横比にも上限を設ける（極端に縦長・横長のページで、枠の高さが Compose の上限を超えたり、
                // 潰れたりしないように）。ページはこの枠の中に縦横比を保って収める。
                val shape by produceState(A4_RATIO, index) {
                    value = (ratio(index) ?: A4_RATIO).coerceIn(MIN_FRAME_RATIO, MAX_FRAME_RATIO)
                }
                var attempt by remember(index) { mutableIntStateOf(0) }
                val image by produceState<PageImage>(PageImage.Loading, index, width, attempt) {
                    value = PageImage.Loading
                    value = page(index, width)?.let(PageImage::Ready) ?: PageImage.Failed
                }
                val label = "$name ${index + 1} / $count"
                // 失敗したときは縦横比の高さに縛らず、メッセージと再試行が収まる高さを取る。
                val frame = if (image == PageImage.Failed) Modifier.heightIn(min = FAILED_PAGE_HEIGHT) else Modifier.aspectRatio(1f / shape)
                Box(Modifier.fillMaxWidth().then(frame).background(Color.White)
                    .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
                    when (val current = image) {
                        is PageImage.Ready -> Image(current.bitmap, null, Modifier.fillMaxSize().testTag("document-page-image"),
                            contentScale = ContentScale.Fit)
                        PageImage.Loading -> CircularProgressIndicator(color = colors.accent, modifier = Modifier.size(24.dp))
                        PageImage.Failed -> Column(Modifier.testTag("document-page-failed"),
                            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = Color.DarkGray, fontSize = 13.sp)
                            TextAction(androidLabel("attachments.retry", "再試行"), colors, icon = UiIcon.Refresh, click = { attempt++ })
                        }
                    }
                }
            }
        }
        }
        PageBar(count, list, selectedPage, colors, Modifier.align(Alignment.BottomCenter).padding(16.dp))
    }
}

/**
 * 前後のページへの移動と、ページ番号の入力による移動（Web 版の PDF プレビューと同じ操作）。表示中のページは、
 * スクロールに合わせて更新する。
 */
@Composable
private fun PageBar(count: Int, list: LazyListState, selectedPage: MutableIntState, colors: AndroidColors, modifier: Modifier) {
    if (count <= 0) return
    val scope = rememberCoroutineScope()
    // ボタンや番号で選んだページ。最終ページのように上端まで寄せられないページでも、次の移動の基準にする。
    // 手でスクロールしたら、見えている位置に合わせ直す。
    var selected by selectedPage
    val reduced = LocalReducedMotion.current
    var jumpJob by remember(list) { mutableStateOf<Job?>(null) }
    LaunchedEffect(list) {
        snapshotFlow { list.isScrollInProgress }.collect { if (it && jumpJob?.isActive != true) selected = -1 }
    }
    // 自動の移動の途中でも、指で触れてドラッグを始めた時点で、見えている位置の追従に戻す。
    LaunchedEffect(list) {
        list.interactionSource.interactions.collect { if (it is DragInteraction.Start) selected = -1 }
    }
    val current = (if (selected >= 0) selected else list.firstVisibleItemIndex).coerceIn(0, count - 1)
    var input by remember(current) { mutableStateOf((current + 1).toString()) }
    fun jump(index: Int) {
        val target = index.coerceIn(0, count - 1)
        jumpJob?.cancel()
        selected = target
        jumpJob = scope.launch {
            // 離れたページを直接指定したときは、途中のページを描画する必要がない。
            if (reduced || kotlin.math.abs(target - list.firstVisibleItemIndex) > 1) list.scrollToItem(target)
            else list.animateScrollToItem(target)
        }
    }
    // 入力全体を確かめる。数字でなければ今の番号に戻し、範囲外なら 1〜総数に直した番号を欄に戻す。
    fun commit() {
        // 符号や小数点など、数字以外が混じる入力は無効として、今の番号に戻す。
        val number = input.trim().takeIf { text -> text.isNotEmpty() && text.all(Char::isDigit) }
            // Int に収まらない数字は、総ページ数を超える値として扱う（最終ページへ補正する）。
            ?.let { text -> text.toIntOrNull() ?: Int.MAX_VALUE }
        val page = (number ?: (current + 1)).coerceIn(1, count)
        input = page.toString()
        if (number != null) jump(page - 1)
    }
    val previousLabel = androidLabel("attachments.previousPage", "前のページ")
    val nextLabel = androidLabel("attachments.nextPage", "次のページ")
    val pageLabel = androidLabel("attachments.pageNumber", "ページ番号")
    val active = colors.background
    // 押せない矢印は、共有・ダウンロードのボタンと同じく色を薄くする。
    fun arrow(enabled: Boolean) = if (enabled) active else active.copy(alpha = 0.4f)
    Row(modifier.background(colors.foreground.copy(alpha = 0.8f), CircleShape).padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        UiIconButton(UiIcon.ChevronLeft, previousLabel, arrow(current > 0), { jump(current - 1) },
            enabled = current > 0, modifier = Modifier.testTag("document-page-previous"))
        BasicTextField(input, { value -> input = value },
            Modifier.width(44.dp).testTag("document-page-number").semantics { contentDescription = pageLabel },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { commit() }),
            textStyle = LocalTextStyle.current.copy(color = active, fontSize = 13.sp, textAlign = TextAlign.Center),
            cursorBrush = SolidColor(active))
        Text("/ $count", color = active, fontSize = 13.sp)
        UiIconButton(UiIcon.Next, nextLabel, arrow(current < count - 1), { jump(current + 1) },
            enabled = current < count - 1, modifier = Modifier.testTag("document-page-next"))
    }
}

/**
 * 拡大・縮小の中心（指の間）が同じ場所に留まるよう、スクロール位置をずらす。縦は先頭に見えているページを基準にする
 * （ページは幅に比例して高くなるので、その上端から中心までの距離も同じ比で伸びる）。
 */
private fun keepFocus(
    ratio: Float, focus: androidx.compose.ui.geometry.Offset, list: LazyListState, horizontal: ScrollState,
    pendingX: MutableState<Float?>,
) {
    val x = pendingX.value ?: horizontal.value.toFloat()
    pendingX.value = (x + focus.x) * ratio - focus.x
    // 新しい大きさで並べ直すときに当てる（並べ直す前にずらすと、まだ伸びていないページを越えて次のページへ進む）。
    val offset = (list.firstVisibleItemScrollOffset + focus.y) * ratio - focus.y
    list.requestScrollToItem(list.firstVisibleItemIndex, offset.toInt().coerceAtLeast(0))
}

private const val A4_RATIO = 1.414f
/** 表示枠の縦横比（高さ ÷ 幅）の範囲。これを超えるページは、枠の中に縮めて収める。 */
internal const val MIN_FRAME_RATIO = 0.25f
internal const val MAX_FRAME_RATIO = 4f
private val FAILED_PAGE_HEIGHT = 160.dp

/** 1 ページの描画の状態。描けなかったページは白紙と区別して、そのページだけ再試行できるようにする。 */
private sealed interface PageImage {
    data object Loading : PageImage
    data object Failed : PageImage
    data class Ready(val bitmap: ImageBitmap) : PageImage
}
