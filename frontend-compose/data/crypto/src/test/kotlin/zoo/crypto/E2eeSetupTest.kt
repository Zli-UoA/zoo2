package zoo.crypto

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.TextContent
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import zoo.*
import java.io.File
import java.io.IOException
import java.nio.file.Files
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import zoo.ApiException
import zoo.crypto.ffi.OutgoingMessage
import zoo.crypto.ffi.MessageContent
import zoo.crypto.ffi.Mentions
import zoo.crypto.ffi.DeviceAccount
import zoo.crypto.ffi.OlmSessionStore
import zoo.crypto.ffi.OutboundSession
import zoo.crypto.ffi.PasskeySlot
import zoo.crypto.ffi.ZooCryptoException
import zoo.crypto.ffi.verifyDeviceKeys

/**
 * 初回設定と解錠（#360）。TUI の `tests/e2ee_setup.rs`、React の `setupController.test.ts` と同じく、状態を持つ
 * 模擬サーバーで、保存の途中で止めて開け直しても同じ鍵で最後まで終わること、再認証の 403 から同じ鍵で
 * やり直せること、同時の初回設定、鍵バックアップへの送信の条件を確かめる。暗号は実際の zoo-crypto（UniFFI）。
 */
class E2eeSetupTest {
    private val root: File = Files.createTempDirectory("zoo-e2ee-setup").toFile()
    private val server = FakeSetupServer(ALICE)
    private val opened = mutableListOf<CryptoStore>()

    @AfterTest
    fun cleanUp() {
        opened.forEach { it.close() }
        root.deleteRecursively()
    }

    /** 端末 1 つ（暗号ストアと、それを使う [E2eeSetup]）。 */
    private inner class Device(name: String) {
        private var wrapping: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        private val files = CryptoStoreFiles(File(root, name), { wrapping }) {}
        val stateFile get() = files.directory.resolve("state.json")
        var store: CryptoStore = openStore()
        val setup = E2eeSetup(server, ALICE, store = { store })

        private fun openStore(): CryptoStore =
            CryptoStore.open(files, ALICE)!!.store.also {
                if (!it.isRegistered) it.markRegistered()
                opened += it
            }

        /** アプリを終了して開き直す（メモリーの鍵は消える）。 */
        fun restart() {
            store.close()
            store = openStore()
        }
    }

    private class TestPlatform(private val id: String = "") : Platform {
        override suspend fun headers() = emptyMap<String, String>()
        override suspend fun readCache(key: String): String? = null
        override suspend fun writeCache(key: String, value: String) { error("No plaintext cache") }
        override fun uuid() = id
        override fun now() = "2026-01-01T00:00:00Z"
        override fun navigate(path: String) {}
        override fun translate(key: String, args: Map<String, String>) = key
        override fun action(name: String) {}
        override fun time(timestamp: String) = timestamp
        override fun day(timestamp: String) = timestamp
    }

