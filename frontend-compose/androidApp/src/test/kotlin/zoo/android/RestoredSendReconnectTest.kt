package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class RestoredSendReconnectTest {
    /**
     * 再接続のあと、参加情報が今の接続で追いつく前に照合の応答（`unavailable`）が届いても、未配信と決めない。
     * 切断中に非公開チャンネルから外され、あとで参加し直したときに元の ID で確かめ直し、二重投稿させない。
     */
    @Test fun aReconnectDoesNotTreatMembershipFromBeforeTheDisconnectAsCurrent() = runTest {
        var status: String? = null
        var resolves = 0
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath != "/api/messages/forwards/resolve") return@addHandler respond("[]", headers = json)
                resolves++
                val current = status ?: return@addHandler respond("{}", HttpStatusCode.ServiceUnavailable, json)
                respond("""{"data":{"items":{"sent-1":{"status":"$current"}}}}""", headers = json)
            }
        })
        val http = HttpClient(engine)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
            {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        fun pending() = state.withOutgoing("private", emptyList())
        fun assertStillSending() {
            val entry = pending().single()
            assertEquals(EntryDelivery.Sending, entry.delivery)
            assertNull(entry.recoverDraft)
        }
        try {
            assertTrue(platform.env.online)
            platform.writePendingSend("sent-1", obj("key" to "private", "text" to "前回の本文", "created_at" to "2026-11-30T00:00:00Z"))

            // 前回の接続: 照合に失敗し、「送信中」のまま残る。
            state.restorePendingSends(setOf("private"), membershipSynced = true)
            runCurrent()
            assertEquals(1, resolves)
            assertStillSending()

            // 再接続した直後: 参加情報はまだ今の接続で追いついていない（切断中に外されたので照合は unavailable）。
            status = "unavailable"
            state.restorePendingSends(emptySet(), membershipSynced = false)
            runCurrent()
            assertEquals(2, resolves)
            assertStillSending()

            // 今の接続で追いついた参加情報では外れている。届いたかは決めずに残す。
            state.restorePendingSends(emptySet(), membershipSynced = true)
            runCurrent()
            assertEquals(3, resolves)
            assertStillSending()

            // 参加し直したら元の ID で確かめ直し、届いていたので消す（「下書きに戻す」は出さない）。
            status = "ok"
            state.restorePendingSends(setOf("private"), membershipSynced = true)
            runCurrent()
            assertEquals(4, resolves)
            assertTrue(pending().isEmpty())
            assertTrue(platform.readPendingSends().isEmpty())
        } finally {
            state.close()
            phone.close()
            http.close()
        }
    }

    /**
     * 登録済みスラッシュコマンドは元の ID を使わずに実行されるので、`unavailable` でも「下書きに戻す」を出さない（二度実行させない）。
     * 通常の投稿（コマンドが無く通常の投稿に切り替えたものを含む）は、これまでどおり本文を戻せる。
     */
    @Test fun aRestoredSlashCommandIsNotOfferedForResend() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath != "/api/messages/forwards/resolve") return@addHandler respond("[]", headers = json)
                respond("""{"data":{"items":{"command-1":{"status":"unavailable"},"message-1":{"status":"unavailable"}}}}""", headers = json)
            }
        })
        withState(engine) { platform, state ->
            platform.writePendingSend("command-1", obj("key" to "room", "text" to "/deploy production", "created_at" to "2026-11-30T00:00:00Z", "command" to true))
            platform.writePendingSend("message-1", obj("key" to "room", "text" to "/unknown ordinary text", "created_at" to "2026-11-30T00:00:01Z"))

            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()

            val entries = state.withOutgoing("room", emptyList()).associateBy { it.id }
            val command = entries.getValue("command-1")
            assertEquals(EntryDelivery.Failed, command.delivery)
            assertNull(command.recoverDraft)
            assertNull(command.retryDelivery)
            val message = entries.getValue("message-1")
            assertEquals(EntryDelivery.Failed, message.delivery)
            assertNotNull(message.recoverDraft)
            assertEquals(setOf("message-1"), platform.readPendingSends().keys)
        }
    }

    /** 端末から戻した未編集の下書きは、チャンネルが暗号化（または DM）と分かって端末の保存値を消したあとも、入力欄に残す。 */
    @Test fun aRestoredDraftSurvivesTheChannelTurningOutEncrypted() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) }
        })
        withState(engine) { platform, state ->
            platform.writeDraft("dm", "保存した本文")
            platform.writeDraft("dm:thread", "開いていないスレッドの本文")
            assertEquals("保存した本文", state.draftText("dm"))

            state.purgeEncryptedDrafts(listOf(obj("id" to "dm", "is_dm" to true)))

            assertEquals("", platform.readDraft("dm"))
            assertEquals("", platform.readDraft("dm:thread"))
            assertEquals("保存した本文", state.draftText("dm"))
            assertEquals("開いていないスレッドの本文", state.draftText("dm:thread"))
        }
    }

    private suspend fun TestScope.withState(engine: MockEngine, block: suspend (AndroidPlatform, ConnectedScreenState) -> Unit) {
        val scope = backgroundScope
        val http = HttpClient(engine)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
            {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try { block(platform, state) }
        finally {
            state.close()
            phone.close()
            http.close()
        }
    }
}
