package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.sp
import zoo.KeywordChange
import zoo.NotificationKeyword

data class KeywordSettings(
    val entries: List<NotificationKeyword>? = null,
    val draft: NotificationKeyword = NotificationKeyword("", false),
    val online: Boolean = true,
    val busy: Boolean = false,
    val failed: Boolean = false,
) {
    val enabled get() = online && entries != null && !busy && !failed
    val word get() = draft.word.trim()
    val issue get() = when {
        entries != null && entries.size >= 10 -> "notifications.keywordLimit"
        draft.word.isNotEmpty() && (word.isEmpty() || word.codePointCount(0, word.length) > 64 ||
            word.any { it.isISOControl() }) -> "notifications.keywordInvalid"
        entries?.any { it.word == word } == true -> "notifications.keywordDuplicate"
        else -> null
    }
    val canAdd get() = enabled && word.isNotEmpty() && issue == null
}

sealed interface KeywordAction {
    data class Draft(val value: NotificationKeyword) : KeywordAction
    data class Save(val change: KeywordChange) : KeywordAction
    data object Reload : KeywordAction
}

@Composable
internal fun NotificationKeywordSettings(state: KeywordSettings, colors: AndroidColors, send: (KeywordAction) -> Unit) {
    val entries = state.entries
    Column(verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val heading = androidLabel("settings.scopeAccount", "アカウント") +
                if (entries != null) " · ${entries.size}/10" else ""
            Text(heading, Modifier.weight(1f), color = colors.secondary, fontSize = 13.sp)
            UiIconButton(UiIcon.Refresh, androidLabel("notifications.keywordReload", "再読み込み"),
                colors.foreground, { send(KeywordAction.Reload) }, enabled = state.online && !state.busy)
        }
        Text(androidLabel("notifications.keywordsHint",
            "参加中のチャンネルで、投稿に登録した語が含まれると通知します。大文字と小文字は区別します。DM、暗号化、ミュート中のチャンネルは対象外です。"),
            color = colors.secondary, fontSize = 14.sp)
        when {
            !state.online -> Text(androidLabel("offline.bannerTitle", "オフラインです"), color = colors.secondary)
            state.failed -> Text(androidLabel("notifications.keywordError",
                "キーワードを確認できませんでした。再読み込みしてください。"), color = colors.destructive)
            state.busy || entries == null -> Text(androidLabel("common.loading", "読み込み中…"), color = colors.secondary)
        }
        if (entries == null) return@Column
        Column(Modifier.fillMaxWidth().settingsSegment(colors).padding(SettingsDesign.inset),
            verticalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
            LabeledField(androidLabel("notifications.keywordInput", "キーワード"), state.draft.word,
                colors, enabled = state.enabled) { send(KeywordAction.Draft(state.draft.copy(word = it))) }
            val hint = when (val issue = state.issue) {
                "notifications.keywordLimit" -> androidLabel(issue, "登録できるキーワードは10件までです。")
                "notifications.keywordInvalid" -> androidLabel(issue, "キーワードを1〜64文字で入力してください。")
                "notifications.keywordDuplicate" -> androidLabel(issue, "このキーワードは登録済みです。")
                else -> null
            }
            if (hint != null) Text(hint, color = colors.secondary, fontSize = 13.sp)
            KeywordDelivery(null, state.draft.inAppOnly, state.enabled, colors) {
                send(KeywordAction.Draft(state.draft.copy(inAppOnly = it)))
            }
            TextAction(androidLabel("notifications.keywordAdd", "追加"), colors, enabled = state.canAdd,
                modifier = Modifier.fillMaxWidth(), icon = UiIcon.Add) {
                send(KeywordAction.Save(KeywordChange.Add(state.draft.copy(word = state.word))))
            }
        }
        SettingsSegments(entries.size, colors.settingsSurface, { entries[it].word }) { index, segment ->
            val row = entries[index]
            val remove = androidLabel("notifications.keywordRemove", "削除")
            Row(segment.fillMaxWidth().padding(start = SettingsDesign.inset, end = SettingsDesign.actionGap,
                top = SettingsDesign.gap, bottom = SettingsDesign.gap), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
                    Text(row.word, color = colors.foreground, fontWeight = AndroidWeights.emphasis)
                    KeywordDelivery(row.word, row.inAppOnly, state.enabled, colors) {
                        send(KeywordAction.Save(KeywordChange.SetDelivery(row.copy(inAppOnly = it))))
                    }
                }
                UiIconButton(UiIcon.Delete, "${row.word} · $remove", colors.destructive,
                    { send(KeywordAction.Save(KeywordChange.Remove(row.word))) }, enabled = state.enabled)
            }
        }
    }
}

@Composable
private fun KeywordDelivery(word: String?, selected: Boolean, enabled: Boolean, colors: AndroidColors, change: (Boolean) -> Unit) {
    var expanded by remember(enabled, word) { mutableStateOf(false) }
    val zoo = androidLabel("notifications.inAppOnly", "Zoo 内のみ")
    val device = androidLabel("notifications.withDevice", "Zoo 内＋端末通知")
    val label = androidLabel("notifications.delivery", "通知の届け先")
    Box {
        TextAction(if (selected) zoo else device, colors, enabled, TextActionStyle.Outlined,
            Modifier.fillMaxWidth().semantics { contentDescription = listOfNotNull(word, label).joinToString(" · ") },
            icon = UiIcon.ExpandMore) { expanded = true }
        ZooDropdownMenu(colors, expanded, { expanded = false }) {
            MenuOption(zoo, colors, chosen = selected) { expanded = false; if (!selected) change(true) }
            MenuOption(device, colors, chosen = !selected) { expanded = false; if (selected) change(false) }
        }
    }
}