    @Test
    fun encryptedChatRetriesEpochDistributesKeysAndKeepsPlaintextOffTheWire() = runBlocking<Unit> {
        val sender = Device("sender")
        val start = sender.setup.begin()
        sender.setup.completeSetup(start.session, "t")
        val receiver = Device("receiver")
        receiver.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        start.session.close()
        val channel = "00000000-0000-4000-8000-0000000000c1"
        val messageId = "00000000-0000-4000-8000-0000000000d1"
        val secret = "SECRET-ANDROID-MESSAGE"
        val requests = mutableListOf<String>()
        val delivered = mutableListOf<ToDeviceRow>()
        var epoch = 1
        var posts = 0
        var accepted: JsonObject? = null
        var refuseDelivery = false
        fun snapshot(): JsonObject = JsonObject(server.keysQuery() + buildJsonObject {
            put("user_ids", JsonArray(listOf(JsonPrimitive(ALICE))))
            put("membership_epoch", epoch)
            put("device_keys", buildJsonObject { put(ALICE, buildJsonObject {
                put(sender.store.deviceId, Json.parseToJsonElement(sender.store.deviceKeys()))
                put(receiver.store.deviceId, Json.parseToJsonElement(receiver.store.deviceKeys()))
            }) })
        })
        val platform = TestPlatform(messageId)
        val http = HttpClient(MockEngine { request ->
            val text = (request.body as? TextContent)?.text.orEmpty()
            requests += text
            val body = if (text.isEmpty()) JsonObject(emptyMap()) else Json.parseToJsonElement(text).jsonObject
            val response = when (request.url.encodedPath) {
                "/api/e2ee/channels/$channel/recipients" -> snapshot()
                "/api/e2ee/keys/claim" -> buildJsonObject {
                    put("one_time_keys", buildJsonObject { put(ALICE, buildJsonObject {
                        val key = receiver.store.prepareKeyUpload(0, true)!!.oneTimeKeys.entries.first()
                        put(receiver.store.deviceId, JsonObject(mapOf(key.key to key.value)))
                    }) })
                }
                "/api/e2ee/to_device" -> {
                    val content = body.getValue("messages").jsonObject.getValue(ALICE).jsonObject.getValue(receiver.store.deviceId)
                    delivered += ToDeviceRow(delivered.size.toString(), ALICE, "m.room.encrypted", content)
                    buildJsonObject { put("undelivered", if (refuseDelivery) JsonArray(listOf(buildJsonObject {
                        put("user_id", ALICE); put("device_id", receiver.store.deviceId)
                    })) else JsonArray(emptyList())) }
                }
                "/api/messages", "/api/messages/$messageId" -> {
                    posts++
                    if (posts == 1) {
                        epoch = 2
                        return@MockEngine respond("""{"code":"E2EE_STALE_EPOCH","current_epoch":2}""", HttpStatusCode.Conflict)
                    }
                    accepted = body
                    JsonObject(emptyMap())
                }
                else -> error("Unexpected request: ${request.url}")
            }
            respond(response.toString())
        })
        val lifetime = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val encryption = AndroidMessageEncryption(MutableStateFlow(sender.store), ZooApi(Config("https://zoo.test", "/shapes", ALICE, false), platform, http), lifetime)
            encryption.send(channel, messageId, null, secret)
            assertEquals(2, posts)
            assertTrue(requests.none { secret in it })
            assertEquals("", accepted!!.getValue("content").jsonPrimitive.content)
            assertEquals(2, accepted!!.getValue("epoch").jsonPrimitive.content.toInt())
            val snapshot = snapshot()
            val row = JsonObject(accepted + buildJsonObject { put("user_id", ALICE) })
            val reader = AndroidMessageEncryption(MutableStateFlow(receiver.store), ZooApi(Config("https://zoo.test", "/shapes", ALICE, false), platform, http), lifetime)
            assertEquals("e2ee.undecryptable.keyMissing", reader.decrypt(row).notice)
            assertFailsWith<IllegalStateException> {
                sender.store.recipients(listOf(JsonObject(snapshot + ("self_signing_keys" to JsonObject(emptyMap())))))
            }
            assertEquals(2, receiver.store.processToDevice(delivered, snapshot.getValue("device_keys").jsonObject,
                snapshot.getValue("signatures").jsonArray, snapshot).verifiedRoomKeys)
            assertEquals(secret, reader.decrypt(row).body)
            assertNull(reader.decrypt(row).notice)
            assertNull(reader.decrypt(JsonObject(row + ("channel_id" to JsonPrimitive("00000000-0000-4000-8000-0000000000c2")))).body)
            assertEquals(BackupUploadResult.Done(2), sender.setup.uploadKeyBackup())
            assertEquals(2, receiver.store.pendingBackupCount())
            assertEquals(2, receiver.setup.importKeyBackup(reloadCompletedVersion = true))
            assertEquals(2, receiver.store.inboundSessionCount)
            assertEquals(2, receiver.store.pendingBackupCount())
            assertNull(reader.decrypt(row).notice)
            receiver.restart()
            val reopened = AndroidMessageEncryption(MutableStateFlow(receiver.store), ZooApi(Config("https://zoo.test", "/shapes", ALICE, false), platform, http), lifetime)
            assertEquals(secret, reopened.decrypt(row).body)
            assertNull(reopened.decrypt(row).notice)
            assertEquals(2, receiver.store.pendingBackupCount())
            epoch = 1
            assertFailsWith<IllegalStateException> { encryption.send(channel, messageId, null, secret) }
            assertEquals(2, posts) // 一度確認した epoch より古い配布先には送らない。
            epoch = 2
            encryption.edit(row, "EDITED-SECRET @here", EncryptedMentions(here = true))
            assertEquals(3, posts)
            assertTrue(requests.none { "EDITED-SECRET" in it })
            assertEquals("1", accepted!!.getValue("revision").jsonPrimitive.content)
            assertFalse("mentions" in accepted!!)
            assertEquals(2, delivered.size) // 同じ epoch の編集では、配布済みのセッションを再利用する。
            val editedRow = JsonObject(row + accepted!!)
            val displayed = EncryptedMessageDisplayState()
            displayed.receive(reopened.decrypt(editedRow))
            assertEquals("EDITED-SECRET @here", displayed.decoded?.body)
            val stale = reopened.decrypt(row)
            assertEquals(MessageRevision.STALE, stale.revision)
            displayed.receive(stale)
            assertEquals("EDITED-SECRET @here", displayed.decoded?.body)
            assertEquals("e2ee.revision.stale", displayed.decoded?.revisionNotice)
            assertEquals(EncryptedMentions(here = true), displayed.decoded?.mentions)
            // 別セッションから同じ版の異なる本文が届いても、最初に確認した本文を保持する。
            displayed.receive(encryption.decrypt(editedRow))
            OutboundSession(channel, 2uL, 0uL).use { fork ->
                val alternate = sender.store.encrypt(fork, OutgoingMessage(messageId, null, 1uL,
                    MessageContent("conflicting body", "mfm", "message"), Mentions(emptyList(), false, false)))
                val conflict = encryption.decrypt(JsonObject(editedRow + ("ciphertext" to alternate)))
                assertEquals(MessageRevision.CONFLICT, conflict.revision)
                displayed.receive(conflict)
                assertEquals("EDITED-SECRET @here", displayed.decoded?.body)
            }
            // `undelivered` の端末があっても本文は送り（送信を止めない）、次の送信の前に同じセッションを配り直す
            // （Web の `shareWithPendingDevices`、TUI の `send.rs` と同じ）。
            refuseDelivery = true
            epoch = 3
            val before = delivered.size
            encryption.send(channel, messageId, null, secret)
            assertEquals(4, posts)
            assertEquals(before + 1, delivered.size)
            refuseDelivery = false
            encryption.send(channel, messageId, null, secret)
            assertEquals(before + 2, delivered.size)
            // 配り終えた端末には配り直さない。
            encryption.send(channel, messageId, null, secret)
            assertEquals(6, posts)
            assertEquals(before + 2, delivered.size)
            assertTrue(requests.none { secret in it })
            assertFailsWith<IllegalStateException> { encryption.edit(JsonObject(row - "ciphertext"), "plain edit") }
        } finally { lifetime.cancel(); http.close() }
    }

    @Test
    fun deviceDirectorySharesOneCheckBetweenWindowsAndDiscardsItAfterAChange() = runBlocking<Unit> {
        val device = Device("overview")
        device.setup.begin().session.use { device.setup.completeSetup(it, "t") }
        var calls = 0
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val owner = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val reads = DeviceListReads(owner, Dispatchers.IO, MutableStateFlow(device.store), device.setup) {
            calls++
            started.complete(Unit)
            release.await()
            JsonArray(listOf(buildJsonObject { put("device_id", device.store.deviceId) }))
        }
        try {
            val before = server.keyQueries
            val queried = CompletableDeferred<Unit>()
            server.onQuery = { queried.complete(Unit) }
            val first = async(start = CoroutineStart.UNDISPATCHED) { reads.read(device.store, 1) }
            val second = async(start = CoroutineStart.UNDISPATCHED) { reads.read(device.store, 1) }
            started.await()
            withTimeout(5_000) { queried.await() }
            assertFalse(first.isCompleted)
            release.complete(Unit)
            assertEquals(DeviceSetup.Unlocked, first.await().status)
            assertTrue(second.await().devices.single().current)
            assertEquals(1, calls)
            assertEquals(1, server.keyQueries - before)
            reads.invalidate(setOf("old"))
            reads.read(device.store, 1)
            assertEquals(2, calls)
        } finally {
            owner.cancel()
        }
    }

    @Test
    fun firstSetupSavesEverythingAfterReauth() = runBlocking<Unit> {
        val device = Device("a")
        assertEquals(E2eeStatus.NotSetUp, device.setup.loadStatus())
        val start = device.setup.begin()
        assertEquals(48 + 11, start.recoveryKey.length)
        // 再認証なしの保存は 403。同じ鍵のまま、再認証してやり直せる。
        assertFailsWith<E2eeSetupException.ReauthRequired> { device.setup.completeSetup(start.session, null) }
        assertNull(server.defaultKeyId)
        device.setup.completeSetup(start.session, "id-token")
        assertEquals(start.session.keyId(), server.defaultKeyId)
        assertEquals(listOf("id-token", "id-token"), server.reauthHeaders)
        assertNotNull(server.keys["master_key"])
        assertEquals(1, server.signatures.size)
        assertEquals(1, server.versions.size)
        assertTrue(device.store.hasOwnKeys)
        assertEquals(1L, device.store.secretsRevision)
        assertIs<E2eeStatus.Unlocked>(device.setup.loadStatus())
        // 自分のマスター鍵を、配布先の判定の記録に入れた。
        assertNotNull(device.store.trustStore.ownMasterKey())
        start.session.close()
    }

    @Test
    fun resumesFromEveryStopWithTheRecoveryKey() = runBlocking<Unit> {
        for (stop in listOf("cross_signing", "signatures", "versions")) {
            server.reset()
            val device = Device("resume-$stop")
            val start = device.setup.begin()
            server.failNext += stop
            assertFailsWith<IOException> { device.setup.completeSetup(start.session, "t") }
            val master = server.keys["master_key"]
            start.session.close()
            // アプリを終了して開き直し、控えたリカバリーキーで解錠して続ける。
            device.restart()
            assertIs<E2eeStatus.Locked>(device.setup.loadStatus())
            val unlocked = device.setup.unlock(UnlockMethod.Recovery(start.recoveryKey))
            assertEquals(stop == "cross_signing", unlocked.needsReauth, stop)
            if (unlocked.needsReauth) device.setup.saveRemaining(unlocked.session, unlocked.secretsRevision, "t")
            unlocked.session.close()
            assertIs<E2eeStatus.Unlocked>(device.setup.loadStatus(), stop)
            if (master != null) assertEquals(master, server.keys["master_key"], stop)
            assertEquals(1, server.versions.size, stop)
        }
    }

    @Test
    fun anotherDeviceUnlocksAndSignsItself() = runBlocking<Unit> {
        val first = Device("first")
        val start = first.setup.begin()
        first.setup.completeSetup(start.session, "t")
        start.session.close()

        val second = Device("second")
        assertEquals(LockReason.NEW, (second.setup.loadStatus() as E2eeStatus.Locked).reason)
        // 形式の誤りと、鍵の違いを分ける。
        assertFailsWith<ZooCryptoException.InvalidRecoveryKey> { second.setup.unlock(UnlockMethod.Recovery("abcd")) }
        val other = second.setup.begin()
        assertFailsWith<ZooCryptoException.KeySlotUnlock> { second.setup.unlock(UnlockMethod.Recovery(other.recoveryKey)) }
        other.session.close()

        val unlocked = second.setup.unlock(UnlockMethod.Recovery(start.recoveryKey.replace(" ", "")))
        assertFalse(unlocked.needsReauth)
        unlocked.session.close()
        assertEquals(2, server.signatures.size)
        assertEquals(listOf(server.recoverySlotId), server.usedSlots)
        assertIs<E2eeStatus.Unlocked>(second.setup.loadStatus())
    }

    @Test
    fun concurrentSetupLosesToTheFirstSave() = runBlocking<Unit> {
        val first = Device("first")
        val second = Device("second")
        val a = first.setup.begin()
        val b = second.setup.begin()
        first.setup.completeSetup(a.session, "t")
        assertFailsWith<E2eeSetupException.Conflict> { second.setup.completeSetup(b.session, "t") }
        assertEquals(a.session.keyId(), server.defaultKeyId)
        assertFalse(second.store.hasOwnKeys)
        // 先の端末のリカバリーキーで解錠できる。
        second.setup.unlock(UnlockMethod.Recovery(a.recoveryKey)).session.close()
        assertIs<E2eeStatus.Unlocked>(second.setup.loadStatus())
        a.session.close()
        b.session.close()
    }

    @Test
    fun lostSecretStorageResponseIsReadBack() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        // SSSS は保存されたが、応答をなくした。送り直すと 409 になるので、読み直して続ける。
        server.loseResponse += "secret_storage"
        assertFailsWith<IOException> { device.setup.completeSetup(start.session, "t") }
        assertEquals(start.session.keyId(), server.defaultKeyId)
        device.setup.completeSetup(start.session, "t")
        assertIs<E2eeStatus.Unlocked>(device.setup.loadStatus())
        start.session.close()
    }

    @Test
    fun differentServerKeysAreAMismatch() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        server.failNext += "cross_signing"
        assertFailsWith<IOException> { device.setup.completeSetup(start.session, "t") }
        // 別の鍵のクロス署名鍵が置かれた（失効の途中か、改ざん）。署名しない。
        val other = device.setup.begin()
        val plan = other.session.plan(server.keysQuery().toString(), server.versionsJson().toString(), device.store.deviceKeys())
        server.keys.putAll(Json.parseToJsonElement(plan.crossSigning!!).jsonObject.filterKeys { it.endsWith("_key") })
        assertFailsWith<E2eeSetupException.ServerKeyMismatch> {
            device.setup.unlock(UnlockMethod.Recovery(start.recoveryKey))
        }
        assertEquals(0, server.signatures.size)
        assertFalse(device.store.hasOwnKeys)
        start.session.close()
        other.session.close()
    }

    @Test
    fun uploadsBackupOnlyAfterUnlockAndChecksTheVersion() = runBlocking<Unit> {
        val first = Device("first")
        val start = first.setup.begin()
        first.setup.completeSetup(start.session, "t")
        start.session.close()

        val second = Device("second")
        receiveRoomKey(second.store)
        assertEquals(1, second.store.pendingBackupCount())
        // 解錠する前は送らない（今の版も取りに行かない）。
        assertEquals(BackupUploadResult.Done(0), second.setup.uploadKeyBackup())
        assertEquals(0, server.backupUploads.size)
        assertNull(second.setup.runStartupCheck())

        second.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        assertEquals(listOf(1), server.backupUploads)
        assertEquals(0, second.store.pendingBackupCount())
        assertEquals(BackupUploadResult.Done(0), second.setup.uploadKeyBackup())

        // 新しいセッションは、起動時の確認のあとで送る。
        receiveRoomKey(second.store)
        second.restart()
        assertIs<E2eeStatus.Unlocked>(second.setup.runStartupCheck())
        assertEquals(listOf(1, 1), server.backupUploads)

        // 自分のマスター鍵で署名していない版には送らない。
        val stranger = second.setup.begin()
        val foreign =
            stranger.session.plan(
                FakeSetupServer(ALICE).keysQuery().toString(), FakeSetupServer(ALICE).versionsJson().toString(), second.store.deviceKeys(),
            )
        server.addVersion(Json.parseToJsonElement(foreign.backupVersion!!).jsonObject)
        stranger.session.close()
        receiveRoomKey(second.store)
        assertIs<BackupUploadResult.Rejected>(second.setup.uploadKeyBackup())
        assertEquals(listOf(1, 1), server.backupUploads)
        assertEquals(1, second.store.pendingBackupCount())
    }

    @Test
    fun conflictingBackupUploadStopsUntilUnlocked() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        device.setup.completeSetup(start.session, "t")
        start.session.close()
        receiveRoomKey(device.store)
        server.backupConflict = "E2EE_SSSS_CONFLICT"
        assertEquals(BackupUploadResult.Conflict("E2EE_SSSS_CONFLICT"), device.setup.uploadKeyBackup())
        // 記録した secrets_revision を消したので、解錠し直しを求める。
        assertNull(device.store.secretsRevision)
        assertEquals(LockReason.MISMATCH, (device.setup.loadStatus() as E2eeStatus.Locked).reason)
        assertEquals(1, device.store.pendingBackupCount())
    }

    @Test
    fun staleConflictDoesNotForgetANewerUnlock() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        device.setup.completeSetup(start.session, "t")
        start.session.close()
        // 前の secrets_revision で送った要求の 409 が、解錠し直して保存した新しい値を消さない。
        device.store.forgetSecretsRevision(0)
        assertEquals(1L, device.store.secretsRevision)
        device.store.forgetSecretsRevision(1)
        assertNull(device.store.secretsRevision)
    }

    @Test
    fun newDeviceImportsPastSessionsFromKeyBackup() = runBlocking<Unit> {
        val first = Device("first")
        val start = first.setup.begin()
        first.setup.completeSetup(start.session, "t")
        start.session.close()
        receiveRoomKey(first.store)
        receiveRoomKey(first.store)
        first.setup.uploadKeyBackup()
        assertEquals(listOf(2), server.backupUploads)

        // 新しい端末で解錠すると、今の版から過去のセッションを取り込む（1 ページ 1 件で、next をたどる）。
        server.backupPageSize = 1
        val second = Device("second")
        second.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        assertEquals(2, server.backupReads)
        assertEquals(2, second.store.inboundSessionCount)
        // 同じ版には上げ直さない。
        assertEquals(0, second.store.pendingBackupCount())
        assertEquals(listOf(2), server.backupUploads)

        // 取り込み終えた版からは、起動し直しても読み直さない。
        second.restart()
        assertIs<E2eeStatus.Unlocked>(second.setup.runStartupCheck())
        assertEquals(2, server.backupReads)
        assertEquals(0, second.setup.importKeyBackup())
    }

    @Test
    fun manualRestoreReadsKeysAddedToAnAlreadyImportedBackup() = runBlocking<Unit> {
        val sender = Device("sender")
        val start = sender.setup.begin()
        sender.setup.completeSetup(start.session, "t")
        val receiver = Device("receiver")
        receiver.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        start.session.close()
        // この端末が空のバックアップを読み終えたあと、別の端末が同じ版に鍵を送る。
        assertEquals(1, server.backupReads)

        OutboundSession(CHANNEL, 1uL, 0uL).use { outbound ->
            fun message(id: String, parent: String?, body: String): Row {
                val ciphertext = sender.store.encrypt(outbound, OutgoingMessage(id, parent, 0uL,
                    MessageContent(body, "mfm", "message"), Mentions(emptyList(), false, false)))
                return buildJsonObject {
                    put("id", id)
                    put("channel_id", CHANNEL)
                    parent?.let { put("parent_id", it) }
                    put("user_id", ALICE)
                    put("epoch", 1)
                    put("revision", 0)
                    // Android の表示ストアが復元する行と同じく、暗号文の封筒は JSON 文字列で持つ。
                    put("ciphertext", ciphertext.toString())
                }
            }
            val rootId = "00000000-0000-4000-8000-0000000000d1"
            val root = message(rootId, null, "会話の本文")
            val reply = message("00000000-0000-4000-8000-0000000000d2", rootId, "スレッドの返信")
            val http = HttpClient(MockEngine { error("Unexpected message request: ${it.url}") })
            val lifetime = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            val api = ZooApi(Config("https://zoo.test", "/shapes", ALICE, false), TestPlatform(), http)
            fun openReader() = AndroidMessageEncryption(MutableStateFlow(receiver.store), api, lifetime)
            val reader = openReader()
            try {
                val snapshot = buildJsonObject { put("rows", JsonArray(listOf(root, reply))) }.toString()
                val rows = decodeCachedMessagePage(snapshot).first
                val expected = listOf("会話の本文", "スレッドの返信")
                assertEquals(BackupUploadResult.Done(1), sender.setup.uploadKeyBackup())
                val initial = CompletableDeferred<List<DecryptedBody>>()
                val displayed = async(start = CoroutineStart.UNDISPATCHED) {
                    reader.changes.map {
                        rows.map { reader.decrypt(it) }.also { initial.complete(it) }
                    }.first { results -> results.all { it.body != null } }
                }
                val missing = withTimeout(5_000) { initial.await() }
                assertEquals(List(2) { "e2ee.undecryptable.keyMissing" }, missing.map { it.notice })
                assertTrue(missing.all { it.body == null })
                assertEquals(1, receiver.setup.importKeyBackup(reloadCompletedVersion = true))
                assertEquals(expected, withTimeout(5_000) { displayed.await() }.map { it.body })

                val saved = receiver.stateFile.readBytes()
                val changes = receiver.store.changes.value
                receiver.setup.importKeyBackup(reloadCompletedVersion = true)
                assertTrue(saved.contentEquals(receiver.stateFile.readBytes()))
                assertEquals(changes, receiver.store.changes.value)

                val later = message("00000000-0000-4000-8000-0000000000d3", rootId, "復元後に届く返信")
                assertEquals("復元後に届く返信", reader.decrypt(later).body)
                val reentered = openReader()
                assertEquals(expected, decodeCachedMessagePage(snapshot).first.map { reentered.decrypt(it).body })
                receiver.restart()
                assertIs<E2eeStatus.Unlocked>(receiver.setup.runStartupCheck())
                val reopened = openReader()
                assertEquals(expected, decodeCachedMessagePage(snapshot).first.map { reopened.decrypt(it).body })
                assertEquals(3, server.backupReads)
            } finally {
                lifetime.cancel()
                http.close()
            }
        }
    }

    @Test
    fun backupPageCanBeRetriedAfterSavingFails() = runBlocking<Unit> {
        val sender = Device("sender")
        val start = sender.setup.begin()
        sender.setup.completeSetup(start.session, "t")
        val receiver = Device("receiver")
        receiver.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        start.session.close()
        receiveRoomKey(sender.store)
        sender.setup.uploadKeyBackup()
        val rows = server.backupRows.values.single()

        val path = receiver.stateFile.toPath()
        val backup = path.resolveSibling("state.previous")
        Files.move(path, backup)
        Files.createDirectory(path)
        try {
            assertFailsWith<IOException> { receiver.store.importBackupRows(rows) }
            assertEquals(0, receiver.store.inboundSessionCount)
        } finally {
            Files.delete(path)
            Files.move(backup, path)
        }
        assertEquals(1, receiver.store.importBackupRows(rows))
        receiver.restart()
        assertEquals(1, receiver.store.inboundSessionCount)
    }

    @Test
    fun backupPageArrivingAfterTheLoginClosesDoesNotInstallKeys() = runBlocking<Unit> {
        val sender = Device("sender")
        val start = sender.setup.begin()
        sender.setup.completeSetup(start.session, "t")
        val receiver = Device("receiver")
        receiver.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        start.session.close()
        receiveRoomKey(sender.store)
        sender.setup.uploadKeyBackup()

        server.backupPageOverride = {
            receiver.restart()
            buildJsonObject {
                put("sessions", JsonArray(server.backupRows.values.single()))
                put("next", JsonNull)
            }
        }
        assertFailsWith<IllegalStateException> { receiver.setup.importKeyBackup(reloadCompletedVersion = true) }
        assertEquals(0, receiver.store.inboundSessionCount)
    }

    @Test
    fun malformedBackupPagesStopTheImportWithoutMarkingItDone() = runBlocking<Unit> {
        val first = Device("first")
        val start = first.setup.begin()
        first.setup.completeSetup(start.session, "t")
        start.session.close()
        receiveRoomKey(first.store)
        first.setup.uploadKeyBackup()

        val second = Device("second")
        // 解錠は、取り込みに失敗しても済む（取り込みは次の起動時の確認で続ける）。
        server.backupPageOverride = { buildJsonObject { put("next", JsonNull) } }
        second.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        val bad =
            listOf<(String?) -> JsonObject>(
                { buildJsonObject { put("next", JsonNull) } },
                { buildJsonObject { put("sessions", JsonNull); put("next", JsonNull) } },
                // next の欠落は終端ではない。
                { buildJsonObject { put("sessions", JsonArray(emptyList())) } },
                { buildJsonObject { put("sessions", JsonArray(emptyList())); put("next", JsonPrimitive(1)) } },
                { buildJsonObject { put("sessions", JsonArray(emptyList())); put("next", buildJsonObject {}) } },
                // 同じ位置に戻る循環。
                { buildJsonObject { put("sessions", JsonArray(emptyList())); put("next", JsonPrimitive("loop")) } },
            )
        for (page in bad) {
            server.backupPageOverride = page
            // ロックを持ったまま終わらず、取り込み済みにもならない。
            assertFailsWith<BackupPageException> { second.setup.importKeyBackup() }
            assertEquals(0, second.store.inboundSessionCount)
        }
        // 起動時の確認は、不正なページを通信の失敗として投げず、取り込み済みにもしない。
        server.backupPageOverride = { buildJsonObject { put("sessions", JsonNull); put("next", JsonNull) } }
        assertIs<E2eeStatus.Unlocked>(second.setup.runStartupCheck())
        assertEquals(0, second.store.inboundSessionCount)
        // 正しいページに戻れば、続きから取り込める。
        server.backupPageOverride = null
        assertEquals(1, second.setup.importKeyBackup())
    }

    /** 鍵バックアップのアップロードの証明（#570。Web の `setupController.test.ts`、TUI の `e2ee_setup.rs` と同じ観点）。 */
    @Test
    fun keyBackupUploadsCarryTheProofOfTheCurrentVersion() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        device.setup.completeSetup(start.session, "t")
        start.session.close()

        // 今の版への正しい証明を付けて送る。
        receiveRoomKey(device.store)
        assertEquals(BackupUploadResult.Done(1), device.setup.uploadKeyBackup())
        assertNotNull(server.proofs.single())

        // サーバーの upload key が変わって証明が合わない（403）。その回は送るのをやめ、送信待ちに残す。
        server.uploadKey = JsonPrimitive(BackupProofTestKit.OTHER_UPLOAD_KEY)
        receiveRoomKey(device.store)
        assertEquals(BackupUploadResult.Conflict("E2EE_BACKUP_PROOF_INVALID"), device.setup.uploadKeyBackup())
        assertEquals(1, device.store.pendingBackupCount())
        // 戻れば送る。
        server.uploadKey = JsonPrimitive(BackupProofTestKit.UPLOAD_KEY)
        assertEquals(BackupUploadResult.Done(1), device.setup.uploadKeyBackup())
        assertEquals(0, device.store.pendingBackupCount())

        // `upload_key` が鍵の形でなければ（文字列でない `null`、数値、オブジェクトも）、証明を省かずに送らない。
        for (broken in listOf(JsonPrimitive("not-a-key"), JsonNull, JsonPrimitive(42), JsonObject(emptyMap()))) {
            server.uploadKey = broken
            receiveRoomKey(device.store)
            val sent = server.proofs.size
            assertIs<BackupUploadResult.Rejected>(device.setup.uploadKeyBackup(), broken.toString())
            assertEquals(sent, server.proofs.size, broken.toString())
        }

        // `upload_key` のない版（証明を足す前のサーバー）だけ、ヘッダーを付けずに送る。
        server.uploadKey = null
        assertIs<BackupUploadResult.Done>(device.setup.uploadKeyBackup())
        assertNull(server.proofs.last())
        assertEquals(0, device.store.pendingBackupCount())
    }

    @Test
    fun keyBackupRowsThatDoNotMatchAreDiscarded() = runBlocking<Unit> {
        val first = Device("first")
        val start = first.setup.begin()
        first.setup.completeSetup(start.session, "t")
        start.session.close()
        receiveRoomKey(first.store)
        receiveRoomKey(first.store)
        first.setup.uploadKeyBackup()
        // サーバーが行の session_id を書き換えた。平文と合わないので捨てる。
        val rows = server.backupRows.values.single()
        rows[0] = JsonObject(rows[0] + ("session_id" to JsonPrimitive("AAAA")))

        val second = Device("second")
        second.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        assertEquals(1, second.store.inboundSessionCount)
    }

    @Test
    fun roomKeysFromMyOtherSignedDeviceAreVerified() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        device.setup.completeSetup(start.session, "t")
        start.session.close()
        // 自分の別の端末（自己署名鍵で署名した）。
        val other = DeviceAccount(ALICE, OTHER_DEVICE)
        val unlocked =
            zoo.crypto.ffi.parseSecretStorage(ALICE, server.secretStorage().toString())!!
                .unlockWithRecoveryKey(zoo.crypto.ffi.RecoveryKey.parse(start.recoveryKey))
        val upload = unlocked.crossSigningKey(zoo.crypto.ffi.KeyUsage.SELF_SIGNING)!!.signDevice(other.deviceKeys())
        val signatures =
            JsonArray(
                listOf(
                    buildJsonObject {
                        put("signer_user_id", ALICE)
                        put("signer_key_id", upload.signerKeyId)
                        put("target_user_id", upload.targetUserId)
                        put("target_key_id", upload.targetKeyId)
                        put("signature", upload.signature)
                    }
                )
            )
        assertEquals(1, receiveRoomKey(device.store, other, ALICE, OTHER_DEVICE, signatures).verifiedRoomKeys)
        // 署名がない端末と、他のユーザーの端末は、検証済みにしない（他のユーザーは #361）。
        DeviceAccount(ALICE, THIRD_DEVICE).use { unsigned ->
            assertEquals(0, receiveRoomKey(device.store, unsigned, ALICE, THIRD_DEVICE, signatures).verifiedRoomKeys)
        }
        assertEquals(0, receiveRoomKey(device.store).verifiedRoomKeys)
        // 解錠し直しが要るあいだは、暗号ストアの自分の鍵を使わない。
        device.store.forgetSecretsRevision(1)
        DeviceAccount(ALICE, OTHER_DEVICE).use { again ->
            val second = unlocked.crossSigningKey(zoo.crypto.ffi.KeyUsage.SELF_SIGNING)!!.signDevice(again.deviceKeys())
            val rows = JsonArray(listOf(JsonObject(signatures[0].jsonObject + ("signature" to JsonPrimitive(second.signature)))))
            assertEquals(0, receiveRoomKey(device.store, again, ALICE, OTHER_DEVICE, rows).verifiedRoomKeys)
        }
        other.close()
        unlocked.close()
    }

    @Test
    fun detectedMismatchStopsUsingTheStoredKeys() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        device.setup.completeSetup(start.session, "t")
        start.session.close()
        // 別の端末が SSSS の秘密を書き換えた（失効など）。起動時の確認で、暗号ストアの鍵を使うのをやめる。
        server.revision += 1
        assertEquals(LockReason.MISMATCH, (device.setup.loadStatus() as E2eeStatus.Locked).reason)
        assertNull(device.store.secretsRevision)
        assertNull(device.setup.runStartupCheck().let { (it as? E2eeStatus.Unlocked) })
        // 解錠し直すと、また使う。
        device.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        assertEquals(2L, device.store.secretsRevision)
    }

    @Test
    fun staleStatusResponseDoesNotForgetANewerUnlock() = runBlocking<Unit> {
        val device = Device("a")
        val start = device.setup.begin()
        device.setup.completeSetup(start.session, "t")
        start.session.close()
        // 起動時の確認の応答（revision 1）が届く前に、別の端末が SSSS を書き換え、この端末が解錠し直した。
        server.afterSecretStorage = {
            server.revision += 1
            device.setup.unlock(UnlockMethod.Recovery(start.recoveryKey)).session.close()
        }
        device.setup.loadStatus()
        // 遅れて届いた古い応答で、新しい解錠の記録を消さない。
        assertEquals(2L, device.store.secretsRevision)
        assertIs<E2eeStatus.Unlocked>(device.setup.loadStatus())
    }

    @Test
    fun setupAndUnlockWithPasskey() = runBlocking<Unit> {
        val passkey = FakePasskey()
        val first = Device("first")
        val start = first.setup.begin()
        first.setup.addSetupPasskey(start.session, passkey, "account.zli.works", null)
        first.setup.completeSetup(start.session, "t")
        start.session.close()
        assertEquals(2, server.slots.size)

        val second = Device("second")
        val storage = (second.setup.loadStatus() as E2eeStatus.Locked).storage
        assertEquals(listOf(passkey.credentialId), passkeySlots(ALICE, storage).map { it.credentialId })
        second.setup.unlock(UnlockMethod.Passkey(passkey, "account.zli.works")).session.close()
        assertEquals("account.zli.works", passkey.lastRpId)
        assertIs<E2eeStatus.Unlocked>(second.setup.loadStatus())
        assertEquals(1, server.usedSlots.size)
        assertNotEquals(server.recoverySlotId, server.usedSlots.single())

        // 別のパスキーを選んだら、スロットがない。
        val third = Device("third")
        assertFailsWith<PasskeyException> {
            third.setup.unlock(UnlockMethod.Passkey(FakePasskey(credentialId = "b3RoZXI"), "account.zli.works"))
        }
    }

    /** ほかの端末から、Megolm セッションの鍵を受け取る（鍵バックアップの送信待ちが 1 件増える）。 */
    private fun receiveRoomKey(store: CryptoStore): ToDeviceResult =
        DeviceAccount(BOB, BOB_DEVICE).use { bob -> receiveRoomKey(store, bob, BOB, BOB_DEVICE) }

    private fun receiveRoomKey(
        store: CryptoStore,
        bob: DeviceAccount,
        sender: String,
        senderDevice: String,
        signatures: JsonArray = JsonArray(emptyList()),
    ): ToDeviceResult {
        run {
            OlmSessionStore().use { sessions ->
                val upload = store.prepareKeyUpload(0, false)
                val target =
                    verifyDeviceKeys(store.deviceKeys(), ALICE, store.deviceId)
                val oneTimeKey = upload!!.oneTimeKeys.values.first()
                store.markKeysPublished()
                val sessionId = bob.createOutboundOlmSession(sessions, target, oneTimeKey.toString())
                val content = bob.encryptRoomKey(sessions, sessionId, target, OutboundSession(CHANNEL, 1uL, 0uL))
                val deviceKeys = buildJsonObject {
                    put(sender, buildJsonObject { put(senderDevice, Json.parseToJsonElement(bob.deviceKeys())) })
                }
                val result =
                    store.processToDevice(
                        listOf(ToDeviceRow(java.util.UUID.randomUUID().toString(), sender, "m.room.encrypted", Json.parseToJsonElement(content))),
                        deviceKeys,
                        signatures,
                    )
                assertEquals(1, result.roomKeys)
                return result
            }
        }
    }

    /** PRF を返す仮の認証器（credential ID ごとに決まった出力）。 */
    private class FakePasskey(val credentialId: String = "Y3JlZGVudGlhbA") : PasskeyClient {
        var lastRpId: String? = null
        private val outputs = mutableMapOf<String, ByteArray>()

        private fun output(salt: ByteArray) =
            java.security.MessageDigest.getInstance("SHA-256").digest(credentialId.encodeToByteArray() + salt)

        override suspend fun prfForNewSlot(rpId: String, prfSalt: ByteArray): PrfResult {
            lastRpId = rpId
            return PrfResult(credentialId, output(prfSalt))
        }

        override suspend fun prfForUnlock(rpId: String, slots: List<PasskeySlot>): PrfResult {
            lastRpId = rpId
            val slot =
                slots.firstOrNull { it.credentialId == credentialId }
                    ?: return PrfResult(credentialId, ByteArray(32))
            return PrfResult(credentialId, output(slot.prfSalt))
        }
    }

    private companion object {
        const val ALICE = CryptoStoreTest.ALICE
        const val BOB = CryptoStoreTest.BOB
        const val BOB_DEVICE = CryptoStoreTest.BOB_DEVICE
        const val CHANNEL = CryptoStoreTest.CHANNEL
        const val OTHER_DEVICE = "00000000-0000-4000-8000-0000000000a2"
        const val THIRD_DEVICE = "00000000-0000-4000-8000-0000000000a3"
    }
}

