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
}
