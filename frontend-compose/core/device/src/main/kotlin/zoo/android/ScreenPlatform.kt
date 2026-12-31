package zoo.android

import android.net.Uri
import androidx.compose.ui.graphics.ImageBitmap
import zoo.DecodedImageCache
import zoo.Environment
import zoo.Platform
import zoo.Session
import zoo.android.ui.NavigationTabs
import zoo.android.ui.TimelineMedia
import zoo.crypto.DeviceEncryption

/** ウィンドウがログイン中の端末へ要求できる操作。認証情報と接続は実装だけが保持する。 */
interface ScreenPlatform : Platform, DraftStorage, ConversationStorage {
    val env: Environment
    val accountKey: String
    val issuer: String?
    val e2ee: DeviceEncryption?
    val encryptionAvailable: Boolean get() = e2ee != null
    val tabs: NavigationTabs
    val folders: FolderState
    val savedLocale: String?
    val navigationCacheLimit: Int
    val attachmentCacheSizeMiB: Int
    val slackUpload: UploadState
    fun enableMessageTranslation(enabled: Boolean)
    fun saveTabs(value: NavigationTabs)
    fun saveNavigationCacheLimit(limit: Int)
    fun deviceLocale(): String
    suspend fun saveAttachmentCacheSize(sizeMiB: Int): Boolean
    fun uploadSlackExport(app: Session, uri: Uri)
    fun conversationLabels(locale: String): (String) -> String
    fun openInBrowser(uri: Uri)
    suspend fun restoreHomeImage(media: TimelineMedia, decoded: DecodedImageCache): ImageBitmap?
    fun toast(text: String)
    fun attachments(source: ActivityActions? = null): AttachmentActions
    suspend fun registerFiles(selected: List<Uri>, mediaStoreId: String? = null): String

    /** そのアカウントでおみくじを自動で開いた年。端末だけの記録。 */
    fun omikujiSeenYear(): String? = null
    fun saveOmikujiSeenYear(year: Int) {}
}
