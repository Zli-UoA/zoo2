package zoo.android

import androidx.compose.ui.graphics.ImageBitmap
import java.io.Closeable
import kotlinx.coroutines.CoroutineScope
import zoo.DecodedImageCache
import zoo.Row
import zoo.android.ui.AndroidScreen
import zoo.android.ui.TimelineMedia

/** 復元中の画面からは、アカウントにひも付いた保存済みの表示だけを読める。 */
interface StartupDisplaySource {
    val folders: FolderState
    val accountKey: String
    val cache: StartupCache
    val saved: CachedChannelList
    val initialLanguage: String
    val rowsById: Map<String, Row>
    val initialIndex: StartupIndex
    suspend fun prepareDisplay()
    fun openImages(): StartupImages?
}

interface StartupImages : Closeable {
    suspend fun load(media: TimelineMedia, decoded: DecodedImageCache?): ImageBitmap?
}

interface StartupCache {
    fun prepareOfflineShare(channel: Row, append: (String) -> String): (String) -> String
    suspend fun notifications(
        locale: String,
        users: Collection<Row>? = null,
        canOpenChannel: (String) -> Boolean = { false },
        translate: (String, Map<String, String>) -> String,
    ): CachedNotifications
    suspend fun post(id: String): List<Row>
    suspend fun openConversation(
        channel: Row, title: String, users: Map<String, Row>, locale: String,
        threadId: String?, focusedMessage: String?, linkedThreadId: String?, viewportScope: CoroutineScope,
        snapshot: CachedChannelList? = null, translate: (String) -> String,
    ): AndroidScreen?
}
