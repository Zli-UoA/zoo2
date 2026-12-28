package zoo.android

import android.content.Intent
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
class OfflineShareEntryTest {
    @Test fun newShareActivityCanSaveOfflineOnlyForTheLoginThatReceivedTheShare() = runTest {
        val account = ShareAccount("https://zoo.test", "me")
        val store = PushBinding(org.robolectric.RuntimeEnvironment.getApplication())
        val send = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "オフライン")
        val signedOut = Robolectric.buildActivity(MainActivity::class.java, Intent(send)).create()
        val beforeLogin = assertNotNull(signedOut.get().shared)
        signedOut.destroy()
        store.bind(account.server, account.userId)
        val window = Robolectric.buildActivity(MainActivity::class.java, Intent(send)).create()
        try {
            val share = assertNotNull(window.get().shared)
            val http = HttpClient(MockEngine { error("Sharing offline cannot make a request") })
            val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
            val platform = testAndroidPlatform(window.get(), http, config)
            val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
            val phone = AndroidPhoneHost(window.get(), session, http) {}
            val state = ConnectedScreenState(session, platform, phone.controller)
            try {
                state.outbox.confirmDraftChannels(listOf(obj("id" to "room")))
                suspend fun select(incoming: IncomingShare) = state.receiveShare(incoming, "room",
                    receivedWithoutSession = !incoming.sameLogin(account))
                assertNotNull(select(beforeLogin))
                assertEquals("", platform.readDraft("room"))
                assertNull(select(share))
                assertEquals("オフライン", platform.readDraft("room"))
                store.forgetAll()
                store.bind(account.server, account.userId)
                assertNotNull(select(share))
                assertEquals("オフライン", platform.readDraft("room"))
            } finally {
                state.close()
                phone.close()
                http.close()
            }
        } finally { window.destroy() }
    }

}
