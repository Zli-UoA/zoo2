package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.dp

data class SelectionItem(
    val id: String,
    val title: String,
    val detail: String? = null,
    val isUserName: Boolean = false,
    val selected: Boolean? = null,
    val unavailable: String? = null,
    /** メンバー一覧・参加者の行だけ、先頭にアバター（URL がなければ頭文字）と在席のランプを出す。 */
    val showAvatar: Boolean = false,
    val avatar: String? = null,
)
@Composable
fun DraftAttachment(name: String, failed: Boolean, colors: AndroidColors,
    retry: () -> Unit, remove: () -> Unit,
    preview: @Composable (Modifier) -> Unit,
) {
    Box(Modifier.size(96.dp).clip(RoundedCornerShape(10.dp)).background(colors.inputSurface)) {
        preview(Modifier.fillMaxSize())
        val controlFill = Color.Black.copy(alpha = 0.76f)
        if (failed) {
            Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.38f)))
            UiIconButton(UiIcon.Refresh, androidLabel("android.attachments.retryUpload", "${name}のアップロードを再試行", "name" to name), Color.White, retry,
                fill = controlFill,
                iconSize = 22.dp,
                modifier = Modifier.align(Alignment.Center).offset(x = (-16).dp).size(40.dp))
        }
        UiIconButton(UiIcon.Close, androidLabel("android.attachments.removeNamed", "${name}を添付から外す", "name" to name), Color.White, remove,
            fill = controlFill, iconSize = 16.dp,
            modifier = Modifier.align(Alignment.TopEnd).padding(3.dp).size(26.dp))
    }
}

data class RecentPhoto(val id: String, val label: String, val failed: Boolean = false, val description: String = "", val sensitive: Boolean = false, val aspectRatio: Float? = null)

@Composable
fun AttachmentDownloadDialog(
    name: String, size: String?, colors: AndroidColors, cancel: () -> Unit, download: () -> Unit,
) {
    ZooDialog(
        colors, onDismissRequest = cancel,
        title = {
            Text(androidLabel("attachments.downloadShort", "ダウンロード"), fontWeight = AndroidWeights.emphasis)
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(name, color = colors.foreground, fontSize = entryTextSize)
                size?.let { Text(it, color = colors.secondary) }
            }
        },
        confirmButton = {
            DialogAction(androidLabel("attachments.downloadShort", "ダウンロード"), UiIcon.Download, click = download)
        },
        dismissButton = {
            DialogAction(androidLabel("common.cancel", "キャンセル"), UiIcon.Close, click = cancel)
        },
    )
}
