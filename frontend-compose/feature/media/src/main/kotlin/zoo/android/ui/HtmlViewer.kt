package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily

@Composable
fun HtmlViewer(
    name: String, dark: Boolean, source: String?, failed: Boolean, canExport: Boolean,
    dismiss: () -> Unit, share: () -> Unit, save: () -> Unit, retry: () -> Unit, active: Boolean = true,
    rendered: @Composable () -> Unit,
) {
    var showSource by remember { mutableStateOf(false) }
    val position = remember { LazyListState() }
    if (!active) return
    DocumentDialog(name, dark, dismiss, share, canExport, save, canExport) { colors ->
        if (source == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                if (failed) DocumentLoadFailure(colors, retry)
                else CircularProgressIndicator(color = colors.accent)
            }
        } else {
            EqualWidthActionGroup(Modifier.selectableGroup().padding(horizontal = PopupDesign.inset)) {
                ScopeTab(androidLabel("attachments.htmlRendered", "表示"), !showSource, colors) { showSource = false }
                ScopeTab(androidLabel("attachments.htmlSource", "ソース"), showSource, colors) { showSource = true }
            }
            if (showSource) {
                val chunks = remember(source) { htmlSourceChunks(source) }
                LazyColumn(Modifier.fillMaxSize(), state = position, contentPadding = PaddingValues(PopupDesign.inset)) {
                    items(chunks.size) { Text(chunks[it], color = colors.foreground, fontFamily = FontFamily.Monospace) }
                }
            } else if (failed) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    DocumentLoadFailure(colors, retry)
                }
            } else rendered()
        }
    }
}

// 別々の Text の間はそれ自体が改行になるので、境界の改行だけを取り除く。
// 改行がない長い行だけは、サロゲートペアを保って分ける。
internal fun htmlSourceChunks(source: String): List<String> = buildList {
    var start = 0
    while (source.length - start > 2048) {
        val limit = start + 2048
        var end = limit
        while (end >= start && source[end] != '\n' && source[end] != '\r') end--
        if (end < start) {
            end = if (source[limit].isLowSurrogate()) limit - 1 else limit
            add(source.substring(start, end))
            start = end
        } else {
            if (source[end] == '\n' && end > start && source[end - 1] == '\r') end--
            add(source.substring(start, end))
            start = end + if (source.startsWith("\r\n", end)) 2 else 1
        }
    }
    add(source.substring(start))
}
