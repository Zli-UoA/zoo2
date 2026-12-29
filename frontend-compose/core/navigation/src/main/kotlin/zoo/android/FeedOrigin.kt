package zoo.android

import androidx.compose.ui.text.TextRange
import zoo.Row
import zoo.android.ui.AndroidScreen

/** 会話を開く直前に起動画面で読んでいた投稿。アカウントを照合した後、その履歴に戻るときだけ使う。 */
class StartupPost(val account: ShareAccount, val screen: AndroidScreen.Post)

sealed interface FeedOrigin {
    data class Surface(val overlay: String?) : FeedOrigin
    data class Post(val id: String, val draft: String, val selection: TextRange?,
        val focusRequest: Int, val lastSend: String?, val quoteSourceId: String?, val draftRevision: Long = 0,
        val startup: StartupPost? = null, val visitId: Long? = null) : FeedOrigin
    data class Profile(val account: Row, val visitId: Long? = null) : FeedOrigin
}
