package zoo.android

import android.app.Activity
import android.content.Intent
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.snapshots.SnapshotStateObserver
import androidx.compose.ui.text.TextRange
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.launch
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
        val platform = testAndroidPlatform(activity, http, config)
        platform.inputWriteContext = kotlin.coroutines.EmptyCoroutineContext
        val transport = memoryHistory(platform) { emptyMap() }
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
        withState(engine, joinedNow = { setOf("room") }) { platform, state ->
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

    /**
     * 画面の効果が参加情報を写したあと、照合の応答が届く前に参加情報が無効になった（再接続・権限の変更）ときは、
     * 写した参加情報で `unavailable` を「届いていない」と決めない。今の接続で追いついてから確かめ直す。
     */
    @Test fun membershipInvalidatedBeforeTheResponseLeavesTheSendUndetermined() = runTest {
        var resolves = 0
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath != "/api/messages/forwards/resolve") return@addHandler respond("[]", headers = json)
                resolves++
                respond("""{"data":{"items":{"message-1":{"status":"unavailable"}}}}""", headers = json)
            }
        })
        var joined: Set<String>? = null
        withState(engine, joinedNow = { joined }) { platform, state ->
            platform.writePendingSend("message-1", obj("key" to "room", "text" to "前回の本文", "created_at" to "2026-11-30T00:00:00Z"))

            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertEquals(1, resolves)
            val waiting = state.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Sending, waiting.delivery)
            assertNull(waiting.recoverDraft)

            // 今の接続で参加情報が追いついたら、確かめ直して「下書きに戻す」を出す。
            joined = setOf("room")
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertEquals(2, resolves)
            val failed = state.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Failed, failed.delivery)
            assertNotNull(failed.recoverDraft)
        }
    }

    /**
     * 開いたまま送った登録済みスラッシュコマンドも、コマンドの API を呼んだあとに失敗すれば実行されたかが分からないので、本文を戻させない。
     * コマンドが無く（404）通常の投稿へ切り替えたあとの失敗は、通常の投稿と同じく「下書きに戻す」を出し、端末にも本文を残す。
     */
    @Test fun aLiveSlashCommandFailureIsNotOfferedForResend() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/api/apps/commands/deploy" -> respond("{}", HttpStatusCode.ServiceUnavailable, json)
                    "/api/apps/commands/unknown" -> respond("{}", HttpStatusCode.NotFound, json)
                    "/api/messages" -> respond("{}", HttpStatusCode.ServiceUnavailable, json)
                    else -> respond("[]", headers = json)
                }
            }
        })
        withState(engine) { platform, state ->
            val failures = sendAll(state, "/deploy production", "/unknown ordinary text")
            val command = failures.getValue("/deploy production")
            assertEquals(EntryDelivery.Failed, command.delivery)
            assertNull(command.recoverDraft)
            val message = failures.getValue("/unknown ordinary text")
            assertEquals(EntryDelivery.Failed, message.delivery)
            assertNotNull(message.recoverDraft)
            // 端末に残すのは通常の投稿に切り替えた分だけ（コマンドの印は付けない）。
            val saved = platform.readPendingSends()
            assertEquals(setOf(message.id), saved.keys)
            assertNull(saved.getValue(message.id)["command"])
        }
    }

    /** コマンドの応答を待つ間に暗号化（DM）と分かったチャンネルでは、404 で通常の投稿へ切り替えても、本文を端末へ書き戻さない。 */
    @Test fun aCommandFallbackDoesNotPersistTextOnceTheChannelTurnsOutEncrypted() = runTest {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/api/apps/commands/unknown" -> { gate.await(); respond("{}", HttpStatusCode.NotFound, json) }
                    "/api/messages" -> respond("{}", HttpStatusCode.ServiceUnavailable, json)
                    else -> respond("[]", headers = json)
                }
            }
        })
        withState(engine) { platform, state ->
            send(state, "/unknown ordinary text")
            runCurrent()
            assertEquals(1, platform.readPendingSends().size)
            state.purgeEncryptedDrafts(listOf(obj("id" to "room", "is_dm" to true)))
            assertTrue(platform.readPendingSends().isEmpty())
            gate.complete(Unit)
            runCurrent()
            assertTrue(platform.readPendingSends().isEmpty())
            val failed = state.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Failed, failed.delivery)
            // 本文はメモリ上の下書きへ戻せる（端末には残さない）。
            requireNotNull(failed.recoverDraft).invoke()
            assertEquals("/unknown ordinary text", state.draftText("room"))
            assertEquals("", platform.readDraft("room"))
            assertTrue(platform.readPendingSends().isEmpty())
        }
    }

    /**
     * 同じチャンネルの前の送信を待つ間のコマンドは、まだ送っていないので通常の送信待ちとして残す（終了しても下書きに戻せる）。
     * コマンドの API を呼ぶ直前に印を付け、呼んだあとに失敗したら本文を戻させずに記録も消す。
     */
    @Test fun aQueuedSlashCommandIsMarkedOnlyWhenItsRequestStarts() = runTest {
        val message = kotlinx.coroutines.CompletableDeferred<Unit>()
        val command = kotlinx.coroutines.CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/api/messages" -> { message.await(); respond("{}", HttpStatusCode.ServiceUnavailable, json) }
                    "/api/apps/commands/deploy" -> { command.await(); respond("{}", HttpStatusCode.ServiceUnavailable, json) }
                    else -> respond("[]", headers = json)
                }
            }
        })
        withState(engine) { platform, state ->
            send(state, "ゆっくり届く本文")
            runCurrent()
            send(state, "/deploy production")
            runCurrent()
            val commandId = state.withOutgoing("room", emptyList()).single { it.body == "/deploy production" }.id
            // 前の送信を待っている間は印を付けない（再起動後は通常の送信待ちとして確かめ、届いていなければ戻せる）。
            assertNull(platform.readPendingSends().getValue(commandId)["command"])

            message.complete(Unit)
            runCurrent()
            // コマンドの API を呼んだ時点で印を付ける。
            assertEquals(kotlinx.serialization.json.JsonPrimitive(true), platform.readPendingSends().getValue(commandId)["command"])

            command.complete(Unit)
            runCurrent()
            val failed = state.withOutgoing("room", emptyList()).single { it.id == commandId }
            assertEquals(EntryDelivery.Failed, failed.delivery)
            assertNull(failed.recoverDraft)
            assertFalse(commandId in platform.readPendingSends())
        }
    }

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
            withState(recordingEngine(mutableListOf())) { platform, state ->
                suspend fun select(incoming: IncomingShare) = state.receiveShare(incoming, "room",
                    receivedWithoutSession = !incoming.sameLogin(window.get(), account))
                assertNotNull(select(beforeLogin))
                assertEquals("", platform.readDraft("room"))
                assertNull(select(share))
                assertEquals("オフライン", platform.readDraft("room"))
                store.forgetAll()
                store.bind(account.server, account.userId)
                assertNotNull(select(share))
                assertEquals("オフライン", platform.readDraft("room"))
            }
        } finally { window.destroy() }
    }

    @Test fun botDmHasNoEncryptionControlInCreationOrConversationSettings() = runTest {
        withState(recordingEngine(mutableListOf())) { _, state ->
            state.dispatch(AndroidUiAction.CreateDm, conversation, room, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.SelectResult("bob"), conversation, room, emptyList(), null, null) {}
            val dm = obj("id" to "dm", "channel_name" to "dm:bob:me", "is_dm" to true)
            fun offersConversion(users: Map<String, Row>) =
                state.channelSettings(dm, true, false, null, emptyList(), users)
                    .flatMap { it.entries }.any { it.id == "encrypt-dm" }
            val bot = mapOf("bob" to obj("is_bot" to true, "bot_dm_enabled" to true))
            val person = mapOf("bob" to obj("is_bot" to false))
            assertNull(state.dmEncryptionOption(bot))
            assertFalse(offersConversion(bot))
            assertFalse(offersConversion(emptyMap()))
            assertEquals(false, state.dmEncryptionOption(person))
            assertTrue(offersConversion(person))
        }
    }

    @Test fun creationLocksOnlyWhenTheDmRowItselfIndicatesEncryption() = runTest {
        withState(recordingEngine(mutableListOf())) { _, state ->
            state.dispatch(AndroidUiAction.CreateDm, conversation, room, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.SelectResult("bob"), conversation, room, emptyList(), null, null) {}
            val plain = obj("id" to "dm", "channel_name" to "dm:bob:me", "is_dm" to true)
            val encrypted = obj("id" to "dm", "channel_name" to "edm:bob:me")
            state.purgeEncryptedDrafts(listOf(encrypted))
            assertTrue(state.channelSections(listOf(plain), emptyMap(),
                listOf(obj("channel_id" to "dm", "user_id" to "me"))).flatMap { it.channels }.single().encrypted)
            assertNull(state.selectedEncryptedDmId(listOf(plain)))
            assertEquals("dm", state.selectedEncryptedDmId(listOf(encrypted)))
            assertEquals("dm", state.selectedEncryptedDmId(listOf(obj("id" to "dm", "channel_name" to "dm:bob:me", "encrypted" to true))))
        }
    }

    @Test fun retryAfterDirectShareTimeoutRequiresCurrentMembership() = runTest {
        val rooms = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(listOf(room))
        val members = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(null)
        val share = IncomingShare("共有", emptyList(), directRequested = true)
        withState(recordingEngine(mutableListOf())) { _, state ->
            assertNotNull(state.receiveShare(share, "room", { true }, rooms, members))
            members.value = emptyList()
            assertNotNull(state.receiveShare(share, "room", rooms = rooms, membership = members))
            assertEquals("", state.draftText("room"))
            members.value = listOf(obj("channel_id" to "room", "user_id" to "me"))
            rooms.value = listOf(obj("id" to "room", "posting_policy" to "managers", "created_user_id" to "other"))
            assertNotNull(state.receiveShare(share, "room", { true }, rooms, members))
            assertEquals("", state.draftText("room"))
            rooms.value = listOf(room)
            assertNull(state.receiveShare(share, "room", rooms = rooms, membership = members))
            assertEquals("共有", state.draftText("room"))
        }
    }

    @Test fun staleDirectShareNeverStartsAnUploadOrMovesTheDraftToTheEncryptedDm() = runTest {
        val old = obj("id" to "old", "channel_name" to "dm:bob:me")
        val both = listOf(old, obj("id" to "new", "channel_name" to "edm:bob:me"))
        val rooms = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(both)
        val members = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(listOf(obj("channel_id" to "old", "user_id" to "me")))
        val share = IncomingShare("共有", listOf(android.net.Uri.parse("content://photos.example/file")), directRequested = true)
        withState(recordingEngine(mutableListOf())) { _, state ->
            assertNotNull(state.receiveShare(share, "old", rooms = rooms, membership = members))
            rooms.value = listOf(old)
            assertNotNull(state.receiveShare(IncomingShare("共有", emptyList(), directRequested = true), "old",
                { rooms.value = both; true }, rooms, members))
            assertEquals("", state.draftText("old"))
            assertEquals("", state.draftText("new"))
            assertNull(state.navigation.channelId)
        }
    }

    @Test fun revokedDirectShareDoesNotChangeTheDraftOrNavigate() = runTest {
        withState(recordingEngine(mutableListOf())) { _, state ->
            val share = IncomingShare("共有した本文", emptyList())
            assertNotNull(state.receiveShare(share, "room", room) { false })
            assertEquals("", state.draftText("room"))
            assertNull(state.navigation.channelId)
            assertNull(state.receiveShare(share, "room", room) { true })
            assertEquals("共有した本文", state.draftText("room"))
            assertEquals("room", state.navigation.channelId)
        }
    }

    /** アプリが起動していないときに共有し、同期し終えた一覧で確かめた先が DM なら、共有した本文を端末に書かない。 */
    @Test fun sharedTextIntoAConfirmedDmIsNotPersisted() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) }
        })
        withState(engine) { platform, state ->
            assertNull(state.receiveShare(IncomingShare("共有した本文", emptyList()), "dm", obj("id" to "dm", "is_dm" to true)))
            assertEquals("共有した本文", state.draftText("dm"))
            assertEquals("", platform.readDraft("dm"))
            // 平文のチャンネルは、これまでどおり端末にも残す。
            assertNull(state.receiveShare(IncomingShare("共有した本文", emptyList()), "room", room))
            assertEquals("共有した本文", platform.readDraft("room"))
        }
    }

    /**
     * コマンドの要求を始めていない失敗（認証の更新の失敗、印を端末に書けない）と、サーバーが実行する前に断った応答（同名コマンドの
     * 競合の 409 など 4xx）は、送れなかった送信として「下書きに戻す」を出し、端末の記録にもコマンドの印を残さない。
     */
    @Test fun aSlashCommandRejectedBeforeRunningCanBeRestored() = runTest {
        val commands = mutableListOf<String>()
        var authFails = false
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                val path = request.url.encodedPath
                if (path.startsWith("/api/apps/commands/")) commands += path
                when (path) {
                    "/api/apps/commands/conflict" -> respond("{}", HttpStatusCode.Conflict, json)
                    else -> respond("[]", headers = json)
                }
            }
        })
        withState(engine, headers = { if (authFails) error("Token refresh failed") else emptyMap() }) { platform, state ->
            fun assertRestorable(text: String) {
                val failed = state.withOutgoing("room", emptyList()).single { it.body == text }
                assertEquals(EntryDelivery.Failed, failed.delivery)
                assertNotNull(failed.recoverDraft)
                assertNull(platform.readPendingSends().getValue(failed.id)["command"])
            }
            send(state, "/conflict run")
            runCurrent()
            assertEquals(listOf("/api/apps/commands/conflict"), commands)
            assertRestorable("/conflict run")

            authFails = true
            send(state, "/auth run")
            runCurrent()
            authFails = false
            assertRestorable("/auth run")

            // SharedPreferences は端末への書き込みに失敗しても、メモリ上の値は書き換える。送信の開始（下書き → 送信待ち）は書け、
            // コマンドの印だけ書けない。
            var flushes = 0
            platform.flushInputHook = { ++flushes == 1 }
            send(state, "/unsaved run")
            runCurrent()
            assertRestorable("/unsaved run")
            // 印を書く所まで進んで失敗した（送信の開始、印の書き込み、印のない記録への書き戻しの 3 回）。
            assertEquals(3, flushes)
            // 要求を始めなかったものは、サーバーへ送っていない。
            assertEquals(listOf("/api/apps/commands/conflict"), commands)
        }
    }

    private val room = obj("id" to "room", "name" to "room")
    private val conversation = AndroidScreen.Conversation("room", "room", "", emptyList(), InputState())

    @Test fun editingTheDraftInvalidatesOnlyTheComposerUntilTheLayoutChanges() = runTest {
        withState(recordingEngine(mutableListOf())) { platform, state ->
            val changes = mutableSetOf<String>()
            val observer = SnapshotStateObserver { it() }
            val changed: (String) -> Unit = { changes.add(it) }
            fun dispatch(action: AndroidUiAction) {
                state.dispatch(action, conversation, room, emptyList(), null, null) {}
                Snapshot.sendApplyNotifications()
            }
            observer.start()
            try {
                lateinit var input: TimelineInput
                observer.observeReads("timeline", changed) {
                    input = state.input("room", canPost = true)
                    assertNull(input.lastSend)
                }
                observer.observeReads("composer", changed) { assertEquals("", input.current().text) }
                dispatch(AndroidUiAction.TextChanged("入力中"))
                assertEquals(setOf("composer"), changes)
                assertEquals("入力中", platform.readDraft("room"))

                changes.clear()
                dispatch(AndroidUiAction.SelectInput(TextRange(2)))
                assertEquals(setOf("composer"), changes)
                assertEquals(TextRange(2), input.current().selection)

            } finally {
                observer.stop()
                observer.clear()
            }
        }
    }

    @Test fun sendingFromAnOlderWindowPreservesTheNewerWindowsDraft() = runTest {
        val engine = MockEngine { kotlinx.coroutines.awaitCancellation() }
        withState(engine) { platform, state ->
            platform.writeDraft("room", "first")
            assertEquals("first", state.draftText("room"))
            platform.writeDraft("room", "second")
            state.sendInput()
            assertEquals("second", platform.readDraft("room"))
            assertEquals("second", state.input("room", true).current().text)
            assertTrue(platform.readPendingSends().isEmpty())
        }
    }

    @Test fun anotherWindowObservesEditsAndDoesNotRecoverAnInFlightSend() = runTest {
        val engine = MockEngine { kotlinx.coroutines.awaitCancellation() }
        lateinit var other: ConnectedScreenState
        withState(engine, secondWindow = { other = it }) { platform, state ->
            val input = other.input("room", true)
            other.dispatch(AndroidUiAction.TextChanged("old"), conversation, room, emptyList(), null, null) {}
            assertEquals("old", input.current().text)
            state.dispatch(AndroidUiAction.TextChanged("edited"), conversation, room, emptyList(), null, null) {}
            assertEquals("edited", input.current().text)
            state.sendInput()
            assertEquals("", input.current().text)
            assertEquals(1, platform.readPendingSends().size)
            other.restorePendingSends(setOf("room"), membershipSynced = true)
            assertTrue(other.withOutgoing("room", emptyList()).isEmpty())
            other.sendInput()
            assertEquals(1, platform.readPendingSends().size)
        }
    }

    @Test fun recreatedWindowCanRecoverASendThatFailsAfterRestore() = runTest {
        val finish = kotlinx.coroutines.CompletableDeferred<Unit>()
        var resolves = 0
        lateinit var id: String
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/api/messages" -> {
                        finish.await()
                        respond("{}", HttpStatusCode.ServiceUnavailable, json)
                    }
                    "/api/messages/forwards/resolve" -> {
                        resolves++
                        respond("""{"data":{"items":{"$id":{"status":"unavailable"}}}}""", headers = json)
                    }
                    else -> respond("[]", headers = json)
                }
            }
        })
        lateinit var recreated: ConnectedScreenState
        withState(engine, joinedNow = { setOf("room") }, secondWindow = { recreated = it }) { platform, original ->
            send(original, "送信待ち")
            runCurrent()
            id = platform.readPendingSends().keys.single()
            original.close()
            recreated.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertEquals(0, resolves)
            assertTrue(recreated.withOutgoing("room", emptyList()).isEmpty())
            finish.complete(Unit)
            runCurrent()
            assertEquals(1, resolves)
            val failed = recreated.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Failed, failed.delivery)
            assertNotNull(failed.recoverDraft).invoke()
            assertEquals("送信待ち", recreated.draftText("room"))
            assertTrue(platform.readPendingSends().isEmpty())
        }
    }

    private fun send(state: ConnectedScreenState, text: String) {
        state.dispatch(AndroidUiAction.TextChanged(text), conversation, room, emptyList(), null, null) {}
        state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
    }

    /** 1 件ずつ送って失敗させ、本文ごとの失敗した送信を返す。 */
    private fun TestScope.sendAll(state: ConnectedScreenState, vararg texts: String): Map<String, TimelineItem> {
        texts.forEach { text ->
            send(state, text)
            runCurrent()
        }
        return state.withOutgoing("room", emptyList()).associateBy { it.body }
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

    /**
     * 復元中に送った本文の送信先が今の一覧に無い（キャッシュから開いた DM など）ときは、戻した本文を端末に書かない。
     * 同期した一覧で通常の平文チャンネルと確認できてから保存する。DM と分かったら、メモリにだけ持つ。
     */
    @Test fun textRestoredForAnUnconfirmedDestinationStaysInMemory() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) }
        })
        val sends = listOf(StartupAction.Send("cached-dm", "復元中の本文", id = "s1"), StartupAction.Send("cached-room", "部屋の本文", id = "s2"))
        withState(engine, startupSends = sends, confirmed = null) { platform, state ->
            sends.forEach { state.replaySend(it) }
            assertEquals("復元中の本文", state.draftText("cached-dm"))
            assertEquals("", platform.readDraft("cached-dm"))
            assertEquals("", platform.readDraft("cached-room"))

            val rows = listOf(obj("id" to "cached-dm", "is_dm" to true), obj("id" to "cached-room", "channel_name" to "room"))
            state.purgeEncryptedDrafts(rows, synced = rows)
            // DM と分かったら端末に残さない。通常の平文チャンネルと確認できたら保存する。
            assertEquals("", platform.readDraft("cached-dm"))
            assertEquals("復元中の本文", state.draftText("cached-dm"))
            assertEquals("部屋の本文", platform.readDraft("cached-room"))
        }
    }

    /**
     * 復元中に書いた下書きは、接続後に通常の平文チャンネルと確認できたら、追加の入力がなくても保存する
     * （再起動で消えない）。確認できるまでは端末に書かない。空にした下書きは、保存値も消す。
     */
    @Test fun aDraftTypedDuringRestoreIsSavedOnceTheChannelIsConfirmed() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) }
        })
        val drafts = mapOf("room" to InputState("復元中に書いた本文"), "cleared" to InputState())
        withState(engine, startupDrafts = drafts, confirmed = null) { platform, state ->
            platform.writeDraft("cleared", "前回の下書き")
            assertEquals("復元中に書いた本文", state.draftText("room"))
            assertEquals("", platform.readDraft("room"))
            // 同期していない一覧では確定しない。
            state.purgeEncryptedDrafts(listOf(obj("id" to "room")), synced = null)
            assertEquals("", platform.readDraft("room"))

            val rows = listOf(obj("id" to "room"), obj("id" to "cleared"))
            state.purgeEncryptedDrafts(rows, synced = rows)
            assertEquals("復元中に書いた本文", platform.readDraft("room"))
            assertEquals("", platform.readDraft("cleared"))
        }
    }

    /**
     * 表示用の一覧（キャッシュ）と同期した一覧が同じで、表示の一覧が変わらなくても、同期が済んだら保存を待っている下書きを確定する
     * （画面は `synchronizedRows` を直接購読して [ConnectedScreenState.confirmDraftChannels] を呼ぶ）。確定後の編集も保存する。
     */
    @Test fun pendingDraftsAreConfirmedWhenTheSyncedListMatchesTheCache() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) }
        })
        withState(engine, startupDrafts = mapOf("room" to InputState("復元中の本文")), confirmed = null) { platform, state ->
            val rows = listOf(obj("id" to "room"))
            // キャッシュの一覧を表示した時点では、まだ同期していない。
            state.purgeEncryptedDrafts(rows, synced = null)
            assertEquals("", platform.readDraft("room"))
            // 同じ内容の一覧で同期が済んだ。
            state.confirmDraftChannels(rows)
            assertEquals("復元中の本文", platform.readDraft("room"))
            state.dispatch(AndroidUiAction.TextChanged("続きの本文"), conversation, room, emptyList(), null, null) {}
            assertEquals("続きの本文", platform.readDraft("room"))
        }
    }

    /**
     * 平文と確認する前のチャンネルへ送った本文は、送信待ちとして端末に書かない。送れなかったものは、通常の平文チャンネルと
     * 確認できてから送信待ちとして書き、DM・暗号化と分かったらメモリにだけ残す。
     */
    @Test fun aSendBeforeTheChannelIsConfirmedIsNotPersistedUntilConfirmed() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") respond("{}", HttpStatusCode.ServiceUnavailable, json)
                else respond("[]", headers = json)
            }
        })
        withState(engine, startupDrafts = mapOf("room" to InputState("復元中の本文")), confirmed = null) { platform, state ->
            val failed = sendAll(state, "確認前に送った本文").getValue("確認前に送った本文")
            assertEquals(EntryDelivery.Failed, failed.delivery)
            assertTrue(platform.readPendingSends().isEmpty())

            state.confirmDraftChannels(listOf(obj("id" to "room")))
            assertEquals("確認前に送った本文", platform.readPendingSends().getValue(failed.id).text("text"))
            // 戻すと、端末の記録も下書きへ移る。
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("確認前に送った本文", platform.readDraft("room"))
        }
        withState(engine, startupDrafts = mapOf("room" to InputState("復元中の本文")), confirmed = null) { platform, state ->
            sendAll(state, "暗号化と分かる本文")
            state.confirmDraftChannels(listOf(obj("id" to "room", "is_dm" to true)))
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("", platform.readDraft("room"))
        }
    }

    /**
     * 復元中に何も書かなかったチャンネルでも、同期した一覧で通常の平文チャンネルと確認するまでは、接続後に書いた下書きと
     * 送れなかった本文を端末に書かない（キャッシュから開いた会話が、別の端末で暗号化されていることがある）。
     */
    @Test fun textTypedAfterConnectIsNotPersistedUntilTheChannelIsConfirmed() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") respond("{}", HttpStatusCode.ServiceUnavailable, json)
                else respond("[]", headers = json)
            }
        })
        withState(engine, confirmed = null) { platform, state ->
            state.dispatch(AndroidUiAction.TextChanged("接続後に書いた本文"), conversation, room, emptyList(), null, null) {}
            assertEquals("", platform.readDraft("room"))
            sendAll(state, "接続後に送った本文")
            assertEquals("", platform.readDraft("room"))
            assertTrue(platform.readPendingSends().isEmpty())
            // 暗号化と分かったら、メモリにだけ残す。
            state.confirmDraftChannels(listOf(obj("id" to "room", "encrypted" to true)))
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("", platform.readDraft("room"))
        }
        withState(engine, confirmed = null) { platform, state ->
            val failed = sendAll(state, "接続後に送った本文").getValue("接続後に送った本文")
            state.dispatch(AndroidUiAction.TextChanged("続きの本文"), conversation, room, emptyList(), null, null) {}
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("", platform.readDraft("room"))
            // 通常の平文チャンネルと確認できたら、下書きと送信待ちを書く。
            state.confirmDraftChannels(listOf(obj("id" to "room")))
            assertEquals("続きの本文", platform.readDraft("room"))
            assertEquals("接続後に送った本文", platform.readPendingSends().getValue(failed.id).text("text"))
        }
    }

    /**
     * 復元中に送った本文も、同期した一覧で送信先を確認できたら送信待ちとして端末に残す（応答を待つ間に終了しても戻せる）。
     * 前回の送信待ちを読み込むときは、送信中の ID を飛ばし、同じ送信を二重に表示しない。
     */
    @Test fun aRestoredSendIsPersistedOnceItsDestinationIsConfirmed() = runTest {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") { gate.await(); respond("{}", HttpStatusCode.ServiceUnavailable, json) }
                else respond("[]", headers = json)
            }
        })
        val send = StartupAction.Send("room", "復元中に送った本文", id = "s1")
        withState(engine, startupSends = listOf(send)) { platform, state ->
            val job = backgroundScope.launch { state.sendRestored(send, room) }
            runCurrent()
            assertEquals("復元中に送った本文", platform.readPendingSends().getValue("s1").text("text"))

            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertEquals(listOf("s1"), state.withOutgoing("room", emptyList()).map { it.id })

            gate.complete(Unit)
            job.join()
            val failed = state.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Failed, failed.delivery)
            assertEquals(setOf("s1"), platform.readPendingSends().keys)
            checkNotNull(failed.recoverDraft).invoke()
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("復元中に送った本文", platform.readDraft("room"))
        }
    }

    /**
     * 「下書きに戻す」で戻した本文を変えずに送り直すときは、元の送信 ID を使う（元の送信が後から届いていても、
     * サーバーは同じ ID の投稿を返すので二重にならない）。書き換えたら新しい ID で送る。
     */
    @Test fun aRecoveredDraftIsResentWithItsOriginalId() = runTest {
        val sent = mutableListOf<String>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") {
                    val body = kotlinx.serialization.json.Json.parseToJsonElement((request.body as io.ktor.http.content.TextContent).text)
                    sent += (body as kotlinx.serialization.json.JsonObject).text("id")
                    respond("{}", HttpStatusCode.ServiceUnavailable, json)
                } else respond("[]", headers = json)
            }
        })
        withState(engine) { _, state ->
            val failed = sendAll(state, "戻す本文").getValue("戻す本文")
            checkNotNull(failed.recoverDraft).invoke()
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            runCurrent()
            assertEquals(listOf(failed.id, failed.id), sent)

            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            send(state, "書き換えた本文")
            runCurrent()
            assertEquals(3, sent.size)
            assertNotEquals(failed.id, sent.last())
        }
    }

    /**
     * 「下書きに戻す」で戻した本文は、元の送信 ID も下書きと一緒に端末に残す。アプリを開き直してから変えずに送っても、
     * 元の ID で送る（元の送信が届いていても二重にならない）。
     */
    @Test fun aRecoveredDraftKeepsItsOriginalIdAcrossARestart() = runTest {
        val sent = mutableListOf<String>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") {
                    val body = kotlinx.serialization.json.Json.parseToJsonElement((request.body as io.ktor.http.content.TextContent).text)
                    sent += (body as kotlinx.serialization.json.JsonObject).text("id")
                    respond("{}", HttpStatusCode.ServiceUnavailable, json)
                } else respond("[]", headers = json)
            }
        })
        withState(engine) { platform, state ->
            val failed = sendAll(state, "戻す本文").getValue("戻す本文")
            checkNotNull(failed.recoverDraft).invoke()
            assertEquals("戻す本文", platform.readDraft("room"))
        }
        // アプリを開き直した。
        withState(engine) { _, state ->
            assertEquals("戻す本文", state.draftText("room"))
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            runCurrent()
            assertEquals(2, sent.size)
            assertEquals(sent.first(), sent.last())
        }
    }

    /**
     * 平文と確認する前に、前回の送信待ちを「下書きに戻す」で戻しても、端末の送信待ちは消さない（確認前に終了しても本文を失わない）。
     * 平文と確認できたら下書きへ移し、DM・暗号化と分かったら消す。
     */
    @Test fun aPendingSendRecoveredBeforeConfirmationStaysSavedUntilConfirmed() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath != "/api/messages/forwards/resolve") return@addHandler respond("[]", headers = json)
                respond("""{"data":{"items":{"p1":{"status":"unavailable"}}}}""", headers = json)
            }
        })
        suspend fun TestScope.recover(platform: AndroidPlatform, state: ConnectedScreenState) {
            platform.writePendingSend("p1", obj("key" to "room", "text" to "前回の本文", "created_at" to "2026-11-30T00:00:00Z"))
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            assertEquals("前回の本文", state.draftText("room"))
            // まだ確認していないので、端末では送信待ちのまま。
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
            assertEquals("", platform.readDraft("room"))
        }
        // 確認を待っている別の下書き（復元中に書いたスレッドの本文）も、同じ書き込みで保存する。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null,
            startupDrafts = mapOf("room:thread" to InputState("スレッドの本文"))) { platform, state ->
            recover(platform, state)
            val edits = platform.inputEdits
            state.confirmDraftChannels(listOf(obj("id" to "room")))
            // 下書き・元の ID・送信待ちの削除は 1 回の編集（途中の状態が端末に残らない）。
            assertEquals(edits + 1, platform.inputEdits)
            assertEquals("スレッドの本文", platform.readDraft("room:thread"))
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("前回の本文", platform.readDraft("room"))
            assertEquals("p1", platform.readRecoveredSend("room")?.text("id"))
        }
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "")
            platform.writeRecoveredSend("room", null)
            recover(platform, state)
            state.confirmDraftChannels(listOf(obj("id" to "room", "is_dm" to true)))
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("", platform.readDraft("room"))
            assertEquals("前回の本文", state.draftText("room"))
        }
    }

    private fun TestScope.recordingEngine(sent: MutableList<String>) = MockEngine(MockEngineConfig().apply {
        dispatcher = StandardTestDispatcher(testScheduler)
        addHandler { request ->
            val json = headersOf(HttpHeaders.ContentType, "application/json")
            if (request.url.encodedPath == "/api/messages") {
                val body = kotlinx.serialization.json.Json.parseToJsonElement((request.body as io.ktor.http.content.TextContent).text)
                sent += (body as kotlinx.serialization.json.JsonObject).text("id")
                respond("{}", HttpStatusCode.ServiceUnavailable, json)
            } else respond("[]", headers = json)
        }
    })

    /** 送信は、暗号化の記録を端末から読む（IO のスレッド）のを待ってから始まる。実時間で少し待って進める。 */
    private fun TestScope.awaitSent(sent: List<String>) {
        repeat(100) {
            runCurrent()
            if (sent.isNotEmpty()) return
            Thread.sleep(20)
        }
    }

    private fun AndroidPlatform.saveRecovered(text: String, id: String) {
        writeDraft("room", text)
        writeRecoveredSend("room", RecoveredSend(id, text, emptyList(), emptySet()).json())
    }

    /**
     * 起動中に送った本文は入力欄から消えているので、平文と確認して下書き（と元の ID の記録）を消す書き込みで、
     * 元の ID の送信待ちとして一緒に書く（送信を始める前に終了しても本文を失わない）。同期を待って時間切れになったら、
     * 送信待ちを下書きと元の ID へ 1 回の書き込みで戻す。
     */
    @Test fun theStartupSendIsSavedInTheSameWriteThatClearsItsDraft() = runTest {
        val engine = recordingEngine(mutableListOf())
        val send = StartupAction.Send("room", "戻す本文", id = "original", reusesId = true)
        val notSynced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(null)
        withState(engine, startupSends = listOf(send), startupDrafts = mapOf("room" to InputState()),
            startupRecovered = mapOf("room" to null), confirmed = null, syncedChannels = notSynced) { platform, state ->
            platform.saveRecovered("戻す本文", "original")
            // 画面が同期した一覧で確認する（起動中の送信を送るより前）。
            val edits = platform.inputEdits
            state.confirmDraftChannels(listOf(room))
            assertEquals(edits + 1, platform.inputEdits)
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
            assertEquals("戻す本文", platform.readPendingSends().getValue("original").text("text"))

            // 送る前に時間切れになった。送信待ちは、下書きと元の ID へ 1 回の書き込みで移す。
            val beforeTimeout = platform.inputEdits
            state.replaySend(send)
            assertEquals(beforeTimeout + 1, platform.inputEdits)
            assertEquals("戻す本文", platform.readDraft("room"))
            assertEquals("original", platform.readRecoveredSend("room")?.text("id"))
            assertTrue(platform.readPendingSends().isEmpty())
        }
    }

    /**
     * 平文と確認する前に送り直し、応答を待っている間に確認したら、下書きと元の ID の記録を消す書き込みで、応答待ちの本文を
     * 元の ID の送信待ちとして一緒に書く（その後に終了しても、本文と送信 ID を戻せる）。送れなければ戻せ、送れたら消す。
     */
    @Test fun aSendInFlightAtConfirmationIsSavedWithItsId() = runTest {
        val gate = kotlinx.coroutines.CompletableDeferred<Boolean>()
        val arrived = kotlinx.coroutines.CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") {
                    arrived.complete(Unit)
                    if (gate.await()) respond("{}", headers = json) else respond("{}", HttpStatusCode.ServiceUnavailable, json)
                } else respond("[]", headers = json)
            }
        })
        withState(engine, confirmed = null) { platform, state ->
            platform.saveRecovered("戻す本文", "original")
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            // 要求がサーバーに届き、応答を待っている間に、平文と確認した。
            awaitUntil { arrived.isCompleted }
            assertTrue(arrived.isCompleted)
            val edits = platform.inputEdits
            state.confirmDraftChannels(listOf(obj("id" to "room")))
            assertEquals(edits + 1, platform.inputEdits)
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
            assertEquals("戻す本文", platform.readPendingSends().getValue("original").text("text"))

            gate.complete(false)
            repeat(100) {
                runCurrent()
                if (state.withOutgoing("room", emptyList()).singleOrNull()?.delivery == EntryDelivery.Failed) return@repeat
                Thread.sleep(20)
            }
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("戻す本文", platform.readDraft("room"))
            assertEquals("original", platform.readRecoveredSend("room")?.text("id"))
        }
    }

    /**
     * 平文と確認する前に、端末に残っている下書きのスラッシュコマンドを送ったら、要求を始める前に端末の下書きを消す
     * （本文はまだ端末に書けない）。確認前に終了して開き直しても、下書きからも送信待ちからもコマンドを再実行させない。
     */
    @Test fun aCommandStartedBeforeConfirmationIsNotOfferedAgainAfterARestart() = runTest {
        val commands = mutableListOf<String>()
        val command = kotlinx.coroutines.CompletableDeferred<Unit>()
        // 要求がサーバーに届いた時点の、端末の下書きと送信待ち。
        var saved: (() -> Pair<String, Set<String>>)? = null
        var atRequest: Pair<String, Set<String>>? = null
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/apps/commands/deploy") {
                    atRequest = saved?.invoke()
                    commands += request.url.encodedPath
                    command.await()
                    respond("{}", headers = json)
                } else respond("[]", headers = json)
            }
        })
        withState(engine, confirmed = null) { platform, state ->
            saved = { platform.readDraft("room") to platform.readPendingSends().keys }
            platform.writeDraft("room", "/deploy production")
            assertEquals("/deploy production", state.draftText("room"))
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            repeat(100) {
                runCurrent()
                if (commands.isNotEmpty()) return@repeat
                Thread.sleep(20)
            }
            // 要求が届いた時点で（応答はまだ返していない）、端末の下書きは消えている（本文は書かない）。
            assertEquals(listOf("/api/apps/commands/deploy"), commands)
            assertEquals("" to emptySet(), atRequest)
            assertFalse(command.isCompleted)
            assertEquals("", platform.readDraft("room"))
            assertTrue(platform.readPendingSends().isEmpty())
        }
        // 確認する前に終了して、開き直した。
        withState(engine, confirmed = null) { platform, state ->
            assertEquals("", state.draftText("room"))
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertTrue(state.withOutgoing("room", emptyList()).isEmpty())
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals(1, commands.size)
        }
    }

    /** 端末の下書きを消せなければ、コマンドの要求を始めない（送れなかった失敗として本文を戻せる）。 */
    @Test fun aCommandIsNotStartedWhenTheDraftCannotBeCleared() = runTest {
        val commands = mutableListOf<String>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath.startsWith("/api/apps/commands/")) commands += request.url.encodedPath
                respond("[]", headers = json)
            }
        })
        withState(engine, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            // 送信 ID の記録は書け、下書きの削除だけ書けない。
            var flushes = 0
            platform.flushInputHook = { ++flushes == 1 }
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            repeat(100) {
                runCurrent()
                if (state.withOutgoing("room", emptyList()).singleOrNull()?.delivery == EntryDelivery.Failed) return@repeat
                Thread.sleep(20)
            }
            assertTrue(commands.isEmpty())
            // 下書きの削除まで進んで失敗した（その前の確認で終えたのではない）。端末の下書きは残る。
            assertEquals(2, flushes)
            assertEquals("/deploy production", platform.readDraft("room"))
            val failed = state.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Failed, failed.delivery)
            assertNotNull(failed.recoverDraft)
        }
    }

    /**
     * 確認前に「下書きに戻す」で入力欄へ戻した送信待ち（端末には送信待ちのまま残る）をコマンドとして送ったら、
     * 要求を始める前に、その送信待ちも下書きと同じ書き込みで消す。確認前に終了して開き直しても、再実行させない。
     * 消せなければ要求を始めず、送信待ちは端末に残る。
     */
    @Test fun aCommandFromAHeldPendingSendIsNotOfferedAgainAfterARestart() = runTest {
        val commands = mutableListOf<String>()
        val command = kotlinx.coroutines.CompletableDeferred<Unit>()
        // 要求がサーバーに届いた時点の、端末の下書きと送信待ち。
        var saved: (() -> Pair<String, Set<String>>)? = null
        var atRequest: Pair<String, Set<String>>? = null
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/api/messages/forwards/resolve" -> respond("""{"data":{"items":{"p1":{"status":"unavailable"}}}}""", headers = json)
                    "/api/apps/commands/deploy" -> {
                        atRequest = saved?.invoke()
                        commands += request.url.encodedPath
                        command.await()
                        respond("{}", headers = json)
                    }
                    else -> respond("[]", headers = json)
                }
            }
        })
        suspend fun TestScope.hold(platform: AndroidPlatform, state: ConnectedScreenState) {
            platform.writePendingSend("p1", obj("key" to "room", "text" to "/deploy production", "created_at" to "2026-11-30T00:00:00Z"))
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            assertEquals("/deploy production", state.draftText("room"))
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
        }
        // 消せなければ、要求を始めない。送信待ちは端末に残る。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            hold(platform, state)
            // 送信待ちの削除が書けない（確認前で、ほかに端末に書いた記録が無いので、確かめるのはこの削除だけ）。
            var flushes = 0
            platform.flushInputHook = { flushes++; false }
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            repeat(100) {
                runCurrent()
                if (state.withOutgoing("room", emptyList()).singleOrNull()?.delivery == EntryDelivery.Failed) return@repeat
                Thread.sleep(20)
            }
            assertTrue(commands.isEmpty())
            assertEquals(1, flushes)
            assertEquals(EntryDelivery.Failed, state.withOutgoing("room", emptyList()).single().delivery)
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
        }
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            saved = { platform.readDraft("room") to platform.readPendingSends().keys }
            hold(platform, state)
            val edits = platform.inputEdits
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            repeat(100) {
                runCurrent()
                if (commands.isNotEmpty()) return@repeat
                Thread.sleep(20)
            }
            // 要求が届いた時点で（応答はまだ返していない）、下書きも送信待ちも、1 回の書き込みで消えている。
            assertEquals(listOf("/api/apps/commands/deploy"), commands)
            assertEquals("" to emptySet(), atRequest)
            assertFalse(command.isCompleted)
            assertEquals(edits + 1, platform.inputEdits)
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("", platform.readDraft("room"))
        }
        // 確認する前に終了して、開き直した。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            assertEquals("", state.draftText("room"))
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertTrue(state.withOutgoing("room", emptyList()).isEmpty())
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals(1, commands.size)
        }
    }

    /**
     * 確認前に戻した通常の投稿を変えずに送り直して失敗したあと、同じ入力欄で新しく入力したコマンドを送っても、
     * 失敗した投稿の送信待ちは消さない（コマンドの復元元ではない）。確認前に終了しても、再起動後に本文を戻せる。
     */
    @Test fun aNewCommandKeepsAnotherHeldPendingSend() = runTest {
        val commands = mutableListOf<String>()
        val sent = mutableListOf<String>()
        val command = kotlinx.coroutines.CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/api/messages/forwards/resolve" -> respond("""{"data":{"items":{"p1":{"status":"unavailable"}}}}""", headers = json)
                    "/api/messages" -> {
                        sent += request.url.encodedPath
                        respond("{}", HttpStatusCode.ServiceUnavailable, json)
                    }
                    "/api/apps/commands/deploy" -> {
                        commands += request.url.encodedPath
                        command.await()
                        respond("{}", headers = json)
                    }
                    else -> respond("[]", headers = json)
                }
            }
        })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writePendingSend("p1", obj("key" to "room", "text" to "前回の本文", "created_at" to "2026-11-30T00:00:00Z"))
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            // 変えずに送り直したが、失敗した。送信待ちは端末に残る。
            state.dispatch(sendTool, conversation, room, emptyList(), null, null) {}
            repeat(100) {
                runCurrent()
                if (state.withOutgoing("room", emptyList()).singleOrNull()?.delivery == EntryDelivery.Failed) return@repeat
                Thread.sleep(20)
            }
            assertEquals(1, sent.size)
            assertEquals(EntryDelivery.Failed, state.withOutgoing("room", emptyList()).single().delivery)
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
            // 同じ入力欄で、新しく入力したコマンドを送る。
            state.dispatch(AndroidUiAction.TextChanged("/deploy production"), conversation, room, emptyList(), null, null) {}
            state.dispatch(sendTool, conversation, room, emptyList(), null, null) {}
            repeat(100) {
                runCurrent()
                if (commands.isNotEmpty()) return@repeat
                Thread.sleep(20)
            }
            assertEquals(listOf("/api/apps/commands/deploy"), commands)
            assertEquals("前回の本文", platform.readPendingSends().getValue("p1").text("text"))
        }
        // 確認する前に終了して、開き直した。失敗した投稿は戻せる。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            val restored = state.withOutgoing("room", emptyList()).single()
            assertEquals(EntryDelivery.Failed, restored.delivery)
            assertNotNull(restored.recoverDraft)
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
            assertEquals(1, commands.size)
        }
    }

    /**
     * 確認前のチャンネルの送信を試す模擬サーバー。`p1` の照合は届いていない（`unavailable`）と答え、投稿とコマンドの応答は
     * [messages]・[command] が決める（待たせると、応答を待つ間を再現できる）。
     */
    private fun TestScope.heldEngine(
        sent: MutableList<String>, commands: MutableList<String>,
        messages: suspend () -> HttpStatusCode = { HttpStatusCode.OK },
        command: suspend () -> HttpStatusCode = { kotlinx.coroutines.awaitCancellation() },
        onCommand: () -> Unit = {},
    ) = MockEngine(MockEngineConfig().apply {
        dispatcher = StandardTestDispatcher(testScheduler)
        addHandler { request ->
            val json = headersOf(HttpHeaders.ContentType, "application/json")
            when (request.url.encodedPath) {
                "/api/messages/forwards/resolve" -> respond("""{"data":{"items":{"p1":{"status":"unavailable"}}}}""", headers = json)
                "/api/messages" -> {
                    val body = kotlinx.serialization.json.Json.parseToJsonElement((request.body as io.ktor.http.content.TextContent).text)
                    sent += (body as kotlinx.serialization.json.JsonObject).text("id")
                    respond("{}", messages(), json)
                }
                "/api/apps/commands/deploy" -> {
                    onCommand()
                    commands += request.url.encodedPath
                    respond("{}", command(), json)
                }
                else -> respond("[]", headers = json)
            }
        }
    })

    /** 確認前に、端末の送信待ち `p1` を「下書きに戻す」で入力欄へ戻す（端末には送信待ちのまま残る）。 */
    private suspend fun TestScope.holdP1(platform: AndroidPlatform, state: ConnectedScreenState, text: String) {
        platform.writePendingSend("p1", obj("key" to "room", "text" to text, "created_at" to "2026-11-30T00:00:00Z"))
        state.restorePendingSends(setOf("room"), membershipSynced = true)
        runCurrent()
        checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
        assertEquals(text, state.draftText("room"))
        assertEquals(setOf("p1"), platform.readPendingSends().keys)
    }

    private fun ConnectedScreenState.type(text: String) =
        dispatch(AndroidUiAction.TextChanged(text), conversation, room, emptyList(), null, null) {}

    private fun ConnectedScreenState.sendInput() = dispatch(sendTool, conversation, room, emptyList(), null, null) {}

    private fun TestScope.awaitUntil(done: () -> Boolean) {
        repeat(100) {
            runCurrent()
            if (done()) return
            Thread.sleep(20)
        }
    }

    private fun ConnectedScreenState.lastDelivery() = withOutgoing("room", emptyList()).lastOrNull()?.delivery

    /** 再起動後に、端末の送信待ちから戻せるものと、入力欄の本文。 */
    private suspend fun TestScope.afterRestart(engine: MockEngine, check: (List<TimelineItem>, String, AndroidPlatform) -> Unit) =
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            state.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            check(state.withOutgoing("room", emptyList()), state.draftText("room"), platform)
        }

    /** 確認前に戻した `/deploy production` を [edits] のとおり編集して送っても、要求の前に復元元の送信待ちを消す。 */
    private suspend fun TestScope.commandAfterEdits(edits: List<String>) {
        val commands = mutableListOf<String>()
        var saved: (() -> Set<String>)? = null
        var atRequest: Set<String>? = null
        val engine = heldEngine(mutableListOf(), commands, onCommand = { atRequest = saved?.invoke() })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "/deploy production")
            saved = { platform.readPendingSends().keys }
            edits.forEach { state.type(it) }
            state.sendInput()
            awaitUntil { commands.isNotEmpty() }
            assertEquals(listOf("/api/apps/commands/deploy"), commands)
            // 要求が届いた時点で（応答はまだ返していない）、復元元は消えている。
            assertEquals(emptySet(), atRequest)
            assertTrue(platform.readPendingSends().isEmpty())
        }
        // 確認する前に終了して、開き直した。元のコマンドは戻らない。
        afterRestart(engine) { offered, draft, platform ->
            assertTrue(offered.isEmpty())
            assertEquals("", draft)
            assertTrue(platform.readPendingSends().isEmpty())
        }
        assertEquals(1, commands.size)
    }

    /** 末尾に空白を足したコマンドも、同じコマンドとして実行される（`slashCommand` は前後の空白を除く）。 */
    @Test fun aCommandWithATrailingSpaceDeletesItsHeldSource() = runTest { commandAfterEdits(listOf("/deploy production ")) }

    @Test fun aCommandEditedAndRevertedDeletesItsHeldSource() = runTest {
        commandAfterEdits(listOf("/deploy productio", "/deploy production"))
    }

    /** 入力欄を空にしてから入力したコマンドは、新しく書いたものとして扱い、前回の送信待ちを消さない（再起動後も戻せる）。 */
    @Test fun aCommandTypedAfterClearingTheInputKeepsTheHeldPendingSend() = runTest {
        val commands = mutableListOf<String>()
        val engine = heldEngine(mutableListOf(), commands)
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "前回の本文")
            state.type("")
            state.type("/deploy production")
            state.sendInput()
            awaitUntil { commands.isNotEmpty() }
            // 要求まで進んだ（前の段階で失敗して、消さずに終えたのではない）。
            assertEquals(listOf("/api/apps/commands/deploy"), commands)
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
        }
        afterRestart(engine) { offered, _, _ -> assertNotNull(offered.single().recoverDraft) }
    }

    /**
     * 確認前に戻した投稿を編集して送り、失敗したら戻してさらに編集して送る。復元元は送信と一緒に移り、届いたら前回の送信待ちを
     * 消す（再起動後に古い本文を未送信として戻さない）。
     */
    @Test fun anEditedMessageFromAHeldPendingSendReplacesItWhenDelivered() = runTest {
        val sent = mutableListOf<String>()
        var status = HttpStatusCode.ServiceUnavailable
        val engine = heldEngine(sent, mutableListOf(), messages = { status })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "前回の本文")
            state.type("前回の本文です")
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(1, sent.size)
            // 送れなかったあいだは、前回の送信待ちを残す（確認前に終了しても本文を失わない）。
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            state.type("前回の本文です！")
            status = HttpStatusCode.OK
            state.sendInput()
            awaitUntil { sent.size == 2 && state.withOutgoing("room", emptyList()).none { it.delivery == EntryDelivery.Sending } }
            assertTrue(platform.readPendingSends().isEmpty())
        }
        afterRestart(engine) { offered, draft, _ ->
            assertTrue(offered.isEmpty())
            assertEquals("", draft)
        }
    }

    /**
     * 確認前のコマンドが実行される前に断られたら（4xx）、要求の前に消した端末の記録（下書き・復元元の送信待ち）を書き戻す
     * （送れなかった本文を、確認前に終了しても失わない）。
     */
    @Test fun aRejectedCommandRestoresWhatItClearedBeforeTheRequest() = runTest {
        val commands = mutableListOf<String>()
        val engine = heldEngine(mutableListOf(), commands, command = { HttpStatusCode.Conflict })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "/deploy production")
            state.type("/deploy production ")
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(1, commands.size)
            assertEquals("/deploy production", platform.readPendingSends().getValue("p1").text("text"))
        }
        afterRestart(engine) { offered, _, platform ->
            assertNotNull(offered.single().recoverDraft)
            assertEquals(setOf("p1"), platform.readPendingSends().keys)
        }
        // 端末に残っていた下書きから送ったコマンドも、断られたら下書きを書き戻す。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy staging")
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(2, commands.size)
            assertEquals("/deploy staging", platform.readDraft("room"))
        }
    }

    /**
     * 確認前に、端末に残る下書きのまま送った本文は、その下書きに送信 ID を付けておく（応答の前に終了しても、変えずに送り直せば
     * 同じ ID になる）。届いたら下書きを消す（再起動後に未送信として戻さない）。
     */
    @Test fun aDraftSentBeforeConfirmationIsNotRestoredAfterItIsDelivered() = runTest {
        val sent = mutableListOf<String>()
        val gate = kotlinx.coroutines.CompletableDeferred<HttpStatusCode>()
        val engine = heldEngine(sent, mutableListOf(), messages = { if (sent.size == 1) kotlinx.coroutines.awaitCancellation() else gate.await() })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "保存した下書き")
            state.sendInput()
            awaitUntil { sent.isNotEmpty() }
            assertEquals("保存した下書き", platform.readDraft("room"))
            assertEquals(sent.single(), platform.readRecoveredSend("room")?.text("id"))
        }
        // 応答の前に終了した。開き直して変えずに送ると、同じ ID で送る。届いたら下書きを消す。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            assertEquals("保存した下書き", state.draftText("room"))
            state.sendInput()
            awaitUntil { sent.size == 2 }
            assertEquals(sent[0], sent[1])
            gate.complete(HttpStatusCode.OK)
            awaitUntil { state.withOutgoing("room", emptyList()).none { it.delivery == EntryDelivery.Sending } }
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
        }
        afterRestart(engine) { offered, draft, _ ->
            assertTrue(offered.isEmpty())
            assertEquals("", draft)
        }
    }

    /**
     * 確認前に、端末に残る下書きから送って失敗した本文は、メモリのほかには端末の下書きにしか無い。あとから新しく入力して送った
     * 投稿が届いても、コマンドを送っても、その下書きは消さない（確認前に終了しても、再起動後に戻せる）。
     */
    @Test fun aLaterSendKeepsTheDiskDraftOfAFailedSend() = runTest {
        val sent = mutableListOf<String>()
        val commands = mutableListOf<String>()
        var status = HttpStatusCode.ServiceUnavailable
        val engine = heldEngine(sent, commands, messages = { status })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "保存した下書き")
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            status = HttpStatusCode.OK
            state.type("別の投稿")
            state.sendInput()
            awaitUntil { sent.size == 2 && state.lastDelivery() != EntryDelivery.Sending }
            state.type("/deploy production")
            state.sendInput()
            awaitUntil { commands.isNotEmpty() }
            assertEquals(1, commands.size)
            assertEquals("保存した下書き", platform.readDraft("room"))
        }
        afterRestart(engine) { _, draft, _ -> assertEquals("保存した下書き", draft) }
    }

    /**
     * 起動中に端末の下書きから送った本文は、端末の下書きを引き継いでいる。接続後に入力欄から別の投稿を送り、起動中の本文が
     * 送信先を確かめられずに入力欄へ戻ったあとで別の投稿が届いても、戻した本文の端末の下書きは消さない。
     */
    @Test fun aLaterSendKeepsTheDiskDraftOfAStartupSendReturnedToTheInput() = runTest {
        val sent = mutableListOf<String>()
        val engine = heldEngine(sent, mutableListOf())
        val send = StartupAction.Send("room", "起動中の本文", id = "startup", reusesId = false)
        val notSynced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(null)
        withState(engine, joinedNow = { setOf("room") }, startupSends = listOf(send), startupDrafts = mapOf("room" to InputState()),
            confirmed = null, syncedChannels = notSynced) { platform, state ->
            platform.writeDraft("room", "起動中の本文")
            state.type("別の投稿")
            state.sendInput()
            runCurrent()
            // 起動中の本文は、送信先を確かめられずに入力欄へ戻る。そのあとで別の投稿を送る。
            state.replaySend(send)
            assertEquals("起動中の本文", state.draftText("room"))
            awaitUntil { sent.isNotEmpty() && state.withOutgoing("room", emptyList()).none { it.delivery == EntryDelivery.Sending } }
            assertEquals(1, sent.size)
            assertEquals("起動中の本文", platform.readDraft("room"))
        }
        afterRestart(engine) { _, draft, _ -> assertEquals("起動中の本文", draft) }
    }

    /**
     * 要求が頼る端末の記録は、書き終えてから要求を始める。確認前に端末の下書きのまま送るときは送信 ID の記録、確認済みの
     * チャンネルでは下書きから送信待ちへの移し替え。書けなければ要求を始めず、送れなかった送信として本文を戻せる。
     */
    @Test fun aSendStartsOnlyAfterTheRecordsItReliesOnAreSaved() = runTest {
        val events = mutableListOf<String>()
        val sent = mutableListOf<String>()
        val engine = heldEngine(sent, mutableListOf(), messages = { events += "request"; HttpStatusCode.OK })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "保存した下書き")
            platform.flushInputHook = { events += "flush"; true }
            state.sendInput()
            // 送信を押した時点で入力欄は空になり、端末への書き込みの確認は、送信の処理（UI のスレッドの外）で待つ。
            assertEquals("", state.draftText("room"))
            assertTrue(events.isEmpty())
            awaitUntil { sent.isNotEmpty() }
            assertEquals(listOf("flush", "request"), events.take(2))
        }
        // 書けなかった。要求を始めず、本文を戻せる（端末の下書きも残る）。
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "保存した下書き")
            platform.flushInputHook = { false }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(1, sent.size)
            assertNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft)
            assertEquals("保存した下書き", platform.readDraft("room"))
        }
        // 確認済みのチャンネル: 下書きから送信待ちへ移せなければ、要求を始めない。
        withState(engine) { platform, state ->
            platform.flushInputHook = { false }
            send(state, "確認済みの本文")
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(1, sent.size)
            assertNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft)
        }
    }

    /**
     * 起動中に送った本文は、送信先を確かめたあと、確認の書き込み（元の ID の送信待ちを書き、下書きを消す）を端末へ書けなければ
     * 送らずに入力欄へ戻す（送信 ID を残せないまま送らない）。
     */
    @Test fun aStartupSendIsNotSentWhenTheConfirmationWriteFails() = runTest {
        val sent = mutableListOf<String>()
        val engine = heldEngine(sent, mutableListOf())
        val send = StartupAction.Send("room", "起動中の本文", id = "startup", reusesId = false)
        val synced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(listOf(room))
        withState(engine, joinedNow = { setOf("room") }, startupSends = listOf(send), startupDrafts = mapOf("room" to InputState()),
            confirmed = null, syncedChannels = synced) { platform, state ->
            platform.writeDraft("room", "起動中の本文")
            var flushes = 0
            platform.flushInputHook = { flushes++; false }
            state.replaySend(send)
            runCurrent()
            // 送る前の確認と、確認の書き込みのあとの確認の 2 回。
            assertEquals(2, flushes)
            assertTrue(sent.isEmpty())
            // 送信待ちは下書きへ戻し、両方には残さない。
            assertTrue(platform.readPendingSends().isEmpty())
            assertEquals("起動中の本文", platform.readDraft("room"))
            assertEquals("起動中の本文", state.draftText("room"))
            assertTrue(state.withOutgoing("room", emptyList()).isEmpty())
        }
    }

    /**
     * 平文と確認したときに、送れなかった送信待ちを端末へ書けなければ、次に同期した一覧で書き終えるのを待ち直す
     * （この送信はもう要求を始めないので、確認の書き込みのあとで書き終えたかを確かめる）。
     */
    @Test fun aFailedConfirmationWriteIsRetriedOnTheNextSync() = runTest {
        val engine = heldEngine(mutableListOf(), mutableListOf(), messages = { HttpStatusCode.ServiceUnavailable })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            state.type("送れなかった本文")
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            var flushes = 0
            var durable = false
            platform.flushInputHook = { flushes++; durable }
            state.confirmDraftChannels(listOf(room))
            runCurrent()
            assertEquals(1, flushes)
            assertEquals("送れなかった本文", platform.readPendingSends().values.single().text("text"))
            // 次に同期した一覧で、書き終えるのを待ち直す。
            durable = true
            state.confirmDraftChannels(listOf(room))
            runCurrent()
            assertEquals(2, flushes)
            // 書けたあとは、待ち直さない。
            state.confirmDraftChannels(listOf(room))
            runCurrent()
            assertEquals(2, flushes)
            assertEquals("送れなかった本文", platform.readPendingSends().values.single().text("text"))
        }
    }

    /**
     * 確認前のコマンドの前に下書きを消し、端末へ書き終えるのを待つ間に DM（または暗号化）と分かったら、書けなかったときも
     * 消した平文をメモリ・端末へ書き戻さない。
     */
    @Test fun aClearThatFailsAfterTheChannelTurnsOutToBeADmDoesNotRestorePlaintext() = runTest {
        val commands = mutableListOf<String>()
        withState(heldEngine(mutableListOf(), commands), joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            var flushes = 0
            platform.flushInputHook = {
                // 2 回目は下書きの削除。待つ間に DM と分かった。
                if (++flushes == 2) {
                    state.confirmDraftChannels(listOf(obj("id" to "room", "is_dm" to true)))
                    false
                } else true
            }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            runCurrent()
            // 送信 ID の記録、下書きの削除、DM と分かったチャンネルの消去の確認の 3 回。
            assertEquals(3, flushes)
            assertTrue(commands.isEmpty())
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
        }
    }

    /**
     * コマンドの前の下書きの削除を端末へ書けず、待つ間にそのチャンネルが DM（暗号化）と分かって消去済みになっても、端末に
     * 平文が残りうるので、書き終えるまで同期のたびに確かめ直す（readDraft はメモリ上の値なので、確かめた回数で検証する）。
     */
    @Test fun aFailedClearOfAPurgedChannelIsFlushedAgainOnTheNextSync() = runTest {
        val commands = mutableListOf<String>()
        val dm = obj("id" to "room", "is_dm" to true)
        withState(heldEngine(mutableListOf(), commands), joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            var flushes = 0
            var durable = false
            platform.flushInputHook = {
                // 1 回目は送信 ID の記録（書ける）、2 回目は下書きの削除（待つ間に DM と分かり、書けない）。
                when (++flushes) {
                    1 -> true
                    2 -> { state.confirmDraftChannels(listOf(dm)); false }
                    else -> durable
                }
            }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            runCurrent()
            // 3 回目は、DM と分かったチャンネルの消去の確認（まだ書けない）。
            assertEquals(3, flushes)
            assertTrue(commands.isEmpty())
            assertTrue(platform.inputUnflushed)
            // 次の同期で確かめ直す（まだ書けない）。
            state.confirmDraftChannels(listOf(dm))
            runCurrent()
            assertEquals(4, flushes)
            assertTrue(platform.inputUnflushed)
            // 暗号化の確認からの同期でも確かめ直し、書けたら止める。
            durable = true
            state.purgeEncryptedDrafts(listOf(dm), listOf(dm))
            runCurrent()
            assertEquals(5, flushes)
            assertFalse(platform.inputUnflushed)
            state.confirmDraftChannels(listOf(dm))
            runCurrent()
            assertEquals(5, flushes)
        }
    }

    /**
     * 初めて DM・暗号化と分かったチャンネルは、メモリ上に消すものがなくても、端末へ書き終えたかを確かめる（前に apply で消した
     * 下書きが端末へ書けていなければ、平文が残っている）。
     */
    @Test fun aNewlyPurgedChannelIsFlushedEvenWithNothingInMemory() = runTest {
        val dm = obj("id" to "room", "is_dm" to true)
        withState(heldEngine(mutableListOf(), mutableListOf())) { platform, state ->
            runCurrent()
            var flushes = 0
            platform.flushInputHook = { flushes++; true }
            assertEquals("", platform.readDraft("room"))
            state.purgeEncryptedDrafts(listOf(dm), listOf(dm))
            runCurrent()
            assertEquals(1, flushes)
            // 消去済みのチャンネルは、次からは確かめない。
            state.purgeEncryptedDrafts(listOf(dm), listOf(dm))
            runCurrent()
            assertEquals(1, flushes)
        }
    }

    /**
     * 端末へ書けなかった書き込みは、一覧が変わらなくても（同じ一覧の再同期は通知されない）、間隔を空けて書き終えるまで
     * 確かめ直す（5 秒から倍にして 60 秒まで）。書けたら止める。
     */
    @Test fun anUnflushedWriteIsRetriedWithBackoffWithoutASync() = runTest {
        val dm = obj("id" to "room", "is_dm" to true)
        withState(heldEngine(mutableListOf(), mutableListOf())) { platform, state ->
            runCurrent()
            platform.writeDraft("room", "平文の下書き")
            var flushes = 0
            var durable = false
            platform.flushInputHook = { flushes++; durable }
            state.purgeEncryptedDrafts(listOf(dm), listOf(dm))
            runCurrent()
            assertEquals(1, flushes)
            assertTrue(platform.inputUnflushed)
            advanceTimeBy(4_999)
            runCurrent()
            assertEquals(1, flushes)
            advanceTimeBy(2)
            runCurrent()
            assertEquals(2, flushes)
            advanceTimeBy(10_001)
            runCurrent()
            assertEquals(3, flushes)
            durable = true
            advanceTimeBy(20_001)
            runCurrent()
            assertEquals(4, flushes)
            assertFalse(platform.inputUnflushed)
            advanceTimeBy(300_000)
            runCurrent()
            assertEquals(4, flushes)
        }
    }

    /** DM・暗号化と分かって消した平文の下書きも、端末へ書き終えたかを確かめ、書けなければ次の同期で確かめ直す。 */
    @Test fun aFailedPurgeIsFlushedAgainOnTheNextSync() = runTest {
        val dm = obj("id" to "room", "is_dm" to true)
        withState(heldEngine(mutableListOf(), mutableListOf())) { platform, state ->
            platform.writeDraft("room", "平文の下書き")
            var flushes = 0
            var durable = false
            platform.flushInputHook = { flushes++; durable }
            state.purgeEncryptedDrafts(listOf(dm), listOf(dm))
            runCurrent()
            assertEquals(1, flushes)
            assertEquals("", platform.readDraft("room"))
            assertTrue(platform.inputUnflushed)
            durable = true
            state.confirmDraftChannels(listOf(dm))
            runCurrent()
            assertEquals(2, flushes)
            assertFalse(platform.inputUnflushed)
            state.confirmDraftChannels(listOf(dm))
            runCurrent()
            assertEquals(2, flushes)
        }
    }

    /**
     * DM・暗号化のチャンネルへの送信は、端末に何も書かないので、ほかの書き込みの失敗（空き容量の不足など）で止めない。
     * 起動中に送った本文も、送信先が DM と分かったら同じ。
     */
    @Test fun aSendThatSavesNothingIsNotBlockedByAFailedWrite() = runTest {
        val sent = mutableListOf<String>()
        val engine = heldEngine(sent, mutableListOf())
        val dm = obj("id" to "room", "name" to "room", "is_dm" to true)
        withState(engine, confirmed = listOf(dm)) { platform, state ->
            // DM と分かったときの確認（消去の書き込み）を済ませておく。
            runCurrent()
            var flushes = 0
            platform.flushInputHook = { flushes++; false }
            send(state, "DM の本文")
            awaitUntil { sent.isNotEmpty() }
            assertEquals(1, sent.size)
            assertEquals(0, flushes)
        }
        val send = StartupAction.Send("room", "起動中の本文", id = "startup", reusesId = false)
        val synced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(listOf(dm))
        withState(engine, joinedNow = { setOf("room") }, startupSends = listOf(send), startupDrafts = mapOf("room" to InputState()),
            confirmed = null, syncedChannels = synced) { platform, state ->
            var flushes = 0
            platform.flushInputHook = { flushes++; false }
            state.replaySend(send)
            awaitUntil { sent.size == 2 }
            assertEquals("startup", sent[1])
            // 確かめたのは、DM と分かったチャンネルの消去だけ（送信は待たない）。
            assertEquals(1, flushes)
        }
    }

    /** コマンドが無く通常の投稿へ切り替えるとき、要求の前に消した下書きを書き戻せなければ、投稿の要求を始めない。 */
    @Test fun aFallbackPostStartsOnlyAfterTheDraftIsRestored() = runTest {
        val sent = mutableListOf<String>()
        val commands = mutableListOf<String>()
        val engine = heldEngine(sent, commands, command = { HttpStatusCode.NotFound })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            // 送信の開始と下書きの削除は書け、書き戻しだけ書けない。
            var flushes = 0
            platform.flushInputHook = { ++flushes <= 2 }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(1, commands.size)
            assertEquals(3, flushes)
            assertTrue(sent.isEmpty())
            assertNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft)
        }
    }

    /**
     * 確認前に戻した送信待ちは、確認したときに入力欄の復元元でなくなっていれば（入力欄を空にして書き直した）、今の下書きへ
     * 移さずに送信待ちのまま残す（書き直した下書きと前回の本文の、どちらも再起動後に戻せる）。
     */
    @Test fun aHeldPendingSendNoLongerInTheInputStaysPendingAtConfirmation() = runTest {
        val engine = heldEngine(mutableListOf(), mutableListOf())
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "前回の本文")
            state.type("")
            state.type("新しい下書き")
            state.confirmDraftChannels(listOf(obj("id" to "room")))
            assertEquals("前回の本文", platform.readPendingSends().getValue("p1").text("text"))
            assertEquals("新しい下書き", platform.readDraft("room"))
        }
        afterRestart(engine) { offered, draft, _ ->
            assertNotNull(offered.single().recoverDraft)
            assertEquals("新しい下書き", draft)
        }
    }

    /** 確認前に戻した送信待ちを編集して送り、応答を待つ間に確認したら、その送信の送信待ちに置き換える（届いたら何も残らない）。 */
    @Test fun aHeldPendingSendTakenOverByASendInFlightIsReplacedAtConfirmation() = runTest {
        val sent = mutableListOf<String>()
        val gate = kotlinx.coroutines.CompletableDeferred<HttpStatusCode>()
        val engine = heldEngine(sent, mutableListOf(), messages = { gate.await() })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "前回の本文")
            state.type("前回の本文です")
            state.sendInput()
            awaitUntil { sent.isNotEmpty() }
            state.confirmDraftChannels(listOf(obj("id" to "room")))
            // 確認の書き込みで、前回の送信待ちを、送っている本文の送信待ちに置き換えた。
            assertEquals(setOf(sent.single()), platform.readPendingSends().keys)
            gate.complete(HttpStatusCode.OK)
            awaitUntil { state.lastDelivery() != EntryDelivery.Sending }
            assertTrue(platform.readPendingSends().isEmpty())
        }
        afterRestart(engine) { offered, draft, _ ->
            assertTrue(offered.isEmpty())
            assertEquals("", draft)
        }
    }

    /**
     * 起動中に送った本文が 2 つあり、1 つ目だけが入力欄へ戻った（2 つ目はまだ送っていない）。入力欄を書き直して送った別の投稿が
     * 届いても、2 つ目が残っている間は、端末の下書きを消さない。
     */
    @Test fun aNewSendDoesNotTakeTheDiskDraftWhileAnotherStartupSendIsPending() = runTest {
        val sent = mutableListOf<String>()
        val engine = heldEngine(sent, mutableListOf())
        val first = StartupAction.Send("room", "起動中の本文 A", id = "startup-a", reusesId = false)
        val second = StartupAction.Send("room", "起動中の本文 B", id = "startup-b", reusesId = false)
        val notSynced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(null)
        withState(engine, joinedNow = { setOf("room") }, startupSends = listOf(first, second),
            startupDrafts = mapOf("room" to InputState()), confirmed = null, syncedChannels = notSynced) { platform, state ->
            platform.writeDraft("room", "起動中の本文 A")
            // 1 つ目は送信先を確かめられずに入力欄へ戻る。2 つ目はまだ送っていない。
            state.replaySend(first)
            assertEquals("起動中の本文 A", state.draftText("room"))
            state.type("")
            state.type("別の投稿")
            state.sendInput()
            runCurrent()
            // 別の投稿は、2 つ目の起動中の本文の順番を待つ。2 つ目も入力欄へ戻ってから届く。
            state.replaySend(second)
            awaitUntil { sent.isNotEmpty() && state.withOutgoing("room", emptyList()).none { it.delivery == EntryDelivery.Sending } }
            assertEquals(1, sent.size)
            assertEquals("起動中の本文 A", platform.readDraft("room"))
        }
    }

    /** 送信の順番を待つ間に DM と分かったチャンネルの送信は、端末の記録（消去済み）に頼らないので、書き込みの失敗で止めない。 */
    @Test fun aSendThatBecomesADmWhileQueuedIsNotBlockedByAFailedWrite() = runTest {
        val sent = mutableListOf<String>()
        val gate = kotlinx.coroutines.CompletableDeferred<HttpStatusCode>()
        val engine = heldEngine(sent, mutableListOf(), messages = { if (sent.size == 1) gate.await() else HttpStatusCode.OK })
        withState(engine) { platform, state ->
            send(state, "1 つ目")
            awaitUntil { sent.isNotEmpty() }
            // 2 つ目は送信待ちとして端末に書き、1 つ目の応答を待つ。
            send(state, "2 つ目")
            runCurrent()
            assertEquals(1, sent.size)
            var flushes = 0
            platform.flushInputHook = { flushes++; false }
            state.confirmDraftChannels(listOf(obj("id" to "room", "is_dm" to true)))
            gate.complete(HttpStatusCode.OK)
            awaitUntil { sent.size == 2 && state.lastDelivery() != EntryDelivery.Sending }
            assertEquals(2, sent.size)
            assertTrue(state.withOutgoing("room", emptyList()).none { it.delivery == EntryDelivery.Failed })
        }
    }

    /**
     * コマンドの前の下書きの削除を書けず、待つ間に平文と確認して新しい下書きを書いた。消した前の下書きで、新しい下書きを
     * 上書きしない。送れなかったコマンドは、確認の書き込みが送信待ちとして書いたので、再起動後も戻せる。
     */
    @Test fun aFailedClearDoesNotOverwriteADraftSavedByAConfirmation() = runTest {
        val commands = mutableListOf<String>()
        withState(heldEngine(mutableListOf(), commands), joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            var flushes = 0
            platform.flushInputHook = {
                // 2 回目は下書きの削除。待つ間に新しい下書きを入力し、平文と確認した。
                if (++flushes == 2) {
                    state.type("新しい下書き")
                    state.confirmDraftChannels(listOf(obj("id" to "room")))
                    false
                } else true
            }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertTrue(commands.isEmpty())
            assertEquals("新しい下書き", platform.readDraft("room"))
            val pending = platform.readPendingSends().values.single()
            assertEquals("/deploy production", pending.text("text"))
            assertNull(pending["command"])
        }
    }

    /** コマンドの前の削除を書けず、待つ間の確認が復元元の送信待ちを置き換えたら、消した送信待ちを書き戻さない（二重に残さない）。 */
    @Test fun aFailedClearDoesNotRestoreAHeldPendingSendTakenOverByAConfirmation() = runTest {
        val commands = mutableListOf<String>()
        withState(heldEngine(mutableListOf(), commands), joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            holdP1(platform, state, "/deploy production")
            state.type("/deploy production ")
            var flushes = 0
            platform.flushInputHook = {
                // 1 回目は復元元の送信待ちの削除。待つ間に平文と確認した。
                if (++flushes == 1) {
                    state.confirmDraftChannels(listOf(obj("id" to "room")))
                    false
                } else true
            }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertTrue(commands.isEmpty())
            val pending = platform.readPendingSends()
            assertFalse("p1" in pending)
            assertEquals("/deploy production ", pending.values.single().text("text"))
        }
    }

    /** コマンドの前の書き込みを待つ間に暗号化と分かったチャンネルへは、平文のコマンドを送らない。本文は戻せる。 */
    @Test fun aCommandIsNotSentOnceTheChannelTurnsOutEncryptedBeforeTheRequest() = runTest {
        val commands = mutableListOf<String>()
        withState(heldEngine(mutableListOf(), commands), joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            var flushes = 0
            platform.flushInputHook = {
                // 2 回目は下書きの削除（書けた）。待つ間に暗号化と分かった。
                if (++flushes == 2) state.confirmDraftChannels(listOf(obj("id" to "room", "encrypted" to true)))
                true
            }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertTrue(commands.isEmpty())
            assertNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft)
            assertTrue(platform.readPendingSends().isEmpty())
        }
    }

    /** コマンドが無く通常の投稿へ切り替える前の書き戻しを待つ間に暗号化と分かったら、平文の投稿を送らない。 */
    @Test fun aFallbackPostIsNotSentOnceTheChannelTurnsOutEncrypted() = runTest {
        val sent = mutableListOf<String>()
        val commands = mutableListOf<String>()
        val engine = heldEngine(sent, commands, command = { HttpStatusCode.NotFound })
        withState(engine, joinedNow = { setOf("room") }, confirmed = null) { platform, state ->
            platform.writeDraft("room", "/deploy production")
            var flushes = 0
            platform.flushInputHook = {
                // 3 回目は書き戻し（書けた）。待つ間に暗号化と分かった。
                if (++flushes == 3) state.confirmDraftChannels(listOf(obj("id" to "room", "encrypted" to true)))
                true
            }
            state.sendInput()
            awaitUntil { state.lastDelivery() == EntryDelivery.Failed }
            assertEquals(1, commands.size)
            assertTrue(sent.isEmpty())
            assertNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft)
        }
    }

    /** 起動画面の入力を、ログイン前に端末から読む（[readSavedRecoveredSend]）。 */
    private fun startupRecovered(): StartupRecoveredSends {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        return StartupRecoveredSends { readSavedRecoveredSend(activity, ShareAccount("https://zoo.test", "me"), it) }
    }

    private val sendTool = AndroidUiAction.UseInputTool(InputTool.Send)

    /**
     * 起動中（接続の復元中）に、戻した送信を変えずに送ると、起動画面が受け付けた時点で元の ID を送信に持たせる。
     * 接続後は、送る前に同期した一覧で平文と確かめて下書き（と元の ID の記録）を端末から消すが、送信は元の ID で送る。
     */
    @Test fun aSendDuringStartupInheritsTheRecoveredId() = runTest {
        val sent = mutableListOf<String>()
        val engine = recordingEngine(sent)
        withState(engine) { platform, _ -> platform.saveRecovered("戻す本文", "original") }
        // 起動画面: 保存した下書きのまま送る。
        val recovered = startupRecovered()
        val send = checkNotNull(captureStartupAction(sendTool, 0, "room", "戻す本文", recovered)) as StartupAction.Send
        assertEquals("original", send.id)
        val synced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(listOf(room))
        withState(engine, joinedNow = { setOf("room") }, startupSends = listOf(send), startupDrafts = mapOf("room" to InputState()),
            startupRecovered = recovered.values.toMap(), confirmed = null, syncedChannels = synced) { platform, state ->
            state.replaySend(send)
            assertEquals(listOf("original"), sent)
            // 送る前の確認で、下書きと元の ID の記録は端末から消え、送れなかった本文は元の ID の送信待ちとして残る。
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
            assertEquals(setOf("original"), platform.readPendingSends().keys)
            assertEquals(listOf("original"), state.withOutgoing("room", emptyList()).map { it.id })
        }
    }

    /** 起動画面で戻した下書きを消して同じ文面を書き直したら、元の ID は使わない（別件の返答が届かなくならない）。 */
    @Test fun clearingTheDraftOnTheStartupScreenForgetsTheRecoveredId() = runTest {
        val engine = recordingEngine(mutableListOf())
        withState(engine) { platform, _ -> platform.saveRecovered("了解です", "original") }
        val recovered = startupRecovered()
        recovered.edited("room", "了解です", "")
        recovered.edited("room", "", "了解です")
        val send = checkNotNull(captureStartupAction(sendTool, 0, "room", "了解です", recovered)) as StartupAction.Send
        assertNotEquals("original", send.id)
        assertFalse(send.reusesId)
        // 接続後の画面にも、使わない印を引き継ぐ（端末に記録が残っていても読まない）。
        assertEquals(mapOf("room" to null), recovered.values.toMap())
        // 本文を変えなかった入力欄は、元の ID を持たせる。一度使ったら使わない。
        val other = startupRecovered().apply { edited("room", "了解です", "了解です") }
        assertEquals("original", (captureStartupAction(sendTool, 0, "room", "了解です", other) as StartupAction.Send).id)
        assertNotEquals("original", (captureStartupAction(sendTool, 0, "room", "了解です", other) as StartupAction.Send).id)
    }

    /**
     * 接続後に戻した下書きを編集したら、元の文面に戻しても、端末の元の ID は本文の保存と同じ書き込みで消す
     * （アプリを開き直して送っても、古い投稿として扱わない）。平文と確認する前の編集も、確認の書き込みで消す。
     */
    @Test fun editingARecoveredDraftDropsTheSavedIdAcrossARestart() = runTest {
        val sent = mutableListOf<String>()
        val engine = recordingEngine(sent)
        withState(engine) { platform, state ->
            platform.saveRecovered("了解です", "original")
            assertEquals("了解です", state.draftText("room"))
            state.dispatch(AndroidUiAction.TextChanged("了解です！"), conversation, room, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.TextChanged("了解です"), conversation, room, emptyList(), null, null) {}
            assertEquals("了解です", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
        }
        // アプリを開き直して、そのまま送る。
        withState(engine) { _, state ->
            assertEquals("了解です", state.draftText("room"))
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            awaitSent(sent)
            assertNotEquals("original", sent.single())
        }
        withState(engine, confirmed = null) { platform, state ->
            platform.saveRecovered("了解です", "original")
            state.dispatch(AndroidUiAction.TextChanged("了解です！"), conversation, room, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.TextChanged("了解です"), conversation, room, emptyList(), null, null) {}
            state.confirmDraftChannels(listOf(obj("id" to "room")))
            assertNull(platform.readRecoveredSend("room"))
        }
    }

    /**
     * 起動中に元の ID で送り直した本文が、同期を待って時間切れになり入力欄に戻ったら、元の ID も戻す（次の送り直しで二重にしない）。
     * 待っている間に書いた本文と合わせて戻したときは、別の投稿として新しい ID で送る。
     */
    @Test fun aStartupResendThatTimesOutKeepsItsOriginalId() = runTest {
        val sent = mutableListOf<String>()
        val engine = recordingEngine(sent)
        val send = StartupAction.Send("room", "戻す本文", id = "original", reusesId = true)
        val notSynced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(null)
        withState(engine, startupSends = listOf(send), confirmed = null, syncedChannels = notSynced) { _, state ->
            state.replaySend(send)
            assertEquals("戻す本文", state.draftText("room"))
            assertTrue(sent.isEmpty())
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            awaitSent(sent)
            assertEquals(listOf("original"), sent)
        }
        sent.clear()
        withState(engine, startupSends = listOf(send), startupDrafts = mapOf("room" to InputState("待つ間に書いた本文")),
            confirmed = null, syncedChannels = notSynced) { _, state ->
            state.replaySend(send)
            assertEquals("待つ間に書いた本文\n戻す本文", state.draftText("room"))
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            awaitSent(sent)
            assertNotEquals("original", sent.single())
        }
    }

    /** 接続後の画面は、起動画面から引き継いだ使わない印を守る（端末の記録が残っていても読まない）。 */
    @Test fun theConnectedScreenHonoursTheStartupScreensClear() = runTest {
        val sent = mutableListOf<String>()
        withState(recordingEngine(sent), startupRecovered = mapOf("room" to null)) { platform, state ->
            platform.saveRecovered("了解です", "original")
            send(state, "了解です")
            awaitSent(sent)
            assertNotEquals("original", sent.single())
        }
    }

    /**
     * 平文と確認する前に送り直しても、端末の元の ID は本文と一緒に残す（下書きは端末ではまだ消していない）。
     * 確認後に下書きを消す（送信待ちへ移す）書き込みで一緒に消す。
     */
    @Test fun aResendBeforeConfirmationKeepsTheSavedIdWithTheText() = runTest {
        val sent = mutableListOf<String>()
        withState(recordingEngine(sent), confirmed = null) { platform, state ->
            platform.saveRecovered("戻す本文", "original")
            assertEquals("戻す本文", state.draftText("room"))
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            runCurrent()
            assertEquals(listOf("original"), sent)
            assertEquals("戻す本文", platform.readDraft("room"))
            assertEquals("original", platform.readRecoveredSend("room")?.text("id"))

            state.confirmDraftChannels(listOf(obj("id" to "room")))
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
            // 送れなかった本文は、元の ID の送信待ちとして残る。
            assertEquals("戻す本文", platform.readPendingSends().getValue("original").text("text"))
        }
    }

    /**
     * 確認済みの平文チャンネルで送り直すときは、端末の元の ID を、下書きを送信待ちへ移す書き込みと一緒に消す
     * （送信を始めた途中で終了しても、本文と元の ID のどちらかを失う時点がない）。
     */
    @Test fun aResendMovesTheSavedIdIntoThePendingSendInOneWrite() = runTest {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                if (request.url.encodedPath == "/api/messages") { gate.await(); respond("{}", HttpStatusCode.ServiceUnavailable, json) }
                else respond("[]", headers = json)
            }
        })
        withState(engine) { platform, state ->
            platform.saveRecovered("戻す本文", "original")
            assertEquals("戻す本文", state.draftText("room"))
            state.dispatch(AndroidUiAction.UseInputTool(InputTool.Send), conversation, room, emptyList(), null, null) {}
            runCurrent()
            // 応答を待っている間: 本文は元の ID の送信待ちにあり、下書きと元の ID の記録は消えている。
            assertEquals("戻す本文", platform.readPendingSends().getValue("original").text("text"))
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
            gate.complete(Unit)
            runCurrent()
            // 送れなかったら、元の ID ごと下書きに戻せる。
            checkNotNull(state.withOutgoing("room", emptyList()).single().recoverDraft).invoke()
            assertEquals("戻す本文", platform.readDraft("room"))
            assertEquals("original", platform.readRecoveredSend("room")?.text("id"))
        }
    }

    /** 戻した下書きを全部消したら、元の ID も使わない（後で同じ文面を別件として送ったときに、古い投稿として扱わない）。 */
    @Test fun clearingARecoveredDraftForgetsItsOriginalId() = runTest {
        val sent = mutableListOf<String>()
        withState(recordingEngine(sent)) { platform, state ->
            platform.saveRecovered("了解です", "original")
            assertEquals("了解です", state.draftText("room"))
            state.dispatch(AndroidUiAction.TextChanged(""), conversation, room, emptyList(), null, null) {}
            assertNull(platform.readRecoveredSend("room"))
            send(state, "了解です")
            awaitSent(sent)
            assertEquals(1, sent.size)
            assertNotEquals("original", sent.single())
        }
    }

    /** 復元中の入力欄は、ログイン前でも同じアカウントで保存した下書きを読める（接続後の会話と同じ保存先）。 */
    @Test fun theStartupInputReadsTheSameAccountsSavedDraft() = runTest {
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) }
        })
        withState(engine) { platform, _ ->
            platform.writeDraft("room", "保存した下書き")
            val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
            assertEquals("保存した下書き", readSavedDraft(activity, ShareAccount("https://zoo.test", "me"), "room"))
            assertEquals("", readSavedDraft(activity, ShareAccount("https://zoo.test", "other"), "room"))
        }
    }

    /** 暗号化の記録をメモリに置く transport（実時間の IO を待たずに、runCurrent の中で送信まで進む）。 */
    private fun memoryHistory(platform: AndroidPlatform, headers: suspend () -> Map<String, String>): Platform {
        val history = mutableMapOf<String, String>()
        return object : Platform by platform {
            override suspend fun headers() = headers()
            override suspend fun readEncryptionHistory(key: String): String? = history[key]
            override suspend fun writeEncryptionHistory(key: String, value: String) { history[key] = value }
        }
    }

    @Test fun revokedStartupDestinationReturnsTheDraftWithoutSending() = runTest {
        val sent = mutableListOf<String>()
        val send = StartupAction.Send("room", "未送信")
        val synced = kotlinx.coroutines.flow.MutableStateFlow<List<kotlinx.serialization.json.JsonObject>?>(listOf(room))
        withState(recordingEngine(sent), joinedNow = { emptySet() }, startupSends = listOf(send),
            confirmed = null, syncedChannels = synced) { _, state ->
            state.replaySend(send)
            assertEquals("未送信", state.draftText("room"))
            assertTrue(sent.isEmpty())
        }
    }

    private suspend fun TestScope.withState(
        engine: MockEngine,
        headers: suspend () -> Map<String, String> = { emptyMap() },
        joinedNow: () -> Set<String>? = { null },
        startupDrafts: Map<String, InputState> = emptyMap(),
        startupSends: List<StartupAction.Send> = emptyList(),
        // 同期した一覧で通常の平文チャンネルと確認したもの（null なら、まだ確認していない）。
        confirmed: List<kotlinx.serialization.json.JsonObject>? = listOf(obj("id" to "room"), obj("id" to "private")),
        startupRecovered: Map<String, RecoveredSend?> = emptyMap(),
        syncedChannels: kotlinx.coroutines.flow.StateFlow<List<kotlinx.serialization.json.JsonObject>?>? = null,
        secondWindow: ((ConnectedScreenState) -> Unit)? = null,
        block: suspend (AndroidPlatform, ConnectedScreenState) -> Unit,
    ) {
        val scope = backgroundScope
        val http = HttpClient(engine)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        // 端末への書き込みの確認は、呼び出し元で続けて実行する（実時間の IO を待たずに、runCurrent の中で送信まで進む）。
        platform.inputWriteContext = kotlin.coroutines.EmptyCoroutineContext
        val transport = memoryHistory(platform, headers)
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller,
            startupChannelDrafts = startupDrafts, startupSends = startupSends, currentJoinedChannels = joinedNow,
            startupRecoveredSends = startupRecovered,
            syncedChannelRows = syncedChannels ?: session.repo.channels.synchronizedRows)
        confirmed?.let(state::confirmDraftChannels)
        val other = secondWindow?.let { init ->
            ConnectedScreenState(session, platform, phone.controller, currentJoinedChannels = joinedNow).also {
                confirmed?.let(it::confirmDraftChannels)
                init(it)
            }
        }
        try { block(platform, state) }
        finally {
            other?.close()
            state.close()
            phone.close()
            http.close()
        }
    }
}