/** 初回設定と解錠の API を模した、状態を持つサーバー（docs/e2ee.md の API の要点だけ）。 */
internal class FakeSetupServer(private val userId: String) : E2eeSetupApi {
    var defaultKeyId: String? = null
    var revision = 0L
    var storageKey: JsonElement = JsonNull
    var secrets: JsonObject = JsonObject(emptyMap())
    val slots = mutableListOf<JsonObject>()
    val keys = mutableMapOf<String, JsonElement>()
    val signatures = mutableListOf<JsonObject>()
    val versions = mutableListOf<JsonObject>()
    val reauthHeaders = mutableListOf<String>()
    val usedSlots = mutableListOf<String>()
    val backupUploads = mutableListOf<Int>()
    val failNext = mutableSetOf<String>()
    val loseResponse = mutableSetOf<String>()
    var backupConflict: String? = null

    /** 鍵バックアップの行（版ごと。`GET /api/e2ee/key_backup/keys` で返す）。 */
    val backupRows = mutableMapOf<String, MutableList<JsonObject>>()
    /** `GET /api/e2ee/key_backup/keys` の 1 ページの行の数と、読んだ回数。 */
    var backupPageSize = 1000
    var backupReads = 0

    /**
     * 今の版の `upload_key`（`GET /api/e2ee/key_backup/versions/current` に入れる値）。`null` ならフィールドを
     * 入れない（証明を足す前のサーバー）。値は文字列とは限らない（壊れた応答を試す）。
     */
    var uploadKey: JsonElement? = JsonPrimitive(BackupProofTestKit.UPLOAD_KEY)
    /** 受け取った `X-Zoo-Backup-Proof`（ヘッダーがなければ `null`）。 */
    val proofs = mutableListOf<String?>()

