package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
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
    dismiss: () -> Unit, share: () -> Unit, save: () -> Unit, rendered: @Composable () -> Unit,
) {
    DocumentDialog(name, dark, dismiss, share, canExport, save, canExport) { colors ->
        if (source == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                if (failed) Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = colors.foreground)
                else CircularProgressIndicator(color = colors.accent)
            }
        } else {
            var showSource by remember { mutableStateOf(false) }
            Row(Modifier.fillMaxWidth().selectableGroup()) {
                ScopeTab(androidLabel("attachments.htmlRendered", "表示"), !showSource, colors, Modifier.weight(1f)) { showSource = false }
                ScopeTab(androidLabel("attachments.htmlSource", "ソース"), showSource, colors, Modifier.weight(1f)) { showSource = true }
            }
            if (showSource) {
                // 長い一行でも一度に全文をレイアウトしない。
                val chunks = remember(source) {
                    buildList {
                        var start = 0
                        while (start < source.length) {
                            var end = minOf(start + 2048, source.length)
                            if (end < source.length && source[end].isLowSurrogate()) end--
                            add(source.substring(start, end))
                            start = end
                        }
                    }
                }
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(PopupDesign.inset)) {
                    items(chunks.size) { Text(chunks[it], color = colors.foreground, fontFamily = FontFamily.Monospace) }
                }
            } else if (failed) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = colors.foreground)
                }
            } else rendered()
        }
    }
}
