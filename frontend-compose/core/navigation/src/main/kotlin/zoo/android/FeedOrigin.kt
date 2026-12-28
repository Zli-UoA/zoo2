package zoo.android

import androidx.compose.ui.text.TextRange
import zoo.Row

sealed interface FeedOrigin {
    data class Surface(val overlay: String?) : FeedOrigin
    data class Post(val id: String, val draft: String, val selection: TextRange?,
        val focusRequest: Int, val lastSend: String?, val quoteSourceId: String?, val draftRevision: Long = 0) : FeedOrigin
    data class Profile(val account: Row) : FeedOrigin
}
