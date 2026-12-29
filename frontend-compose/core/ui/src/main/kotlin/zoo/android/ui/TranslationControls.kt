package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role

class MessageTranslation(
    val version: String,
    val target: String,
    val suggest: suspend () -> Boolean,
    val load: suspend () -> String?,
    val cachedSuggestion: () -> Boolean? = { null },
    val cachedText: () -> String? = { null },
    val permission: Any = Unit,
)

internal enum class TranslationVisibility { Idle, Expanded, Collapsed }

internal class TranslationDisplay {
    var visibility by mutableStateOf(TranslationVisibility.Idle)
    fun show() { visibility = TranslationVisibility.Expanded }

    private data class Source(val version: String, val target: String, val body: String, val permission: Any)
    private var held by mutableStateOf<Pair<Source, String>?>(null)

    fun text(translation: MessageTranslation, body: String): String? =
        held?.takeIf { it.first == Source(translation.version, translation.target, body, translation.permission) }?.second ?: translation.cachedText()

    @Composable
    fun Load(translation: MessageTranslation, body: String) {
        if (visibility != TranslationVisibility.Expanded) return
        LaunchedEffect(translation.version, translation.target, body, translation.permission) {
            if (text(translation, body) == null) {
                val result = translation.load()
                if (result == null) visibility = TranslationVisibility.Idle
                else held = Source(translation.version, translation.target, body, translation.permission) to result
            }
        }
    }
}

@Composable
internal fun TranslationBelowBody(entry: TimelineItem, translation: MessageTranslation, display: TranslationDisplay?, show: () -> Unit, colors: AndroidColors) {
    // 以前の判定があれば1回目の配置に含める。翻訳本文は利用者が要求するまで取得しない。
    val suggestion = key(translation, entry.body) {
        translation.cachedSuggestion() ?: produceState(false) { value = translation.suggest() }.value
    }
    when (display?.visibility) {
        null, TranslationVisibility.Idle -> if (suggestion) TranslationLink(androidLabel("translation.suggest", "翻訳する"), colors, show)
        TranslationVisibility.Collapsed -> TranslationLink(androidLabel("translation.showTranslation", "翻訳を表示"), colors, show)
        TranslationVisibility.Expanded -> {
            val result = display.text(translation, entry.body)
            if (result == null) {
                Text(androidLabel("translation.translating", "翻訳しています…"), color = colors.secondary, fontSize = metadataTextSize)
            } else {
                Column(Modifier.padding(top = PopupDesign.actionGap).fillMaxWidth()
                    .background(colors.quietSurface, PopupDesign.menuShape).padding(horizontal = PopupDesign.gap)) {
                    Spacer(Modifier.height(PopupDesign.actionGap))
                    EntryBody(result, colors.foreground, entryTextSize, entry.emoji, mentionColors = colors, remoteHost = entry.remoteHost)
                    Text(androidLabel("translation.attribution", "PLaMo 3 Translate による翻訳"),
                        color = colors.secondary, fontSize = metadataTextSize)
                    TranslationLink(androidLabel("translation.showOriginal", "原文を表示"), colors) { display.visibility = TranslationVisibility.Collapsed }
                }
            }
        }
    }
}

@Composable
private fun TranslationLink(label: String, colors: AndroidColors, click: () -> Unit) {
    Row(Modifier.heightIn(min = AndroidControlSize.target).clickable(role = Role.Button, onClick = click),
        verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
        UiGlyph(UiIcon.Translate, colors.foreground, AndroidControlSize.inlineIcon)
        Text(label, color = colors.foreground, fontWeight = AndroidWeights.emphasis)
    }
}
