package zoo.android

import android.content.Context
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.*
import zoo.obj
import zoo.text

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28, 35])
class OfflineShareDraftTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()

    @Test fun offlineShareRestoresTheMergedDraftOnceInTheSameAccount() {
        val account = ShareAccount("https://zoo.example", "me")
        val directory = accountCacheDirectory(app, account.server, account.userId)
        val input = accountInputPreferences(app, directory)
        input.edit().putString("draft:room", "書きかけ").putString("recovered-send:room", "old").apply()
        val channel = obj("id" to "room", "channel_name" to "開発")
        val share = IncomingShare("共有本文", emptyList())
        val append = ChannelSnapshot(app, account).prepareOfflineShare(channel, share::appendTo)
        val draft = append(readSavedDraft(app, account, "room"))
        assertEquals("書きかけ\n共有本文", draft)
        assertEquals(draft, readSavedDraft(app, account, "room"))
        assertFalse(input.contains("recovered-send:room"))
        assertEquals("", readSavedDraft(app, account.copy(userId = "other"), "room"))
    }

    @Test fun offlineShareKeepsDmAndEncryptedDraftsOnlyInMemory() {
        val account = ShareAccount("https://zoo.example", "me")
        val directory = accountCacheDirectory(app, account.server, account.userId)
        val history = AccountCache(app.noBackupFilesDir.resolve("e2ee-channel-history").resolve(directory.name))
        val key = zoo.encryptedChannelHistoryKey(zoo.Config(account.server, "/api/shapes", account.userId, false))
        history.write(key, """["former"]""")
        fun checkPrivate(channel: zoo.Row) {
            val share = IncomingShare("共有本文", emptyList())
            val append = ChannelSnapshot(app, account).prepareOfflineShare(channel, share::appendTo)
            assertEquals("共有本文", append(""))
            assertEquals("", readSavedDraft(app, account, channel.text("id")))
        }
        checkPrivate(obj("id" to "dm", "is_dm" to true))
        checkPrivate(obj("id" to "group", "channel_name" to "dm:group:abc"))
        checkPrivate(obj("id" to "secret", "encrypted" to true))
        checkPrivate(obj("id" to "former", "encrypted" to false))
        history.write(key, "invalid")
        checkPrivate(obj("id" to "unknown"))
    }
}
