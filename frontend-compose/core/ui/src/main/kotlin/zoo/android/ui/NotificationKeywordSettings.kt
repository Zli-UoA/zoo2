package zoo.android.ui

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
