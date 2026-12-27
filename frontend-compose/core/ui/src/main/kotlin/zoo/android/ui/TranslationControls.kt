package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import zoo.DraftTarget

class MessageTranslation(
    val version: String,
    val target: String,
    val suggest: suspend () -> Boolean,
    val load: suspend () -> String?,
    val cachedSuggestion: () -> Boolean? = { null },
)

internal enum class TranslationVisibility { Idle, Expanded, Collapsed }

internal class TranslationDisplay {
    var visibility by mutableStateOf(TranslationVisibility.Idle)
    fun show() { visibility = TranslationVisibility.Expanded }

    private data class Source(val version: String, val target: String, val body: String)
    private var held by mutableStateOf<Pair<Source, String>?>(null)

    fun text(translation: MessageTranslation, body: String): String? =
        held?.takeIf { it.first == Source(translation.version, translation.target, body) }?.second

    @Composable
    fun Load(translation: MessageTranslation, body: String) {
        if (visibility != TranslationVisibility.Expanded) return
        LaunchedEffect(translation.version, translation.target, body) {
            if (text(translation, body) == null) {
                val result = translation.load()
                if (result == null) visibility = TranslationVisibility.Idle
                else held = Source(translation.version, translation.target, body) to result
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

class DraftTranslation(
    val key: String,
    val revision: Long,
    val translate: suspend (DraftTarget) -> Long?,
    val restore: (String) -> Unit,
)

internal class DraftControls {
    var menu by mutableStateOf(false)
    var pending by mutableStateOf<Job?>(null)
    var undo by mutableStateOf<Pair<Long, String>?>(null)
}

@Composable
internal fun DraftTranslationButtons(
    controls: DraftControls, draft: DraftTranslation, text: String, enabled: Boolean, colors: AndroidColors,
    scope: kotlinx.coroutines.CoroutineScope,
) {
    val busy = controls.pending != null
    UiIconButton(UiIcon.Translate, if (busy) androidLabel("translation.translating", "翻訳しています…")
        else androidLabel("translation.translateDraft", "下書きを翻訳"), colors.inputText,
        { controls.menu = true }, enabled = enabled && !busy && text.isNotBlank())
    controls.undo?.takeIf { it.first == draft.revision }?.let { (_, original) ->
        UiIconButton(UiIcon.Undo, androidLabel("translation.undo", "翻訳を元に戻す"), colors.inputText, {
            controls.pending?.cancel()
            controls.pending = null
            controls.undo = null
            draft.restore(original)
        })
    }
    if (controls.menu) ActionSheet(colors, { controls.menu = false }, skipPartial = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = PopupDesign.inset)) {
            Text(androidLabel("translation.translateDraftTo", "翻訳する言語"), Modifier.padding(horizontal = PopupDesign.inset),
                color = colors.secondary, fontWeight = AndroidWeights.emphasis)
            DraftTarget.entries.forEach { target ->
                val language = androidLabel("translation.targets.${target.lang}", target.fallback)
                val label = target.form?.let {
                    val form = androidLabel("translation.forms.$it", if (it == "plain") "だ・である" else "です・ます")
                    androidLabel("translation.targetWithForm", "$language（$form）", "language" to language, "form" to form)
                } ?: language
                LabeledRow(label, null, colors, Modifier.clickable(role = Role.Button, enabled = enabled && !busy && text.isNotBlank()) {
                    controls.menu = false
                    controls.pending = scope.launch {
                        try {
                            draft.translate(target)?.let { controls.undo = it to text }
                        } finally {
                            if (controls.pending == coroutineContext[Job]) controls.pending = null
                        }
                    }.takeUnless { it.isCompleted }
                })
            }
        }
    }
}
