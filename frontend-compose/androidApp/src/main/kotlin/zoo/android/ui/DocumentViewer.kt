package zoo.android.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

internal sealed interface DocumentViewerState {
    data object Loading : DocumentViewerState
    data object Failed : DocumentViewerState
    data class Ready(val pages: Int) : DocumentViewerState
}

/**
 * 添付の PDF の全画面表示（iOS の `PDFPreviewView`）。ページを縦に並べてスクロールし、下に今のページを出す。
 * ヘッダーの戻るで閉じ、保存ボタンで端末の「ダウンロード」に保存する。ページの描画は呼び出し側が行う。
 */
@Composable
internal fun DocumentViewer(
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
            Box(Modifier.fillMaxSize().background(colors.quietSurface), contentAlignment = Alignment.Center) {
                when (state) {
                    DocumentViewerState.Failed -> Column(horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = colors.foreground)
                        TextAction(androidLabel("attachments.retry", "再試行"), colors, icon = UiIcon.Refresh, click = retry)
                    }
                    DocumentViewerState.Loading -> CircularProgressIndicator(color = colors.accent)
                    is DocumentViewerState.Ready -> DocumentPages(name, state.pages, ratio, page, colors, list)
                }
            }
        }
    }
}

@Composable
private fun DocumentPages(
    name: String, count: Int, ratio: suspend (Int) -> Float?, page: suspend (Int, Int) -> ImageBitmap?, colors: AndroidColors,
    list: LazyListState,
) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val width = constraints.maxWidth
        LazyColumn(Modifier.fillMaxSize().testTag("document-pages"), state = list,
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
                        is PageImage.Ready -> Image(current.bitmap, null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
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
        Text("${list.firstVisibleItemIndex + 1} / $count",
            Modifier.align(Alignment.BottomCenter).padding(16.dp)
                .background(colors.foreground.copy(alpha = 0.8f), CircleShape)
                .padding(horizontal = 12.dp, vertical = 4.dp).testTag("document-page-number"),
            color = colors.background, fontSize = 13.sp)
    }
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
