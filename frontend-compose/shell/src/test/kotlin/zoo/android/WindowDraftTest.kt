package zoo.android

import android.app.Activity
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.snapshots.SnapshotStateObserver
import androidx.compose.ui.text.TextRange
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
class WindowDraftTest {
    private val room = obj("id" to "room", "name" to "room")
    private val conversation = AndroidScreen.Conversation("room", "room", "", emptyList(), InputState())

    @Test fun botDmHasNoEncryptionControlInCreationOrConversationSettings() = runTest {
        withState(recordingEngine(mutableListOf())) { _, state ->
            state.dispatch(AndroidUiAction.CreateDm, conversation, room, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.SelectResult("bob"), conversation, room, emptyList(), null, null) {}
            val dm = obj("id" to "dm", "channel_name" to "dm:bob:me", "is_dm" to true)
            fun offersConversion(users: Map<String, Row>) =
                state.channelWindow.channelSettings(dm, true, false, null, emptyList(), users)
                    .flatMap { it.entries }.any { it.id == "encrypt-dm" }
            val bot = mapOf("bob" to obj("is_bot" to true, "bot_dm_enabled" to true))
            val person = mapOf("bob" to obj("is_bot" to false))
            assertNull(state.channelWindow.dmEncryptionOption(bot))
            assertFalse(offersConversion(bot))
            assertFalse(offersConversion(emptyMap()))
            assertEquals(false, state.channelWindow.dmEncryptionOption(person))
            assertTrue(offersConversion(person))
        }
    }

    @Test fun creationLocksOnlyWhenTheDmRowItselfIndicatesEncryption() = runTest {
        withState(recordingEngine(mutableListOf())) { _, state ->
            state.dispatch(AndroidUiAction.CreateDm, conversation, room, emptyList(), null, null) {}
            state.dispatch(AndroidUiAction.SelectResult("bob"), conversation, room, emptyList(), null, null) {}
            val plain = obj("id" to "dm", "channel_name" to "dm:bob:me", "is_dm" to true)
            val encrypted = obj("id" to "dm", "channel_name" to "edm:bob:me")
            state.outbox.purgeEncryptedDrafts(listOf(encrypted))
            assertTrue(state.channelWindow.channelSections(listOf(plain), emptyMap(),
                listOf(obj("channel_id" to "dm", "user_id" to "me"))).flatMap { it.channels }.single().encrypted)
            assertNull(state.channelWindow.selectedEncryptedDmId(listOf(plain)))
            assertEquals("dm", state.channelWindow.selectedEncryptedDmId(listOf(encrypted)))
            assertEquals("dm", state.channelWindow.selectedEncryptedDmId(listOf(obj("id" to "dm", "channel_name" to "dm:bob:me", "encrypted" to true))))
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

    @Test fun incomingFilesAndPostLoginSharesRequireTheSameLiveMembershipUntilRegistrationEnds() = runTest {
        val rooms = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(listOf(room))
        val members = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(emptyList())
        val files = IncomingShare("ファイル", listOf(android.net.Uri.parse("content://photos.example/file")))
        withState(recordingEngine(mutableListOf())) { _, state ->
            assertNotNull(state.receiveShare(files, "room", rooms = rooms, membership = members))
            members.value = listOf(obj("channel_id" to "room", "user_id" to "me"))
            val text = IncomingShare("登録後", emptyList())
            assertNotNull(state.receiveShare(text, "room", {
                state.app.update(state.app.env.copy(online = false))
                true
            }, rooms, members, receivedWithoutSession = true))
            assertEquals("", state.draftText("room"))
            assertNull(state.navigation.channelId)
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
            other.outbox.restorePendingSends(setOf("room"), membershipSynced = true)
            assertTrue(other.outbox.outgoingFor("room").isEmpty())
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
            recreated.outbox.restorePendingSends(setOf("room"), membershipSynced = true)
            runCurrent()
            assertEquals(0, resolves)
            assertTrue(recreated.outbox.outgoingFor("room").isEmpty())
            finish.complete(Unit)
            runCurrent()
            assertEquals(1, resolves)
            val failed = recreated.outbox.outgoingFor("room").single()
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

    private fun AndroidPlatform.saveRecovered(text: String, id: String) {
        writeDraft("room", text)
        writeRecoveredSend("room", RecoveredSend(id, text, emptyList(), emptySet()).json())
    }

    private fun ConnectedScreenState.sendInput() = dispatch(sendTool, conversation, room, emptyList(), null, null) {}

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
            state.outbox.replaySend(send)
            assertEquals(listOf("original"), sent)
            // 送る前の確認で、下書きと元の ID の記録は端末から消え、送れなかった本文は元の ID の送信待ちとして残る。
            assertEquals("", platform.readDraft("room"))
            assertNull(platform.readRecoveredSend("room"))
            assertEquals(setOf("original"), platform.readPendingSends().keys)
            assertEquals(listOf("original"), state.outbox.outgoingFor("room").map { it.id })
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
        val session = draftSession(platform, config, http, scope, headers)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller,
            startupChannelDrafts = startupDrafts, startupSends = startupSends, currentJoinedChannels = joinedNow,
            startupRecoveredSends = startupRecovered,
            syncedChannelRows = syncedChannels ?: session.repo.channels.synchronizedRows)
        confirmed?.let(state.outbox::confirmDraftChannels)
        val other = secondWindow?.let { init ->
            ConnectedScreenState(session, platform, phone.controller, currentJoinedChannels = joinedNow).also {
                confirmed?.let(it.outbox::confirmDraftChannels)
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