    /** 置くと、鍵バックアップの送信がこれを待つ（送信が長引いた場合）。 */
    var holdBackup: kotlinx.coroutines.CompletableDeferred<Unit>? = null

    val recoverySlotId: String?
        get() = slots.firstOrNull { it["kind"]?.jsonPrimitive?.content == "recovery" }?.get("id")?.jsonPrimitive?.content

    fun reset() {
        defaultKeyId = null
        revision = 0
        slots.clear()
        keys.clear()
        signatures.clear()
        versions.clear()
        failNext.clear()
    }

    private fun fail(op: String) {
        if (failNext.remove(op)) throw IOException("通信に失敗しました（$op）")
    }

    private fun requireReauth(reauth: String?) {
        if (reauth == null) throw ApiException(403, code("E2EE_REAUTH_REQUIRED"))
        reauthHeaders += reauth
    }

    private fun code(code: String) = buildJsonObject { put("code", code) }

    private fun checkDefaultKey(body: JsonObject) {
        val expected = body["expected_default_key_id"] ?: return
        if (expected.jsonPrimitive.content != defaultKeyId) throw ApiException(409, code("E2EE_SSSS_CONFLICT"))
    }

    /** 置くと、`GET /api/e2ee/secret_storage` の応答を作ったあと、返す前に 1 回だけ呼ぶ（応答が遅れて届く場合）。 */
    var afterSecretStorage: (suspend () -> Unit)? = null

