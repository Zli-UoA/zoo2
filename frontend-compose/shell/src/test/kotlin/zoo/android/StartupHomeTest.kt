package zoo.android

import android.app.Activity
import android.content.Context
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.instanceColorsCacheKey
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.homeTimelineCacheKey
import zoo.homePreferenceKey
import zoo.homeTimelinePreferencePrefix
import zoo.legacyStartupHomeCacheKey
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StartupHomeTest {
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun reconnectLoadsTheUncachedTimelineAfterCancellingThePreviousGet() = runTest {
        val requests = mutableListOf<String>()
        var cancelled = false
        val started = kotlinx.coroutines.CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/home") return@addHandler respond("[]")
                    val timeline = checkNotNull(request.url.parameters["timeline"])
                    requests += timeline
                    if (timeline == "home") {
                        started.complete(Unit)
                        try { awaitCancellation() } finally { cancelled = true }
                    }
                    respond("""[{"id":"local-post"}]""")
                }
            }
        }
        val activity = Robolectric.buildActivity(Activity::class.java).setup()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity.get(), http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeCache(key: String, value: String) {}
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity.get(), session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            state.feed.home.refresh()
            started.await()
            assertEquals(listOf("home"), requests)

            session.env = session.env.copy(online = false)
            state.feed.home.select("local")
            runCurrent()
            assertTrue(cancelled)
            assertEquals(listOf("home"), requests)
            assertTrue(state.feed.home.posts.isEmpty())

            session.env = session.env.copy(online = true)
            state.feed.resumeHome()
            state.feed.resumeHome()
            state.feed.home.awaitUpdate()
            assertEquals(listOf("home", "local"), requests)
            assertEquals(listOf(obj("id" to "local-post")), state.feed.home.posts)
        } finally {
            state.close()
            phone.close()
            session.close()
            http.close()
            activity.pause().stop().destroy()
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun startupWithZeroMemoryWindowsShowsTheSavedTimelineOfflineAndDuringRefresh() = runTest {
        val activity = Robolectric.buildActivity(Activity::class.java).setup()
        val context = activity.get()
        val account = ShareAccount("https://zoo.example", "reader")
        val post = obj("id" to "local-post", "content" to "保存済み")
        val preference = homePreferenceKey(account.server, account.userId, homeTimelinePreferencePrefix)
        context.getSharedPreferences("preferences", Context.MODE_PRIVATE).edit()
            .putString("${account.server}:${account.userId}:$preference", "local")
            .putInt("navigation-cache-limit", 0).commit()
        DisplayCache(context, account).write(homeTimelineCacheKey("local"),
            obj("timeline" to "local", "posts" to JsonArray(listOf(post))).toString())
        val requestStarted = CompletableDeferred<String>()
        val response = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/home") return@addHandler respond("[]")
                    requestStarted.complete(checkNotNull(request.url.parameters["timeline"]))
                    response.await()
                    respond("[]")
                }
            }
        }
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val platform = testAndroidPlatform(context, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env.copy(online = false))
        session.setNavigationCacheLimit(platform.navigationCacheLimit)
        val phone = AndroidPhoneHost(context, session, http) {}
        val startup = assertNotNull(readSavedHomeDisplay(context, account).home)
        val state = ConnectedScreenState(session, platform, phone.controller, startupHome = startup)
        try {
            state.feed.home.restoreSelection()
            assertEquals("local", state.feed.home.timeline)
            assertEquals(listOf(post), state.feed.home.posts)
            assertTrue(state.feed.home.showingSavedHead)
            session.cacheHomeDetail("post:local-post", listOf(post))
            assertTrue(session.cachedHomeDetail("post:local-post").isEmpty())
            assertFalse(requestStarted.isCompleted)

            session.env = session.env.copy(online = true)
            state.feed.resumeHome()
            assertEquals("local", requestStarted.await())
            assertEquals(listOf(post), state.feed.home.posts)
            response.complete(Unit)
            state.feed.home.awaitUpdate()
            assertTrue(state.feed.home.posts.isEmpty())
        } finally {
            state.close()
            phone.close()
            session.close()
            platform.close()
            http.close()
            activity.pause().stop().destroy()
        }
    }

    @Test
    fun startupReadsTheSelectedTimelineOnlyFromTheSavedAccount() {
        val context = RuntimeEnvironment.getApplication()
        val first = ShareAccount("https://zoo.example", "first")
        val second = ShareAccount(first.server, "second")
        fun saveLocal(account: ShareAccount, id: String) {
            val preference = homePreferenceKey(account.server, account.userId, homeTimelinePreferencePrefix)
            context.getSharedPreferences("preferences", Context.MODE_PRIVATE).edit()
                .putString("${account.server}:${account.userId}:$preference", "local").commit()
            DisplayCache(context, account).write(homeTimelineCacheKey("local"),
                obj("timeline" to "local", "posts" to JsonArray(listOf(obj("id" to id, "content" to id)))).toString())
        }
        saveLocal(first, "saved-first")
        saveLocal(second, "saved-second")
        val home = assertNotNull(readSavedHomeDisplay(context, second).home)
        assertEquals("local", home.timeline)
        assertEquals(listOf(obj("id" to "saved-second", "content" to "saved-second")), home.posts)

        assertNull(readSavedHomeDisplay(context, second.copy(userId = "uncached")).home)
        val cache = DisplayCache(context, second)
        cache.write(homeTimelineCacheKey("local"), obj("timeline" to "local", "posts" to JsonArray(emptyList())).toString())
        assertTrue(assertNotNull(readSavedHomeDisplay(context, second).home).posts.isEmpty())

        saveLocal(second, "saved-before-revocation")
        cache.revokeActivityPub(setOf(zoo.ActivityPubDisplay.navigation), expected = null)
        assertNull(readSavedHomeDisplay(context, second).home)

        saveLocal(second, "saved-after-revalidation")
        assertEquals(1, assertNotNull(readSavedHomeDisplay(context, second).home).posts.size)
        AccountFolders(context, second).logout()
        assertNull(readSavedHomeDisplay(context, second).home)
        assertEquals(1, assertNotNull(readSavedHomeDisplay(context, first).home).posts.size)
    }

    @Test
    fun startupUsesTheSavedThemeAndHomeLabels() {
        val context = RuntimeEnvironment.getApplication()
        val prefs = context.getSharedPreferences("startup-test-appearance", Context.MODE_PRIVATE)
        prefs.edit().putString("theme", "dark").putString("locale", "en").apply()
        assertTrue(androidDark(androidTheme(prefs), systemDark = false))
        val language = androidLanguage(prefs, listOf("ja-JP"))
        assertEquals("en", language)
        val dictionary = readAndroidDictionary(context, language)
        assertEquals("Home", translateDictionary(dictionary, language, "home.title", emptyMap()))
        assertEquals("Local", translateDictionary(dictionary, language, "home.timelineLabels.local", emptyMap()))
    }

    @Test
    fun savedHomeUsesTheRegularLinkPreviewAndInstanceColorCaches() {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://zoo.example", "saved-appearance-user")
        val article = "https://article.example/story"
        val post = obj("id" to "post", "visibility" to "public", "content" to article,
            "user_id" to "https://remote.example/users/author", "remote" to true)
        val accountDirectory = accountCacheDirectory(context, account.server, account.userId)
        val cache = AccountCache(accountDirectory)
        context.getSharedPreferences("preferences", Context.MODE_PRIVATE).edit()
            .putInt("navigation-cache-limit", 0).commit()
        cache.write(legacyStartupHomeCacheKey, obj("timeline" to "home", "posts" to JsonArray(listOf(post))).toString())
        cache.write(instanceColorsCacheKey, obj("remote.example" to 0x48a582).toString())
        val previews = AccountCache(context.noBackupFilesDir.resolve("link-previews/${accountDirectory.name}"))
        previews.write(article, obj("title" to "記事", "thumbnail" to "https://article.example/photo.png").toString())

        val display = readSavedHomeDisplay(context, account)
        val row = assertNotNull(display.home).posts.single()
        val mapper = TimelineEntryMapper(account.server, account.userId, { "" }, { "" }, instanceColors = display.instanceColors, mediaName = testMediaName)
        val entry = mapper.entry(row, emptyMap())
        assertEquals(0x48a582, entry.postHeader?.serverRgb)
        assertEquals(article, entry.link)
        assertEquals("記事", readSavedLinkPreview(context, account, article)?.title)
        assertEquals("https://article.example/photo.png", readSavedLinkPreview(context, account, article)?.image)
    }

    @Test
    fun replyUsesTheEmbeddedParentAndDropsItsContentWhenDeleted() {
        val mapper = TimelineEntryMapper("https://zoo.example", "user", { "" }, { "" }, mediaName = testMediaName)
        fun reply(deleted: String?) = mapper.entry(obj(
            "id" to "reply", "visibility" to "public", "parent_id" to "root",
            "parent" to obj("id" to "root", "user_name" to "haru", "content" to "本文", "deleted_at" to deleted,
                "remote" to true, "user_id" to "https://parent.example/users/haru",
                "parent_id" to "ancestor", "quote" to obj("uri" to "https://example.org/posts/q", "post" to obj("id" to "q"))),
        ), emptyMap())

        val child = reply(null)
        assertEquals(listOf("parent.example"), instanceHosts(zoo.android.ui.AndroidScreen.Home(listOf(child, child))))
        val parent = assertNotNull(child.replyTo?.post)
        assertEquals("root", parent.id)
        assertEquals("haru", parent.author)
        assertEquals("本文", parent.body)
        assertNotNull(parent.postHeader)
        assertEquals("q", parent.quote?.postId)
        assertEquals(null, parent.replyTo)
        assertEquals(zoo.android.ui.ReplyParent(null), reply("2026-12-01T00:00:00Z").replyTo)
    }

    @Test
    fun parentUsesOnlyInteractionFieldsFromTheSameCachedPost() {
        val mapper = TimelineEntryMapper("https://zoo.example", "me", { "" }, { "" }, mediaName = testMediaName)
        val parent = obj("id" to "root", "content" to "新しい本文")
        val reply = obj("id" to "reply", "visibility" to "public", "parent_id" to "root", "parent" to parent)
        val rows = listOf(reply, obj("post" to obj("id" to "root", "content" to "古い本文"),
            "display" to obj("reposted" to true, "reactions" to JsonArray(emptyList()))),
            obj("id" to "other", "reposted" to false))
        val item = assertNotNull(mapper.entry(reply, emptyMap(), parentDisplay = postInteractionIndex(rows)::get).replyTo?.post)
        assertEquals("新しい本文", item.body)
        assertEquals(true, item.reposted)
        assertTrue(item.reactionsKnown)
    }

    @Test
    fun attachmentOnlyParentKeepsMediaAndFilesWithoutDuplicatingLinkedImages() {
        val mapper = TimelineEntryMapper("https://zoo.example", "user", { "" }, { "" }, mediaName = testMediaName)
        val imageId = "e3208ced-804b-4c90-8021-b01fbd27099b"
        fun parent(attachments: JsonArray) = mapper.entry(obj(
            "id" to "reply", "visibility" to "public", "parent_id" to "root",
            "parent" to obj("id" to "root", "content" to "", "attachments" to attachments,
                "media" to JsonArray(listOf(obj("url" to "/api/home/images/$imageId")))),
        ), emptyMap()).replyTo?.post

        assertEquals(1, parent(JsonArray(emptyList()))?.media?.size)
        val linked = assertNotNull(parent(JsonArray(listOf(
            obj("id" to imageId, "content_type" to "image/png"),
            obj("id" to "pdf", "file_name" to "notes.pdf"),
        ))))
        assertEquals(imageId, linked.media.single().attachmentId)
        assertEquals(listOf("pdf" to "notes.pdf"), linked.attachments)
    }

    @Test
    fun remoteQuoteKeepsItsPostIdAndUsesTheSameAuthorEmojiAsTheOriginal() {
        val uri = "https://social.example/notes/original"
        val imageId = "a".repeat(64)
        val original = obj("id" to uri, "remote" to true, "visibility" to "public",
            "display_name" to "ゆい :star:", "user_id" to "https://actor.example/users/yui",
            "media" to JsonArray(listOf(obj("media_type" to "image/png", "image_id" to imageId,
                "url" to "https://social.example/image.png", "is_sensitive" to true))),
            "actor_emojis" to JsonArray(listOf(obj("name" to ":star:", "image_id" to imageId))))
        val quote = obj("uri" to uri, "post" to original)
        val post = obj("id" to "repost", "visibility" to "public", "quote" to quote)
        val mapper = TimelineEntryMapper("https://zoo.example", "user", { "" }, { "" }, mediaName = testMediaName)

        val embedded = assertNotNull(mapper.entry(post, emptyMap()).quote)
        assertEquals(uri, embedded.postId)
        assertEquals("actor.example", embedded.remoteHost)
        assertTrue(embedded.media.single().sensitive)
        assertEquals("https://zoo.example/api/activitypub/emoji-images/$imageId", embedded.authorEmojis[":star:"]?.url)
        assertEquals(mapper.entry(original, emptyMap()).postHeader?.authorEmojis, embedded.authorEmojis)
        assertEquals(emptyMap(), embedded.emoji)
    }

}
