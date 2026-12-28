package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.TextContent
import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class PostComposerTest {
    @Test fun failedPostRestoresQuoteAudienceAndImageOnlyAfterTheNextDraftIsCleared() = runTest {
        val finish = CompletableDeferred<Unit>()
        val requests = mutableListOf<Row>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.method == HttpMethod.Post && request.url.encodedPath == "/api/home") {
                    requests += Json.parseToJsonElement((request.body as TextContent).text).jsonObject
                    finish.await()
                    respondError(HttpStatusCode.ServiceUnavailable)
                } else respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        val app = draftSession(platform, config, http, backgroundScope) { emptyMap() }
        val home = HomeTimeline(app, backgroundScope)
        var open = true
        val composer = PostComposer(app, platform, testPendingEntries(app, platform), home) { open = it }
        try {
            composer.restorePostSettings()
            val quote = TimelineItem("original", "Alice", "引用元", "")
            val image = AttachmentDraft(obj("id" to "local"), "zoo.png", "image/png").apply {
                uploaded = obj("id" to "remote")
                description = "画像の説明"
                sensitive = true
            }
            composer.quote(quote)
            composer.selectVisibility("followers")
            composer.postDraft = "先の投稿"
            composer.postFiles.items.add(image)
            composer.send()
            runCurrent()
            assertFalse(open)
            val payload = requests.single()
            assertEquals("original", payload.text("quote_post_id"))
            assertEquals("画像の説明", payload.nested("image_descriptions").text("remote"))
            assertEquals(JsonArray(listOf(JsonPrimitive("remote"))), payload["sensitive_image_ids"])
            composer.selectVisibility("public")
            composer.postDraft = "次の下書き"
            finish.complete(Unit)
            runCurrent()
            val failed = composer.withOutgoing(emptyList()).single()
            assertEquals(EntryDelivery.Failed, failed.delivery)
            val restore = assertNotNull(failed.recoverDraft)
            restore()
            assertFalse(open)
            assertEquals("次の下書き", composer.postDraft)
            assertNull(composer.quoteDraft)
            assertTrue(composer.postFiles.items.isEmpty())
            composer.postDraft = ""
            restore()
            assertTrue(open)
            assertEquals("先の投稿", composer.postDraft)
            assertEquals("followers", composer.postVisibility)
            assertEquals(quote, composer.quoteDraft)
            assertSame(image, composer.postFiles.items.single())
            assertTrue(composer.withOutgoing(emptyList()).isEmpty())
        } finally {
            composer.postFiles.close()
            home.close()
            app.close()
            platform.close()
            controller.pause().stop().destroy()
            http.close()
        }
    }
}