    override suspend fun secretStorage(): JsonObject {
        val response = secretStorageNow()
        afterSecretStorage?.let { hook ->
            afterSecretStorage = null
            hook()
        }
        return response
    }

    private fun secretStorageNow(): JsonObject = buildJsonObject {
        put("default_key_id", defaultKeyId?.let(::JsonPrimitive) ?: JsonNull)
        if (defaultKeyId != null) {
            put("keys", buildJsonObject { put(defaultKeyId!!, storageKey) })
            put("secrets", secrets)
            put("secrets_revision", revision)
        } else {
            put("keys", JsonObject(emptyMap()))
            put("secrets", JsonObject(emptyMap()))
            put("secrets_revision", JsonNull)
        }
        put("slots", JsonArray(slots))
    }

    override suspend fun createSecretStorageKey(body: JsonObject, reauth: String?): Long? {
        requireReauth(reauth)
        fail("secret_storage")
        val keyId = body["key_id"]!!.jsonPrimitive.content
        if (defaultKeyId != null) throw ApiException(409, code("E2EE_SSSS_CONFLICT"))
        defaultKeyId = keyId
        storageKey = body["key"]!!
        secrets =
            JsonObject(
                body["secrets"]!!.jsonObject.mapValues { (_, secret) ->
                    JsonObject(secret.jsonObject + ("key_id" to JsonPrimitive(keyId)))
                }
            )
        slots += body["slots"]!!.jsonArray.map { it.jsonObject }
        revision += 1
        if (loseResponse.remove("secret_storage")) throw IOException("応答をなくしました")
        return revision
    }

