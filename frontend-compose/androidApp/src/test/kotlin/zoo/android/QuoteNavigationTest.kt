package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodeURLParameter
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.nested
import zoo.obj
import zoo.text
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryOperation

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class QuoteNavigationTest {
    @Test
    fun quoteOnlyOriginalStaysOpenWhenTheSourceStillGrantsAccess() = runTest {
        val originalId = "https://social.example/notes/original"
        val original = obj("id" to originalId, "remote" to true, "visibility" to "public", "content" to "Original")
        val source = obj("id" to "source", "visibility" to "public",
            "quote" to obj("uri" to originalId, "post" to original))
        val requests = mutableListOf<String>()
        var threadAvailable = false
        val http = HttpClient(MockEngine { request ->
            val path = request.url.encodedPath
            val headers = headersOf(HttpHeaders.ContentType, "application/json")
            // The phone host loads its configuration independently of post navigation.
            if (path == "/api/sip/lines") return@MockEngine respond("""{"enabled":false,"lines":[]}""", headers = headers)
            requests += path
            when (path) {
                "/api/home/${originalId.encodeURLParameter()}/thread" ->
                    if (threadAvailable) respond("[${original}]", headers = headers)
                    else respond("{}", HttpStatusCode.NotFound, headers)
                "/api/home/source" -> respond(source.toString(), headers = headers)
                else -> error("Unexpected request: $path")
            }
        })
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
        try {
            state.restorePostSettings()
            val entry = TimelineEntryMapper(config.apiBaseUrl, "me", { "" }, { "" }).entry(source, emptyMap())
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            assertEquals("post", state.overlay)
            assertEquals(originalId, state.openedPostId)

            state.reloadActivePost()

            assertEquals("post", state.overlay)
            assertEquals("Original", state.postDetail.single().nested("post").text("content"))
            assertFalse(state.postPending)
            val preview = state.postDetailEntries(emptyMap()).single()
            assertTrue(preview.readOnlyPost)
            assertEquals(originalId, preview.quotedOriginalUrl)
            assertFalse(preview.canReact)
            assertFalse(preview.canRepost)
            assertFalse(preview.canQuoteRenote)
            assertNull(state.replyOptions(originalId))
            assertEquals(listOf("/api/home/${originalId.encodeURLParameter()}/thread", "/api/home/source"), requests)

            threadAvailable = true
            state.closePost()
            state.dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote),
                AndroidScreen.Home(listOf(entry)), null, emptyList(), null, null) {}
            state.reloadActivePost()
            val fullPost = state.postDetailEntries(emptyMap()).single()
            assertFalse(fullPost.readOnlyPost)
            assertEquals(originalId, fullPost.quotedOriginalUrl)
            assertTrue(fullPost.canReact)
            assertTrue(fullPost.canRepost)
            assertTrue(fullPost.canQuoteRenote)
            assertNotNull(state.replyOptions(originalId))
        } finally {
            state.close()
            phone.close()
            http.close()
        }
    }
}
