package zoo.android

import android.content.Context
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.*
import kotlinx.serialization.json.JsonArray
import zoo.obj
import zoo.shapeCacheKey

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28, 35])
class ShareDestinationsTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()

    @Test fun readsShareDestinationsOnlyFromTheSavedAccountCache() {
        val account = ShareAccount("https://zoo.example", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val cache = AccountCache(accountCacheDirectory(app, account.server, account.userId))
        fun channel(id: String, name: String) = obj("id" to id, "channel_name" to name)
        fun member(channelId: String, userId: String = account.userId) =
            obj("channel_id" to channelId, "user_id" to userId)
        fun save(name: String, vararg rows: zoo.Row) =
            cache.write(shapeCacheKey(config, name), JsonArray(rows.toList()).toString())

        save("channels", channel("dev", "開発"), channel("dm", "dm:me:peer"), channel("unjoined", "未参加"),
            obj("id" to "private", "channel_name" to "運営", "is_private" to true),
            obj("id" to "encrypted", "channel_name" to "暗号化", "is_private" to true, "encrypted" to true),
            obj("id" to "archived", "channel_name" to "アーカイブ済み", "archive_at" to "2026-11-01"))
        save("channel_users", member("dev"), member("dm"), member("dm", "peer"), member("private"), member("encrypted"), member("archived"))
        save("users", obj("id" to "peer", "display_name" to "はる", "user_name" to "haru", "avatar_url" to "/avatars/haru.png"))

        val destinations = app.cachedShareDestinations(account, "ja").flatMap { it.channels }
        assertEquals(setOf("dev", "private", "encrypted", "dm"), destinations.map { it.id }.toSet())
        val byId = destinations.associateBy { it.id }
        assertFalse(byId.getValue("dev").isPrivate)
        assertFalse(byId.getValue("dev").encrypted)
        assertTrue(byId.getValue("private").isPrivate)
        assertFalse(byId.getValue("private").encrypted)
        assertTrue(byId.getValue("encrypted").isPrivate)
        assertTrue(byId.getValue("encrypted").encrypted)
        assertEquals("はる", byId.getValue("dm").title)
        assertEquals("@haru", destinations.last().handle)
        assertEquals("https://zoo.example/avatars/haru.png", destinations.last().avatar)
        assertTrue(destinations.last().direct)
        assertTrue(app.cachedShareDestinations(account.copy(userId = "other"), "ja").all { it.channels.isEmpty() })
        assertTrue(app.cachedShareDestinations(account.copy(server = "https://other.example"), "ja").all { it.channels.isEmpty() })
        cache.clear()
        assertEquals(destinations, app.cachedShareDestinations(account, "ja").flatMap { it.channels })
        AccountFolders(app, account).logout()
        assertTrue(app.cachedShareDestinations(account, "ja").all { it.channels.isEmpty() })
    }
    @Config(sdk = [26])
    @Test fun shareDestinationsRecoverFromAnInterruptedCacheWrite() {
        val account = ShareAccount("https://zoo.example", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val directory = accountCacheDirectory(app, account.server, account.userId)
        val cache = AccountCache(directory)
        cache.write(shapeCacheKey(config, "channels"), JsonArray(listOf(
            obj("id" to "dev", "channel_name" to "開発"),
        )).toString())
        val channelFile = directory.listFiles()!!.single()
        assertTrue(channelFile.renameTo(java.io.File(channelFile.path + ".bak")))
        channelFile.writeText("[")
        cache.write(shapeCacheKey(config, "channel_users"), JsonArray(listOf(
            obj("channel_id" to "dev", "user_id" to account.userId),
        )).toString())

        assertEquals(listOf("dev"), app.cachedShareDestinations(account, "ja").flatMap { it.channels }.map { it.id })
    }
}