    override suspend fun addKeySlot(slot: JsonObject, reauth: String?) {
        if (slots.none { it["id"] == slot["id"] }) slots += slot
    }

    override suspend fun markKeySlotUsed(slotId: String) {
        usedSlots += slotId
    }

    fun keysQuery(): JsonObject = buildJsonObject {
        put("device_keys", JsonObject(emptyMap()))
        for ((field, target) in listOf(
            "master_key" to "master_keys",
            "self_signing_key" to "self_signing_keys",
            "user_signing_key" to "user_signing_keys",
        )) {
            put(target, buildJsonObject { keys[field]?.let { put(userId, it) } })
        }
        put("signatures", JsonArray(signatures))
    }

    var keyQueries = 0
    var onQuery: () -> Unit = {}
    override suspend fun queryOwnKeys(userId: String): JsonObject {
        keyQueries++
        onQuery()
        return keysQuery()
    }

    fun versionsJson() = buildJsonObject { put("versions", JsonArray(versions)) }

    override suspend fun backupVersions() = versionsJson()

    override suspend fun currentBackupVersion(): JsonObject? =
        versions.lastOrNull()?.let { version -> uploadKey?.let { JsonObject(version + ("upload_key" to it)) } ?: version }

    override suspend fun uploadCrossSigningKeys(body: JsonObject, reauth: String?) {
        requireReauth(reauth)
        checkDefaultKey(body)
        fail("cross_signing")
        for (field in listOf("master_key", "self_signing_key", "user_signing_key")) {
            body[field]?.let { keys[field] = it }
        }
    }

