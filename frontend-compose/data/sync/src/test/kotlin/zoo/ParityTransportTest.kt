package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.TextContent
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*

@OptIn(ExperimentalCoroutinesApi::class)
class ParityTransportTest {
    @Test
    fun translationTargetsFollowTheInterfaceLocale() {
        assertEquals(listOf("ja", "en", "zh-hans", "zh-hant", "zh-hant", "ko", "ko"),
            listOf("ja", "en", "zh-Hans", "zh-Hant", "yue", "ko-KR", "ko-KP").map(::translationTarget))
    }

    @Test
    fun translationsShareMessageRequestsAndKeepDraftsOutOfTheCache() = runTest {
        val requests = mutableListOf<Row>()
        val errors = mutableListOf<String>()
        val gate = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    assertEquals(HttpMethod.Post, request.method)
                    assertEquals("/api/translate", request.url.encodedPath)
                    requests += json.parseToJsonElement((request.body as TextContent).text).jsonObject
                    gate.await()
                    respond("""{"data":{"translated_text":"Hello","target_lang":"en"},"txid":null}""")
                }
            }
        }
        val api = ZooApi(Config("https://zoo.test", "/shapes", "alice", false), SessionTestPlatform(), http)
        fun client() = TranslationClient(api, backgroundScope, { true }, {}, errors::add)
        val translations = client()
        val row = obj("id" to "m", "channel_id" to "c", "content" to "こんにちは")
        val first = async { translations.message(row, "en") }
        val second = async { translations.message(row, "en") }
        runCurrent()
        assertEquals(listOf(obj("message_id" to "m", "target_lang" to "en")), requests)
        first.cancelAndJoin()
        gate.complete(Unit)
        assertEquals("Hello", second.await())
        assertEquals("Hello", translations.message(row, "en"))
        assertEquals(1, requests.size)
        translations.message(JsonObject(row + ("updated_at" to JsonPrimitive("edited"))), "en")
        translations.message(row, "ko")
        client().message(row, "en")
        assertEquals(4, requests.size)
        requests.clear()
        translations.draft("c", "Hi", DraftTarget.Polite)
        translations.draft("c", "Hi", DraftTarget.Plain)
        assertEquals(listOf(
            obj("channel_id" to "c", "text" to "Hi", "target_lang" to "ja", "form" to "polite"),
            obj("channel_id" to "c", "text" to "Hi", "target_lang" to "ja", "form" to "plain"),
        ), requests)
        val limit = "🐾".repeat(4000)
        translations.draft("c", limit, DraftTarget.English)
        assertEquals(obj("channel_id" to "c", "text" to limit, "target_lang" to "en"), requests.last())
        assertNull(translations.draft("c", limit + "!", DraftTarget.English))
        assertEquals(3, requests.size)
        assertEquals(listOf("translation.errors.tooLong"), errors)
        http.close()
    }

    private suspend fun TestScope.withTranslationSession(
        test: suspend (SessionTestPlatform, Session, Row, List<String>) -> Unit,
    ) {
        val platform = SessionTestPlatform()
        val requests = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath == "/api/shapes/channels" && request.url.parameters["offset"] == "-1") {
                        respond("""[
                            {"key":"c","value":{"id":"c","encrypted":false},"headers":{"operation":"insert"}},
                            {"key":"e","value":{"id":"e","encrypted":true},"headers":{"operation":"insert"}},
                            {"headers":{"control":"up-to-date"}}]""",
                            headers = headersOf("electric-handle" to listOf("rooms"), "electric-offset" to listOf("1_0"),
                                "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
                                "content-type" to listOf("application/json")))
                    } else if (request.url.encodedPath == "/api/shapes/messages") {
                        val params = request.url.parameters
                        val where = params["subset__where"]
                        val headers = headersOf("electric-handle" to listOf("messages"), "electric-offset" to listOf("1_0"),
                            "electric-schema" to listOf("{}"), "content-type" to listOf("application/json"))
                        when {
                            where != null -> {
                                val data = if ("id >=" in where)
                                    """{"key":"m","value":{"id":"m","created_at":"2026-01-01T00:00:00Z","ciphertext":"encrypted"},"headers":{"operation":"insert"}}"""
                                else ""
                                respond("""{"metadata":{"xmin":"1","xmax":"1","xip_list":[],"snapshot_mark":1,"database_lsn":"1"},"data":[$data]}""",
                                    headers = headers)
                            }
                            params["offset"] == "now" -> respond("""[{"headers":{"control":"up-to-date"}}]""", headers = headers)
                            else -> awaitCancellation()
                        }
                    } else if (request.url.encodedPath == "/api/translate") {
                        requests += (request.body as TextContent).text
                        respond("""{"code":"E2EE_TRANSLATION_UNAVAILABLE"}""", HttpStatusCode.BadRequest)
                    } else awaitCancellation()
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/api/shapes", "alice", false), platform, http,
            backgroundScope), backgroundScope, Environment())
        val row = obj("id" to "m", "content" to "secret", "channel_id" to "c")
        try {
            runCurrent()
            test(platform, app, row, requests)
        } finally {
            app.close()
        }
    }

    @Test
    fun historyCiphertextSeenWithLabsOffStillBlocksTranslationAfterLeavingThePage() = runTest {
        withTranslationSession { platform, app, row, requests ->
            app.requirePlaintextChannel("c")
            val table = app.repo.messages("c")
            val reader = SyncedTable.HistoryReader()
            val detach = table.attachHistory(reader)
            val window = assertNotNull(table.openMessageHistory(obj("id" to "m", "created_at" to "2026-01-01T00:00:00Z"), reader))
            assertTrue(window.rows.single().present("ciphertext"))
            detach()
            assertTrue(table.rows.value.isEmpty())
            assertEquals("""["c"]""", platform.cache[encryptedChannelHistoryKey(app.config)])
            platform.messageTranslationEnabled = true
            assertFalse(app.translations.available("c"))
            assertNull(app.translations.message(row, "ja"))
            assertNull(app.translations.draft("c", "secret", DraftTarget.English))
            assertTrue(requests.isEmpty())
        }
    }

    @Test
    fun encryptedTranslationResponseBlocksBothPathsBeforeTheShapeCatchesUp() = runTest {
        withTranslationSession { platform, app, row, requests ->
            platform.messageTranslationEnabled = true
            app.requirePlaintextChannel("c")
            val client = app.translations
            assertTrue(client.available("c"))
            assertNull(client.message(row, "ja"))
            assertTrue(app.isEncryptedChannel("c"))
            assertFalse(client.available("c"))
            assertNull(client.draft("c", "secret", DraftTarget.English))
            assertNull(client.message(row, "en"))
            assertEquals(1, requests.size)
            assertEquals("""["c"]""", platform.cache[encryptedChannelHistoryKey(app.config)])
        }
    }

    @Test
    fun translationIsBlockedUntilVerifiedAndRecheckedAfterAuthentication() = runTest {
        withTranslationSession { platform, app, row, requests ->
            val client = app.translations
            assertNull(client.message(row, "ja"))
            app.requirePlaintextChannel("c")
            assertNull(client.draft("c", "secret", DraftTarget.English))
            platform.messageTranslationEnabled = true
            assertTrue(client.available("c"))
            assertFalse(client.available("e"))
            assertNull(client.draft("e", "secret", DraftTarget.English))
            assertNull(client.message(JsonObject(row + ("channel_id" to JsonPrimitive("e"))), "ja"))
            assertNull(client.message(JsonObject(row + ("ciphertext" to JsonPrimitive("ciphertext"))), "ja"))
            app.env = app.env.copy(visible = false)
            assertNull(client.message(row, "en"))
            app.env = app.env.copy(visible = true)
            platform.onHeaders = { app.rememberEncryptedChannel("c") }
            assertNull(client.draft("c", "secret", DraftTarget.English))
            assertNull(client.message(row, "en"))
            assertFalse(client.available("c"))
            assertTrue(requests.isEmpty())
        }
    }

    @Test
    fun forwardedCardsAcrossTwoWindowsUseOneAccountQueueAndExpireWhenItCloses() = runTest {
        val requests = mutableListOf<List<String>>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    assertEquals("/api/messages/forwards/resolve", request.url.encodedPath)
                    val ids = json.parseToJsonElement((request.body as TextContent).text).jsonObject.array("ids")
                    requests += ids.map { it.jsonPrimitive.content }
                    respond("""{"data":{"items":{"a":{"id":"a","channel_id":"c","status":"ok"},"b":{"status":"deleted"},"other":{"id":"other","channel_id":"private","status":"ok"}}}}""")
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            SessionTestPlatform(), http, backgroundScope, synchronize = false,
            initialChannels = listOf(obj("id" to "c", "encrypted" to false))), backgroundScope, Environment())
        val first = app.forwardedMessages.observe("a")
        val second = app.forwardedMessages.observe("a")
        val next = app.forwardedMessages.observe("b")
        val inaccessible = app.forwardedMessages.observe("other")
        try {
            advanceTimeBy(21)
            assertEquals(listOf(listOf("a", "b", "other")), requests)
            first()
            assertIs<ForwardedMessages.Result.Found>(app.forwardedMessages.result("a"))
            assertEquals(ForwardedMessages.Result.Deleted, app.forwardedMessages.result("b"))
            assertEquals(ForwardedMessages.Result.Unavailable, app.forwardedMessages.result("other"))
        } finally {
            second()
            next()
            inaccessible()
            app.close()
            http.close()
        }
        assertNull(app.forwardedMessages.result("a"))
    }

    @Test
    fun entryChecksShareOnlyTheSameSelectionAndRejectMutations() = runTest {
        val calls = mutableListOf<Row>()
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    assertEquals(HttpMethod.Post, request.method)
                    calls += json.parseToJsonElement((request.body as TextContent).text).jsonObject
                    release.await()
                    respond("[]")
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            SessionTestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        try {
            val selection = obj("entries" to JsonArray(listOf(JsonPrimitive("one"))), "timeline" to "social")
            val path = "/api/home/entries"
            val first = async { app.readEntries(path, selection, 1) }
            val second = async { app.readEntries(path, selection, 1) }
            val different = async { app.readEntries(path, JsonObject(selection + obj("linked_posts" to true)), 1) }
            val changed = async { app.readEntries(path, selection, 2) }
            runCurrent()
            assertEquals(3, calls.size)
            assertFailsWith<IllegalArgumentException> { app.readEntries("/api/home", selection, 1) }
            first.cancelAndJoin()
            release.complete(Unit)
            assertTrue(awaitAll(second, different, changed).all { it.isEmpty() })
            assertEquals(3, calls.size)
        } finally {
            app.close()
            http.close()
        }
    }

    @Test
    fun translationsBelongToTheSameAuthorizedMessageAndRejectALateNetworkResult() = runTest {
        var permission = Any()
        var connection = 1
        val delayed = CompletableDeferred<Unit>()
        var calls = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler {
                    val call = ++calls
                    if (call == 1) delayed.await()
                    respond("""{"data":{"translated_text":"version $call"}}""")
                }
            }
        }
        val client = TranslationClient(ZooApi(Config("https://zoo.test", "/shapes", "alice", false), SessionTestPlatform(), http),
            backgroundScope, { true }, {}, { fail(it) }, { connection }, { permission })
        val message = obj("channel_id" to "c", "id" to "m", "content" to "hello")
        try {
            val pending = async { client.message(message, "ja") }
            runCurrent()
            connection++
            assertEquals("version 2", client.message(message, "ja"))
            delayed.complete(Unit)
            assertNull(pending.await())
            assertEquals("version 2", client.cached(message, "ja"))
            assertNull(client.cached(JsonObject(message + obj("content" to "another")), "ja"))
            permission = Any()
            assertNull(client.cached(message, "ja"))
            assertEquals("version 3", client.message(message, "ja"))
            assertEquals(3, calls)
        } finally {
            http.close()
        }
    }

    @Test
    fun translationFailuresGiveActionableErrorsAndAllowRetry() = runTest {
        val failures = ArrayDeque(listOf(429, 503, 502, 502))
        val errors = mutableListOf<String>()
        val http = HttpClient(MockEngine {
            respond("""{"code":"${if (failures.size <= 2) "TRANSLATION_INCOMPLETE" else ""}"}""",
                HttpStatusCode.fromValue(failures.removeFirst()))
        })
        val client = TranslationClient(ZooApi(Config("https://zoo.test", "/shapes", "alice", false), SessionTestPlatform(), http),
            backgroundScope, { true }, {}, errors::add)
        repeat(3) { client.message(obj("channel_id" to "c", "id" to "m", "content" to "hi"), "ja") }
        client.draft("c", "hi", DraftTarget.Plain)
        assertEquals(listOf("translation.errors.busy", "translation.errors.unavailable",
            "translation.errors.messageIncomplete", "translation.errors.incomplete"), errors)
        http.close()
    }

    @Test
    fun requirePlaintextChannelReadsSavedHistoryAndRejectsWhenItCannot() = runTest {
        // 通知からの返信の送る直前の確認に使う。行の `encrypted` が無くても、保存した記録で止める。
        val platform = SessionTestPlatform().apply { channelCache = """[{"id":"secret"},{"id":"plain"}]""" }
        val client = HttpClient(MockEngine { error("No request is expected") })
        val connection = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        fun session() = Session(Repository(connection, platform, client, backgroundScope, synchronize = false), backgroundScope, Environment())
        val first = session()
        first.rememberEncryptedChannel("secret")
        first.close()
        val reopened = session()
        assertFalse(reopened.isEncryptedChannel("secret"), "Before loading, only the row is known")
        assertFailsWith<IllegalStateException> { reopened.requirePlaintextChannel("secret") }
        reopened.requirePlaintextChannel("plain")
        reopened.close()
        platform.historyUnreadable = true
        val unreadable = session()
        assertFails { unreadable.requirePlaintextChannel("plain") }
        unreadable.close()
    }

    @Test
    fun creationIntentPreventsPlaintextAfterDowngradeAndRestart() = runTest {
        val platform = SessionTestPlatform()
        var messageWrites = 0
        var downgrade = true
        val attempted = mutableListOf<String>()
        fun client() = HttpClient(MockEngine { request ->
            if (request.url.encodedPath in listOf("/api/channels", "/api/dms")) {
                val body = json.parseToJsonElement((request.body as TextContent).text).jsonObject
                val id = body.text("id")
                assertTrue(platform.cache.values.any { id in it }) // HTTP より前に永続化する。
                val returned = if (request.url.encodedPath == "/api/dms") "existing-dm" else id
                attempted += returned
                respond(obj("data" to obj("id" to returned, "encrypted" to !downgrade)).toString())
            } else { messageWrites++; error("No plaintext write is allowed") }
        })
        val connection = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        fun session(config: Config = connection) = Session(Repository(config, platform, client(), backgroundScope, synchronize = false), backgroundScope, Environment())
        val first = session()
        assertFailsWith<IllegalStateException> { first.createChannel(obj("is_private" to true, "encrypted" to true, "channel_name" to "secret")) }
        assertFailsWith<IllegalStateException> { first.createDm(setOf("bob"), true) }
        attempted.forEach { assertFalse(first.send(it, "secret", null)) }
        first.close()
        val reopened = session()
        attempted.forEach { assertFalse(reopened.send(it, "still secret", null)) }
        assertEquals(0, messageWrites)
        assertTrue(attempted.all { reopened.isEncryptedChannel(it) })
        downgrade = false
        val created = reopened.createChannel(obj("is_private" to true, "encrypted" to true, "channel_name" to "valid"))
        assertTrue(reopened.isEncryptedChannel(created.jsonObject.getValue("data").jsonObject.text("id")))
        val anotherAccount = session(connection.copy(userId = "bob"))
        anotherAccount.requirePlaintextChannel(attempted.first()) // 別アカウントに記録を流用しない。
        anotherAccount.close()
        reopened.close()
    }

    @Test
    fun plainDmRequestReturningEncryptedChannelRecordsEncryptionImmediately() = runTest {
        val platform = SessionTestPlatform()
        val client = HttpClient(MockEngine { request ->
            assertEquals("/api/dms", request.url.encodedPath)
            respond(obj("data" to obj("id" to "unified-dm", "channel_name" to "edm:alice:bob", "encrypted" to true)).toString())
        })
        val connection = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        val session = Session(Repository(connection, platform, client, backgroundScope, synchronize = false), backgroundScope, Environment())
        val dm = session.createDm(setOf("bob"), false)
        assertEquals("unified-dm", dm.text("id"))
        assertTrue(session.isEncryptedChannel("unified-dm"))
        session.close()
    }

    @Test
    fun anEncryptedSelectionRejectsAnotherIdOrMissingEncryptionWithoutProtectingAnUnrelatedPlainDm() = runTest {
        val platform = SessionTestPlatform()
        var row = obj("id" to "other", "encrypted" to false)
        val client = HttpClient(MockEngine { request ->
            assertEquals("/api/dms", request.url.encodedPath)
            respond(obj("data" to row).toString())
        })
        val config = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        val session = Session(Repository(config, platform, client, backgroundScope, synchronize = false), backgroundScope, Environment())
        assertFailsWith<IllegalStateException> { session.createDm(setOf("bob"), false, "known") }
        assertFalse(session.isEncryptedChannel("other"))
        row = obj("id" to "known", "encrypted" to false)
        assertFailsWith<IllegalStateException> { session.createDm(setOf("bob"), false, "known") }
        assertTrue(session.isEncryptedChannel("known"))
        row = obj("id" to "missing", "channel_name" to "edm:alice:carol")
        assertFailsWith<IllegalStateException> { session.createDm(setOf("carol"), false) }
        assertTrue(session.isEncryptedChannel("missing"))
        session.close()
    }

    @Test
    fun explicitRejectionOnlyReleasesThisConversionAndServerFailureStaysProtected() = runTest {
        val platform = SessionTestPlatform()
        val config = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        var status = HttpStatusCode.Conflict
        fun session(): Session {
            val client = HttpClient(MockEngine { respond("{}", status) })
            return Session(Repository(config, platform, client, backgroundScope, synchronize = false), backgroundScope, Environment())
        }
        val first = session()
        first.rememberEncryptedChannel("known")
        assertFailsWith<ApiException> { first.encryptDm("known") }
        assertFailsWith<ApiException> { first.encryptDm("blocked") }
        first.requirePlaintextChannel("blocked")
        status = HttpStatusCode.ServiceUnavailable
        assertFailsWith<ApiException> { first.encryptDm("uncertain") }
        status = HttpStatusCode.Forbidden
        assertFailsWith<ApiException> { first.encryptDm("uncertain") }
        assertFailsWith<ApiException> { first.encryptDm("disabled") }
        assertFalse(first.isEncryptedChannel("disabled"))
        first.close()
        val reopened = session()
        reopened.requirePlaintextChannel("blocked")
        reopened.requirePlaintextChannel("disabled")
        assertFailsWith<IllegalStateException> { reopened.requirePlaintextChannel("known") }
        assertFailsWith<IllegalStateException> { reopened.requirePlaintextChannel("uncertain") }
        reopened.close()
    }

    @Test
    fun losingConversionResponseNeverReopensPlaintextEvenAfterRestart() = runTest {
        val platform = SessionTestPlatform().apply { channelCache = """[{"id":"dm1","encrypted":false}]""" }
        val paths = mutableListOf<String>()
        val config = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        fun session(): Session {
            val client = HttpClient(MockEngine { request ->
                paths += request.url.encodedPath
                error("response lost")
            })
            return Session(Repository(config, platform, client, backgroundScope, synchronize = false), backgroundScope, Environment())
        }
        val first = session()
        assertFailsWith<IllegalStateException> { first.encryptDm("dm1") }
        assertTrue(first.isEncryptedChannel("dm1"))
        first.close()
        val reopened = session()
        assertFalse(reopened.send("dm1", "private", null))
        assertTrue(reopened.isEncryptedChannel("dm1"))
        assertEquals(listOf("/api/channels/dm1/encrypt"), paths)
        reopened.close()
    }

    @Test
    fun conversionProtectsOnlyTheConfirmedDmBeforeSyncAndAfterRestart() = runTest {
        val platform = SessionTestPlatform()
        val paths = mutableListOf<String>()
        val client = HttpClient(MockEngine { request ->
            paths += request.url.encodedPath
            respond(obj("data" to obj("id" to "dm1", "encrypted" to true)).toString())
        })
        val config = Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none")
        fun session() = Session(Repository(config, platform, client, backgroundScope, synchronize = false), backgroundScope, Environment())
        val first = session()
        first.encryptDm("dm1")
        assertTrue(first.isEncryptedChannel("dm1"))
        assertFalse(first.isEncryptedChannel("dm2"))
        first.close()
        val reopened = session()
        assertFalse(reopened.send("dm1", "private", null))
        assertEquals(listOf("/api/channels/dm1/encrypt"), paths)
        reopened.close()
    }

    @Test
    fun encryptedChannelUsesOnlyEncryptionAndNeverFallsBackToCommandsOrPlaintext() = runTest {
        val platform = SessionTestPlatform().apply { channelCache = """[{"id":"secret","encrypted":"t"}]""" }
        var sent = ""
        var fail = false
        var writes = 0
        platform.messageEncryption = object : MessageEncryption {
            override val changes = kotlinx.coroutines.flow.MutableStateFlow(0L)
            override val recipients = kotlinx.coroutines.flow.MutableStateFlow(emptyMap<String, RecipientNotice>())
            override val attachmentCipher: AttachmentCipher get() = error("Unexpected attachment")
            override suspend fun send(channel: String, id: String, parent: String?, body: String,
                mentions: EncryptedMentions, attachments: List<kotlinx.serialization.json.JsonObject>) {
                if (fail) error("e2ee.sendNeedsUnlock")
                sent = body
            }
            override suspend fun edit(message: Row, body: String, mentions: EncryptedMentions?) = error("Unexpected edit")
            override suspend fun decrypt(message: Row) = error("Unexpected decrypt")
        }
        val http = HttpClient(MockEngine { request ->
            if (request.method != HttpMethod.Get) writes++
            awaitCancellation()
        })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), platform, http, backgroundScope), backgroundScope, Environment())
        runCurrent()
        assertTrue(app.send("secret", "/echo secret text", "parent"))
        assertEquals("/echo secret text", sent)
        fail = true
        assertFalse(app.send("secret", "never send plaintext", null))
        assertEquals("e2ee.sendNeedsUnlock", app.toast)
        assertFalse(app.send("secret", "file", null, attachmentIds = listOf("plaintext-file")))
        assertFalse(app.send("secret", "/echo secret text", null, commandAppId = "echo"))
        assertEquals(0, writes)
        app.close()
        http.close()
    }

    /** `Session.send` の平文・暗号化の両方の `catch` が、参加が必要な 403 だけ、参加の案内を出す。 */
    @Test
    fun aReplyRefusedForAMissingJoinShowsTheJoinHintOnBothSendPaths() = runTest {
        val platform = SessionTestPlatform().apply { channelCache = """[{"id":"secret","encrypted":"t"}]""" }
        var refusal = """{"error":"Join the thread before replying","code":"THREAD_JOIN_REQUIRED"}"""
        val encryptedWrites = mutableListOf<String?>()
        platform.messageEncryption = object : MessageEncryption {
            override val changes = kotlinx.coroutines.flow.MutableStateFlow(0L)
            override val recipients = kotlinx.coroutines.flow.MutableStateFlow(emptyMap<String, RecipientNotice>())
            override val attachmentCipher: AttachmentCipher get() = error("Unexpected attachment")
            override suspend fun send(channel: String, id: String, parent: String?, body: String,
                mentions: EncryptedMentions, attachments: List<kotlinx.serialization.json.JsonObject>) {
                encryptedWrites += parent
                throw ApiException(403, json.parseToJsonElement(refusal).jsonObject)
            }
            override suspend fun edit(message: Row, body: String, mentions: EncryptedMentions?) = error("Unexpected edit")
            override suspend fun decrypt(message: Row) = error("Unexpected decrypt")
        }
        val http = HttpClient(MockEngine { request ->
            if (request.method == HttpMethod.Get) awaitCancellation()
            respond(refusal, HttpStatusCode.Forbidden)
        })
        val app = Session(
            Repository(Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"), platform, http, backgroundScope),
            backgroundScope,
            Environment(),
        )
        runCurrent()
        for (channel in listOf("plain", "secret")) {
            app.dismissToast()
            assertFalse(app.send(channel, "reply", "root"))
            assertEquals("threads.joinToReply", app.toast, channel)
            // 親のない投稿は、スレッドの参加では直らない。
            app.dismissToast()
            assertFalse(app.send(channel, "post", null))
            assertEquals("common.writeError", app.toast, channel)
            // 投稿権限の 403 は、参加を案内しない。
            refusal = """{"error":"Only channel managers may post here","code":"POSTING_RESTRICTED"}"""
            app.dismissToast()
            assertFalse(app.send(channel, "reply", "root"))
            assertEquals("common.writeError", app.toast, channel)
            refusal = """{"error":"Join the thread before replying","code":"THREAD_JOIN_REQUIRED"}"""
        }
        assertEquals(listOf<String?>("root", null, "root"), encryptedWrites)
        app.close()
        http.close()
    }

    /**
     * 平文の投稿は、初回の同期・認証ヘッダーを待ったあと、要求を始める直前にも暗号化を確かめる。待つ間に暗号化と分かった
     * チャンネルへは、通常の投稿も、コマンドが無く切り替えた投稿も、本文を送らない（送れなかったとして終える）。
     */
    @Test
    fun aPlaintextPostIsNotSentOnceTheChannelTurnsOutEncryptedWhileWaiting() = runTest {
        val platform = SessionTestPlatform()
        val requests = mutableListOf<String>()
        val http =
            HttpClient(
                MockEngine { request ->
                    if (request.method == HttpMethod.Get) awaitCancellation()
                    requests += request.url.encodedPath
                    if (request.url.encodedPath == "/api/apps/commands/unknown") respond("{}", HttpStatusCode.NotFound)
                    else respond("{}")
                }
            )
        fun session(synchronize: Boolean) = Session(
            Repository(Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"), platform, http, backgroundScope,
                synchronize = synchronize),
            backgroundScope, Environment())
        val app = session(synchronize = true)
        // 待たなければ送る。
        assertTrue(app.send("plain", "hello", null))
        assertEquals(listOf("/api/messages"), requests)
        requests.clear()
        // 初回の同期を待つ間（最大 10 秒）に暗号化と分かった。
        val marked = backgroundScope.launch {
            delay(1_000)
            app.rememberEncryptedChannel("synced")
        }
        assertFalse(app.send("synced", "secret", null))
        assertTrue(marked.isCompleted)
        assertTrue(requests.isEmpty())
        // 同期を待たない（購読しない）ときの、認証ヘッダーを得る間。
        val unsynced = session(synchronize = false)
        platform.onHeaders = { unsynced.rememberEncryptedChannel("auth") }
        assertFalse(unsynced.send("auth", "secret", null))
        assertTrue(requests.isEmpty())
        // コマンドが無く（404）通常の投稿へ切り替えたあと、投稿の認証ヘッダーを得る間に暗号化と分かった。
        var headers = 0
        platform.onHeaders = { if (++headers == 2) unsynced.rememberEncryptedChannel("fallback") }
        assertFalse(unsynced.send("fallback", "/unknown secret", null))
        assertEquals(listOf("/api/apps/commands/unknown"), requests)
        assertEquals(2, headers)
        unsynced.close()
        app.close()
    }

    @Test
    fun selectedCommandsKeepAppIdentityAndUnknownCommandsFallBackToMessages() = runTest {
        val platform = SessionTestPlatform()
        val requests = mutableListOf<Pair<String, Row>>()
        val http =
            HttpClient(
                MockEngine { request ->
                    if (request.method == HttpMethod.Get) awaitCancellation()
                    val path = request.url.encodedPath
                    val body =
                        json.parseToJsonElement((request.body as TextContent).text).jsonObject
                    requests += path to body
                    if (path == "/api/apps/commands/unknown") respond("{}", HttpStatusCode.NotFound)
                    else if (path == "/api/apps/commands/conflict") respond("{}", HttpStatusCode.Conflict)
                    else if (path == "/api/apps/commands/broken") respond("{}", HttpStatusCode.BadGateway)
                    else if (path == "/api/apps/forbidden/invoke")
                        respond("{}", HttpStatusCode.Forbidden)
                    else respond("{}")
                }
            )
        val repo =
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                platform,
                http,
                backgroundScope,
            )
        val app = Session(repo, backgroundScope, Environment())
        assertTrue(app.send("c", "/echo hello", null, "notes"))
        assertEquals("/api/apps/notes/invoke", requests.last().first)
        assertEquals("hello", requests.last().second.nested("values").text("text"))
        assertFalse(app.send("c", "/echo secret", null, "forbidden"))
        assertTrue(requests.none { it.first == "/api/messages" })
        // 見つからない（404）ときだけ、元の ID の通常の投稿へ切り替える前に知らせる。
        val fallbacks = mutableListOf<Int>()
        // コマンドの API を呼ぶ直前（要求の数がまだ増えていないとき）に知らせる。
        val commandRequests = mutableListOf<Int>()
        assertTrue(app.send("c", "/known run", null, messageId = "command-1",
            onCommandRequest = { commandRequests += requests.size }, onCommandFallback = { fallbacks += requests.size }))
        assertEquals("/api/apps/commands/known", requests.last().first)
        assertEquals(listOf(requests.size - 1), commandRequests)
        assertEquals(emptyList(), fallbacks)
        commandRequests.clear()
        assertTrue(app.send("c", "/unknown ordinary text", null, messageId = "fallback-1",
            onCommandRequest = { commandRequests += requests.size }, onCommandFallback = { fallbacks += requests.size }))
        assertEquals("/api/messages", requests.last().first)
        assertEquals("/unknown ordinary text", requests.last().second.text("content"))
        assertEquals("fallback-1", requests.last().second.text("id"))
        // 通常の投稿を送る前（コマンドの要求のあと）に呼ばれる。
        assertEquals(listOf(requests.size - 1), fallbacks)
        assertEquals(listOf(requests.size - 2), commandRequests)
        // 実行する前に断った 4xx（同名コマンドの競合の 409 など）だけ知らせる。
        val rejected = mutableListOf<String>()
        assertFalse(app.send("c", "/conflict run", null, onCommandRejected = { rejected += "conflict" }))
        assertFalse(app.send("c", "/broken run", null, onCommandRejected = { rejected += "broken" }))
        assertEquals(listOf("conflict"), rejected)
        // 要求を始める直前の呼び出しで投げたら、要求を送らない。
        val before = requests.size
        assertFalse(app.send("c", "/known run", null, onCommandRequest = { error("not saved") }))
        assertEquals(before, requests.size)
        // 通常の投稿だけを送るとき（本文がコマンドでない）は、コマンドの要求を知らせない。
        commandRequests.clear()
        assertTrue(app.send("c", "plain text", null, onCommandRequest = { commandRequests += requests.size }))
        assertEquals(emptyList(), commandRequests)
        assertNotNull(slashCommand("  /echo hello\nworld "))
        assertNull(slashCommand("hello /echo"))
        assertTrue(app.send("c", "/echo attached", null, "notes", listOf("attachment-1")))
        assertEquals("/api/messages", requests.last().first)
        assertEquals(
            "attachment-1",
            requests.last().second["attachment_ids"]!!.jsonArray.single().jsonPrimitive.content,
        )
        app.close()
    }

    /** 認証ヘッダーを得られない（トークンの更新の失敗）ときは、コマンドの要求を始めないので、要求の直前の通知もしない。 */
    @Test
    fun aCommandIsNotMarkedRequestedWhenAuthenticationFails() = runTest {
        var requests = 0
        val http = HttpClient(MockEngine { request ->
            if (request.method == HttpMethod.Get) awaitCancellation()
            requests++
            respond("{}")
        })
        val browser = SessionTestPlatform()
        val platform = object : Platform by browser {
            override suspend fun headers(): Map<String, String> = error("Token refresh failed")
        }
        val repo = Repository(Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"), platform, http, backgroundScope)
        val app = Session(repo, backgroundScope, Environment())
        val requested = mutableListOf<Unit>()
        assertFalse(app.send("c", "/known run", null, onCommandRequest = { requested += Unit }))
        assertEquals(emptyList(), requested)
        assertEquals(0, requests)
        app.close()
    }

    @Test
    fun replyNormalizedToTheThreadRootMovesTheOpenThread() = runTest {
        val http =
            HttpClient(
                MockEngine { request ->
                    if (request.method == HttpMethod.Get) awaitCancellation()
                    respond("""{"data":{"id":"x","parent_id":"root"},"txid":null}""")
                }
            )
        val repo =
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                SessionTestPlatform(),
                http,
                backgroundScope,
            )
        val app = Session(repo, backgroundScope, Environment())
        app.thread = "other"
        assertTrue(app.send("c", "hello", "child"))
        assertEquals("other", app.thread)
        app.thread = "child"
        assertTrue(app.send("c", "hello", "child"))
        assertEquals("root", app.thread)
        app.close()
    }

    @Test fun onlyTheCurrentConnectionCanAuthorizeOrRevokeAnAttachment() = runTest {
        for (oldDenied in listOf(false, true)) {
            val before = CompletableDeferred<Unit>()
            val after = CompletableDeferred<Unit>()
            var calls = 0
            val http = HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        if (request.url.encodedPath != "/api/attachments/asset/url") awaitCancellation()
                        val old = ++calls == 1
                        if (old) before.await() else after.await()
                        if (old == oldDenied) respond("{}", HttpStatusCode.Forbidden)
                        else respond("""{"download_url":"https://storage.test/asset"}""")
                    }
                }
            }
            val repo = Repository(Config("https://zoo.test", "/shapes", "alice", false),
                SessionTestPlatform(), http, backgroundScope, synchronize = false)
            val app = Session(repo, backgroundScope, Environment())
            val files = app.attachmentLinks
            try {
                val first = async { runCatching { files.get("asset", force = true) } }
                runCurrent()
                assertEquals(1, calls)
                app.update(app.env, reconnect = true)
                val current = List(2) { async { runCatching { files.get("asset", force = true) } } }
                runCurrent()
                assertEquals(2, calls)
                after.complete(Unit)
                current.forEach {
                    if (oldDenied) assertEquals("https://storage.test/asset", it.await().getOrThrow())
                    else assertEquals(403, assertIs<ApiException>(it.await().exceptionOrNull()).status)
                }
                before.complete(Unit)
                assertTrue(first.await().isFailure)
                assertEquals(!oldDenied, files.isDenied("asset"))
                assertEquals(oldDenied, files.recentlyConfirmed("asset"))
                assertEquals(!oldDenied, files.errors["asset"] == true)
                if (oldDenied) {
                    app.update(app.env, reconnect = true)
                    assertFalse(files.recentlyConfirmed("asset"))
                    assertNull(files.cachedUrl("asset"))
                    assertEquals("https://storage.test/asset", files.get("asset"))
                    assertEquals(3, calls)
                }
            } finally {
                before.complete(Unit)
                after.complete(Unit)
                app.close()
                http.close()
            }
        }
    }

    @Test
    fun attachmentUrlsAreCachedUntilExpiryAndRecoverFromRefreshFailures() = runTest {
        val platform = SessionTestPlatform()
        var calls = 0
        val http =
            HttpClient(
                MockEngine { request ->
                    if (request.url.encodedPath != "/api/attachments/file/url") awaitCancellation()
                    calls++
                    if (calls == 2) respond("{}", HttpStatusCode.ServiceUnavailable)
                    else respond("{\"download_url\":\"https://storage.test/file.png\"}")
                }
            )
        val repo =
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                platform,
                http,
                backgroundScope,
            )
        val app = Session(repo, backgroundScope, Environment())
        assertNull(app.attachmentLinks.cachedUrl("file"))
        assertEquals("https://storage.test/file.png", app.attachmentLinks.get("file"))
        assertEquals("https://storage.test/file.png", app.attachmentLinks.cachedUrl("file"))
        app.attachmentLinks.get("file")
        assertEquals(1, calls)
        platform.timestamp = "2026-01-02T09:05:00Z"
        assertNull(app.attachmentLinks.cachedUrl("file"))
        assertFailsWith<ApiException> { app.attachmentLinks.get("file") }
        assertTrue(app.attachmentLinks.errors["file"] == true)
        assertEquals("https://storage.test/file.png", app.attachmentLinks.get("file", true))
        assertEquals(3, calls)
        assertFalse(app.attachmentLinks.errors["file"] == true)
        app.close()
    }

}