    override suspend fun uploadSignatures(signatures: JsonArray) {
        fail("signatures")
        for (upload in signatures.map { it.jsonObject }) {
            this.signatures +=
                buildJsonObject {
                    put("signer_user_id", userId)
                    put("signer_key_id", upload["signer_key_id"]!!)
                    put("target_user_id", upload["target_user_id"]!!)
                    put("target_key_id", upload["target_key_id"]!!)
                    put("signature", upload["signature"]!!)
                }
        }
    }

    fun addVersion(body: JsonObject) {
        versions +=
            buildJsonObject {
                put("version", (versions.size + 1).toString())
                put("algorithm", body["algorithm"]!!)
                put("auth_data", body["auth_data"]!!)
                put("deleted", false)
            }
    }

    override suspend fun createBackupVersion(body: JsonObject, reauth: String?) {
        checkDefaultKey(body)
        fail("versions")
        addVersion(body)
    }

    override suspend fun uploadBackupKeys(version: String, secretsRevision: Long, body: JsonObject, proof: String?) {
        holdBackup?.await()
        fail("backup_keys")
        backupConflict?.let { throw ApiException(409, code(it)) }
        check(version == versions.last()["version"]!!.jsonPrimitive.content)
        check(secretsRevision == revision)
        proofs += proof
        // 証明は、サーバーの今の upload key（0x22）で確かめる。`upload_key` を返さない版には、証明を付けない。
        val key = (uploadKey as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (key == null) check(proof == null) { "upload_key のない版に証明が付いています" }
        else {
            val backupKey = versions.last()["auth_data"]!!.jsonObject["public_key"]!!.jsonPrimitive.content
            if (proof != BackupProofTestKit.expectedProof(backupKey, userId, version)) {
                throw ApiException(403, code("E2EE_BACKUP_PROOF_INVALID"))
            }
        }
        val sessions = body["sessions"]!!.jsonArray.map { it.jsonObject }
        backupUploads += sessions.size
        val rows = backupRows.getOrPut(version) { mutableListOf() }
        for (session in sessions) {
            rows.removeAll { row -> listOf("channel_id", "sender_key", "session_id").all { row[it] == session[it] } }
            rows += session
        }
    }

    /** 鍵バックアップのページを差し替える（不正なページのテスト用）。 */
    var backupPageOverride: ((String?) -> JsonObject)? = null

    override suspend fun backupKeys(version: String, after: String?): JsonObject {
        backupReads += 1
        backupPageOverride?.let { return it(after) }
        val rows = backupRows[version].orEmpty()
        val start = after?.toInt() ?: 0
        val end = minOf(start + backupPageSize, rows.size)
        return buildJsonObject {
            put("sessions", JsonArray(rows.subList(start, end)))
            put("next", if (end < rows.size) JsonPrimitive(end.toString()) else JsonNull)
        }
    }
}
