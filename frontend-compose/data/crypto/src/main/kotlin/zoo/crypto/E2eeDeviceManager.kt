package zoo.crypto

import electric4k.Shape
import electric4k.ShapeClient
import electric4k.ShapeStream
import electric4k.ShapeStreamOptions
import io.ktor.client.HttpClient
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import io.ktor.http.encodeURLParameter
import io.ktor.http.encodeURLPathPart
import zoo.ApiException
import zoo.Config
import zoo.Platform
import zoo.endpoint
import zoo.json
import zoo.crypto.ffi.backupProofHeader
import zoo.RequestApi

/** 端末の登録と to-device に使う E2EE の API（docs/e2ee.md の「API」）。 */
interface E2eeApi {
    /** `POST /api/e2ee/devices`。応答の `one_time_key_counts` と `unused_fallback_key_types` を使う。 */
    suspend fun registerDevice(body: JsonObject): JsonObject

    /** `POST /api/e2ee/keys/upload`。鍵が空なら、今の数を読むだけになる。 */
    suspend fun uploadKeys(deviceId: String, oneTimeKeys: JsonObject, fallbackKeys: JsonObject): JsonObject

    /** `POST /api/e2ee/keys/query` の `device_keys` と `signatures`。 */
    suspend fun queryKeys(userIds: List<String>): KeysQuery

    /** `POST /api/e2ee/to_device/ack`。 */
    suspend fun ackToDevice(deviceId: String, ids: List<String>)

    /** `DELETE /api/e2ee/devices/{device_id}`。 */
    suspend fun deleteDevice(deviceId: String)

    /** `GET /api/e2ee/devices`（自分の、削除されていない端末の一覧）の `device_id`。 */
    suspend fun listDeviceIds(): List<String>
}

/** `POST /api/e2ee/keys/query` の応答のうち、to-device の処理に使うもの。 */
class KeysQuery(
    /** ユーザーごと、端末ごとの端末鍵。 */
    val deviceKeys: JsonObject,
    /** `e2ee_key_signatures` の行（自己署名鍵による端末鍵への署名を探す。受信時の検証の手順 4）。 */
    val signatures: JsonArray = JsonArray(emptyList()),
    val raw: JsonObject? = null,
)

/** E2EE の API が期限までに答えなかった。通信の失敗と同じく、間隔をあけて試し直す。 */
class E2eeRequestTimeoutException(cause: Throwable) : java.io.IOException("E2EE の API が時間内に答えませんでした", cause)

/**
 * 要求ごとの期限。`withTimeout` の [TimeoutCancellationException] は [CancellationException] なので、
 * そのままでは呼び出し側の取り消しと区別できない。通信の失敗（[E2eeRequestTimeoutException]）にして返す。
 */
suspend fun <T> withRequestTimeout(timeout: Duration, block: suspend () -> T): T =
    try {
        withTimeout(timeout) { block() }
    } catch (failure: TimeoutCancellationException) {
        throw E2eeRequestTimeoutException(failure)
    }

/**
 * [RequestApi] で呼ぶ [E2eeApi]、[E2eeSetupApi]、[E2eeRevocationApi]、[SasApi]。E2EE の API には 30 秒の期限を付ける
 * （TUI と同じ）。
 */
class ZooE2eeApi(private val api: RequestApi) : E2eeApi, E2eeRevocationApi, SasApi {
    private suspend fun call(
        path: String,
        method: String,
        body: JsonElement? = null,
        reauth: String? = null,
    ): JsonElement =
        withRequestTimeout(TIMEOUT) {
            api.request(path, method, body, reauth?.let { mapOf(REAUTH_HEADER to it) }.orEmpty())
        }

    private fun obj(response: JsonElement): JsonObject = response as? JsonObject ?: JsonObject(emptyMap())

    override suspend fun secretStorage() = obj(call("/api/e2ee/secret_storage", "GET"))

    override suspend fun createSecretStorageKey(body: JsonObject, reauth: String?): Long? =
        (data(call("/api/e2ee/secret_storage/keys", "POST", body, reauth))["secrets_revision"] as? JsonPrimitive)
            ?.longOrNull

    override suspend fun addKeySlot(slot: JsonObject, reauth: String?) {
        // サーバーは `label: null` を受け付けないので、ないときは送らない。
        val body = if (slot["label"] == JsonNull) JsonObject(slot - "label") else slot
        call("/api/e2ee/secret_storage/slots", "POST", body, reauth)
    }

    override suspend fun markKeySlotUsed(slotId: String) {
        try {
            call("/api/e2ee/secret_storage/slots/${slotId.encodeURLPathPart()}/used", "POST", JsonObject(emptyMap()))
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            // 表示用の記録なので、失敗しても解錠は止めない。
        }
    }

    override suspend fun queryOwnKeys(userId: String) =
        obj(call("/api/e2ee/keys/query", "POST", buildJsonObject { put("user_ids", JsonArray(listOf(JsonPrimitive(userId)))) }))

    override suspend fun backupVersions() = obj(call("/api/e2ee/key_backup/versions", "GET"))

    override suspend fun currentBackupVersion(): JsonObject? =
        try {
            obj(call("/api/e2ee/key_backup/versions/current", "GET"))
        } catch (failure: ApiException) {
            if (failure.status == 404) null else throw failure
        }

    override suspend fun uploadCrossSigningKeys(body: JsonObject, reauth: String?) {
        call("/api/e2ee/cross_signing/keys", "POST", body, reauth)
    }

    override suspend fun uploadSignatures(signatures: JsonArray) {
        call("/api/e2ee/cross_signing/signatures", "POST", buildJsonObject { put("signatures", signatures) })
    }

    override suspend fun createBackupVersion(body: JsonObject, reauth: String?) {
        call("/api/e2ee/key_backup/versions", "POST", body, reauth)
    }

    override suspend fun backupKeys(version: String, after: String?): JsonObject =
        obj(
            call(
                "/api/e2ee/key_backup/keys?version=${version.encodeURLParameter()}" +
                    (after?.let { "&after=${it.encodeURLParameter()}" } ?: ""),
                "GET",
            )
        )

    override suspend fun uploadBackupKeys(version: String, secretsRevision: Long, body: JsonObject, proof: String?) {
        withRequestTimeout(TIMEOUT) {
            api.request(
                "/api/e2ee/key_backup/keys?version=${version.encodeURLParameter()}&secrets_revision=$secretsRevision",
                "POST",
                body,
                proof?.let { mapOf(backupProofHeader() to it) }.orEmpty(),
            )
        }
    }

    /** 書き込みの応答は `{"data": ...}` の封筒に入っている。 */
    private fun data(response: JsonElement): JsonObject =
        ((response as? JsonObject)?.get("data") ?: response) as? JsonObject ?: JsonObject(emptyMap())

    override suspend fun registerDevice(body: JsonObject) = data(call("/api/e2ee/devices", "POST", body))

    override suspend fun uploadKeys(deviceId: String, oneTimeKeys: JsonObject, fallbackKeys: JsonObject) =
        data(
            call(
                "/api/e2ee/keys/upload",
                "POST",
                buildJsonObject {
                    put("device_id", deviceId)
                    put("one_time_keys", oneTimeKeys)
                    put("fallback_keys", fallbackKeys)
                },
            )
        )

    override suspend fun queryKeys(userIds: List<String>): KeysQuery {
        // サーバーの上限は 100 人。TUI と同じく 50 人ずつにする。
        val merged = mutableMapOf<String, JsonElement>()
        val signatures = mutableListOf<JsonElement>()
        val snapshot = mutableMapOf<String, JsonElement>()
        for (chunk in userIds.chunked(50)) {
            val response =
                call("/api/e2ee/keys/query", "POST", buildJsonObject { put("user_ids", JsonArray(chunk.map(::JsonPrimitive))) })
            for (field in listOf("master_keys", "self_signing_keys", "user_signing_keys", "tofu_pins")) {
                val previous = snapshot[field] as? JsonObject ?: JsonObject(emptyMap())
                snapshot[field] = JsonObject(previous + ((response as? JsonObject)?.get(field) as? JsonObject).orEmpty())
            }
            ((response as? JsonObject)?.get("device_keys") as? JsonObject)?.let(merged::putAll)
            ((response as? JsonObject)?.get("signatures") as? JsonArray)?.let(signatures::addAll)
        }
        snapshot["device_keys"] = JsonObject(merged)
        snapshot["signatures"] = JsonArray(signatures)
        snapshot["user_ids"] = JsonArray(userIds.distinct().map(::JsonPrimitive))
        return KeysQuery(JsonObject(merged), JsonArray(signatures), JsonObject(snapshot))
    }

    override suspend fun claimKeys(oneTimeKeys: JsonObject): JsonObject {
        // サーバーの上限に合わせ、1000 台ずつ払い出す（Web の `claimKeys`）。
        val entries = oneTimeKeys.entries.flatMap { (user, devices) ->
            (devices as? JsonObject).orEmpty().keys.map { user to it }
        }
        val claimed = mutableMapOf<String, MutableMap<String, JsonElement>>()
        for (chunk in entries.chunked(1000)) {
            val body = buildJsonObject {
                chunk.groupBy({ it.first }, { it.second }).forEach { (user, devices) ->
                    put(user, buildJsonObject { devices.forEach { put(it, "signed_curve25519") } })
                }
            }
            val response = data(call("/api/e2ee/keys/claim", "POST", buildJsonObject { put("one_time_keys", body) }))
            (response["one_time_keys"] as? JsonObject).orEmpty().forEach { (user, devices) ->
                claimed.getOrPut(user) { mutableMapOf() }.putAll((devices as? JsonObject).orEmpty())
            }
        }
        return JsonObject(claimed.mapValues { JsonObject(it.value) })
    }

    override suspend fun sendToDevice(deviceId: String, messages: JsonObject): List<Pair<String, String>> {
        // 100 端末ずつ、リクエストごとに別の `txn_id` で送る（Web の `sendToDevice`）。
        val entries = messages.entries.flatMap { (user, devices) ->
            (devices as? JsonObject).orEmpty().entries.map { (device, content) -> Triple(user, device, content) }
        }
        val undelivered = mutableListOf<Pair<String, String>>()
        for (chunk in entries.chunked(TO_DEVICE_BATCH)) {
            val batch = buildJsonObject {
                chunk.groupBy { it.first }.forEach { (user, targets) ->
                    put(user, buildJsonObject { targets.forEach { put(it.second, it.third) } })
                }
            }
            undelivered += postToDevice(deviceId, java.util.UUID.randomUUID().toString(), batch)
        }
        return undelivered
    }

    override suspend fun sendToDevice(deviceId: String, txnId: String, messages: JsonObject): List<Pair<String, String>> {
        val count = messages.values.sumOf { (it as? JsonObject)?.size ?: 0 }
        require(count <= TO_DEVICE_BATCH) { "1 回の送信の宛先は $TO_DEVICE_BATCH 端末までです" }
        return postToDevice(deviceId, txnId, messages)
    }

    /** `POST /api/e2ee/to_device` を 1 回送り、`undelivered` の宛先を返す。 */
    private suspend fun postToDevice(deviceId: String, txnId: String, batch: JsonObject): List<Pair<String, String>> {
        val response =
            data(
                call(
                    "/api/e2ee/to_device",
                    "POST",
                    buildJsonObject {
                        put("device_id", deviceId)
                        put("txn_id", txnId)
                        put("type", "m.room.encrypted")
                        put("messages", batch)
                    },
                )
            )
        return (response["undelivered"] as? JsonArray).orEmpty().mapNotNull { target ->
            val row = target as? JsonObject ?: return@mapNotNull null
            val user = (row["user_id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val device = (row["device_id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            user to device
        }
    }

    override suspend fun uploadPins(pins: JsonArray, replace: Boolean, reauth: String?) {
        for (chunk in pins.chunked(UPLOAD_BATCH)) {
            call(
                "/api/e2ee/tofu_pins",
                "POST",
                buildJsonObject {
                    put("pins", JsonArray(chunk))
                    put("replace", replace)
                },
                reauth,
            )
        }
    }

    override suspend fun uploadSignaturesWithReauth(signatures: JsonArray, reauth: String?) {
        for (chunk in signatures.chunked(UPLOAD_BATCH)) {
            call("/api/e2ee/cross_signing/signatures", "POST", buildJsonObject { put("signatures", JsonArray(chunk)) }, reauth)
        }
    }

    override suspend fun ackToDevice(deviceId: String, ids: List<String>) {
        for (chunk in ids.chunked(1000)) {
            call(
                "/api/e2ee/to_device/ack",
                "POST",
                buildJsonObject {
                    put("device_id", deviceId)
                    put("ids", JsonArray(chunk.map(::JsonPrimitive)))
                },
            )
        }
    }

    override suspend fun deleteDevice(deviceId: String) {
        call("/api/e2ee/devices/$deviceId", "DELETE")
    }

    override suspend fun listDevices(): JsonArray = call("/api/e2ee/devices", "GET") as? JsonArray ?: error("端末の一覧を読めません")

    override suspend fun tofuPins(after: String?): JsonObject =
        obj(call("/api/e2ee/tofu_pins" + (after?.let { "?after=${it.encodeURLParameter()}" } ?: ""), "GET"))

    override suspend fun putSecrets(body: JsonObject, reauth: String?): Long? =
        (data(call("/api/e2ee/secret_storage/secrets", "POST", body, reauth))["secrets_revision"] as? JsonPrimitive)
            ?.longOrNull

    override suspend fun createBackupVersionNumber(body: JsonObject, reauth: String?): String? =
        (data(call("/api/e2ee/key_backup/versions", "POST", body, reauth))["version"] as? JsonPrimitive)
            ?.takeIf { it.isString }?.content

    override suspend fun backupVersion(version: String): JsonObject? =
        try {
            obj(call("/api/e2ee/key_backup/versions/${version.encodeURLPathPart()}", "GET"))
        } catch (failure: ApiException) {
            if (failure.status == 404) null else throw failure
        }

    override suspend fun deleteBackupVersion(version: String, reauth: String?) {
        try {
            call("/api/e2ee/key_backup/versions/${version.encodeURLPathPart()}", "DELETE", reauth = reauth)
        } catch (failure: ApiException) {
            if (failure.status != 404) throw failure
        }
    }

    override suspend fun listDeviceIds(): List<String> {
        val devices = call("/api/e2ee/devices", "GET") as? JsonArray ?: error("端末の一覧を読めません")
        return devices.map { device ->
            ((device as? JsonObject)?.get("device_id") as? JsonPrimitive)?.contentOrNull ?: error("端末の一覧を読めません")
        }
    }

    companion object {
        private val TIMEOUT = 30.seconds

        /** ピンと署名を一度に書き込む数（Web の `UPLOAD_BATCH`）。 */
        private const val UPLOAD_BATCH = 100

        /** 直前の再認証の ID トークンを入れるヘッダー。 */
        const val REAUTH_HEADER = "X-Zoo-Reauth"
    }
}

/**
 * 自分の端末あての to-device メッセージの Shape（`/api/shapes/e2ee_to_device?device_id=`）を、
 * 残っている行の一覧（ID の昇順）の流れにする。サーバーは ack で行を消すので、Shape には未処理の
 * メッセージだけが残る。永続化はしない（処理済みの印は暗号ストアに置く）。
 */
fun toDeviceShape(
    config: Config,
    platform: Platform,
    http: HttpClient,
    deviceId: String,
    reconnects: StateFlow<Long>? = null,
): Flow<List<ToDeviceRow>> =
    callbackFlow {
        val initialReconnect = reconnects?.value
        val client =
            ShapeClient(
                endpoint(config.apiBaseUrl, "${config.shapeProxyPath}/e2ee_to_device"),
                httpClient = http,
                headers = { platform.headers() },
                queryParams = { mapOf("device_id" to deviceId) },
            )
        val stream = ShapeStream(client, scope = this, options = ShapeStreamOptions(liveSse = true))
        val shape = Shape(stream)
        fun emit(rows: List<JsonObject>) {
            trySend(rows.map(::toDeviceRow).sortedWith(compareBy<ToDeviceRow> { it.id.length }.thenBy { it.id }))
        }
        val unsubscribeErrors = stream.subscribe({}, { failure -> close(failure) })
        val unsubscribe = shape.subscribe { change -> if (shape.isUpToDate) emit(change.rows) }
        launch {
            emit(shape.awaitRows())
            shape.error?.let { close(it) }
        }
        launch {
            reconnects?.filter { it != initialReconnect }?.collectLatest {
                try {
                    stream.forceDisconnectAndRefresh()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    close(failure)
                }
            }
        }
        awaitClose {
            unsubscribe()
            unsubscribeErrors()
            shape.close()
            stream.close()
        }
    }.conflate()

/**
 * Shape の行を読む。Shape は bigint の列を文字列で配り、jsonb の列は JSON か文字列で届くので、
 * `content` は文字列なら JSON として読み直す（読めなければ `null` にして、復号できないメッセージとして捨てる）。
 */
fun toDeviceRow(row: JsonObject): ToDeviceRow {
    fun text(column: String) =
        when (val value = row[column]) {
            null, JsonNull -> ""
            is JsonPrimitive -> value.contentOrNull ?: value.toString()
            else -> value.toString()
        }
    val content =
        when (val value = row["content"]) {
            null -> JsonNull
            is JsonPrimitive ->
                if (value.isString) {
                    try {
                        json.parseToJsonElement(value.content)
                    } catch (_: Exception) {
                        JsonNull
                    }
                } else value
            else -> value
        }
    return ToDeviceRow(text("id"), text("sender_user_id"), text("type"), content)
}

/**
 * ログイン後の端末の登録と、鍵の補充、to-device の処理（#359。React の `deviceManager.ts`、TUI の
 * `e2ee/manager.rs` と同じ流れ）。
 *
 * 1. 暗号ストアを開く。端末がなければ作る。
 * 2. 登録していなければ `POST /api/e2ee/devices` で登録する（応答をなくしても同じ鍵で送り直す）。
 * 3. サーバーのワンタイム鍵が最大数に足りなければ作って送る。フォールバック鍵が使われたら作り直す。
 * 4. to-device の Shape を購読し、処理したメッセージを ack で消す。Olm セッションを新しく作った
 *    （ワンタイム鍵を使われた）ら、3 をもう一度行う。
 *
 * 失敗は表示せず、暗号ストアを閉じてから、間隔をのばしながら（5 秒から 5 分まで）初めからやり直す
 * （開き直すので、保存より先に進んだメモリーの状態を使い続けない）。
 *
 * 端末が別の端末から削除されたとき（docs/e2ee.md の「端末が削除されていたとき」）：登録の 409 `E2EE_DEVICE_EXISTS`、
 * 鍵のアップロードや ack の 404 `E2EE_DEVICE_NOT_FOUND` を候補にし、`GET /api/e2ee/devices` の一覧に今の端末が
 * ないと確かめられたときだけ、暗号ストアを消さずに端末だけを作り直して（[CryptoStore.replaceDevice]）、新しい
 * 端末として登録する。`code` のない 404 / 409、一覧に今の端末がある、一覧を取れないときは、ふつうの失敗として
 * 試し直す。
 */
class E2eeDeviceManager(
    private val api: E2eeApi,
    private val server: String,
    private val userId: String,
    private val displayName: String,
    private val files: CryptoStoreFiles,
    private val pending: PendingDeviceDeletions,
    private val toDevice: (deviceId: String) -> Flow<List<ToDeviceRow>>,
    scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val firstRetryDelay: Duration = 5.seconds,
    private val maxRetryDelay: Duration = 5.minutes,
    /** ログアウトで、登録の要求の結果と、端末の削除 API を待つ時間。 */
    private val settleTimeout: Duration = 5.seconds,
    /** 失敗の通知（ログに出す）。秘密は入らない。 */
    private val onError: (Throwable) -> Unit = {},
    /**
     * 初回設定と解錠の API（#360）。渡すと、端末の登録のあとに起動時の確認（署名し直し）と鍵バックアップへの
     * 送信を行い、to-device で Megolm セッションの鍵を受け取るたびに鍵バックアップへ送る（解錠済みの端末だけ）。
     */
    setupApi: E2eeSetupApi? = null,
    /**
     * 他のユーザーの検証（#368）の API。渡すと [sas] を作り、to-device で届いた検証のメッセージ
     * （`m.key.verification.*`）をそこへ渡す。
     */
    sasApi: SasApi? = null,
) : AccountEncryption {
    private val background = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]))
    private val control = Mutex()
    private var loop: Job? = null

    /** 処理に使っている暗号ストア。処理のコルーチン（[loop]）だけが触り、止まるときに閉じる。 */
    @Volatile
    private var store: CryptoStore? = null

    /** 登録を終えて使える暗号ストア（初回設定と解錠の画面と共有する）。止まるときに `null` に戻す。 */
    private val ready = MutableStateFlow<CryptoStore?>(null)

    /** 登録を終えた暗号ストアがあるか（画面の表示に使う）。 */
    override val readyStore: StateFlow<CryptoStore?> get() = ready

    /** 初回設定と解錠（#360）。[readyStore] を待って使う。 */
    override val setup: E2eeSetup? =
        setupApi?.let { api -> E2eeSetup(api, userId, store = { ready.filterNotNull().first() }, io = io) }

    override val directory: DeviceDirectory? = (setupApi as? E2eeRevocationApi)?.let { api ->
        DeviceListReads(background, io, ready, checkNotNull(setup), api::listDevices)
    }

    /**
     * 失効の手順（#362）。初回設定と解錠の API が失効の API（[E2eeRevocationApi]）も持つときに作る。
     * [readyStore] の暗号ストアを使う。
     */
    override val revocation: E2eeRevocation? =
        (setupApi as? E2eeRevocationApi)?.let { api ->
            E2eeRevocation(api, userId, store = { ready.filterNotNull().first() }, io = io)
        }

    /**
     * 他のユーザーの絵文字 SAS 検証と QR コードによる検証（#368）。画面は [SasController.entries] を見る。
     * [readyStore] の暗号ストアを使い、検証はメモリーにだけ置く（アプリを開き直したら続けられない）。
     */
    override val sas: SasController? = sasApi?.let { api -> SasController(api, ready, background, io) }

    /** ログアウトのために開いた暗号ストア。 */
    @Volatile
    private var logoutStore: CryptoStore? = null

    /** 最後に開いた端末。暗号ストアを開けなくても、ログアウトで消すのに使う。 */
    @Volatile
    override var currentDeviceId: String? = null
        private set

    /**
     * 結果がまだ分からない登録の要求。処理を止めても中止しない（中止しても、サーバーが受け取って
     * いれば端末はできる）。ログアウトはこの結果を待ってから端末を消す。
     */
    @Volatile
    private var registration: Deferred<JsonObject>? = null

    /** 登録の要求が成功したと分かった端末（ログアウトで、404 を消えたものとしてよいか決める）。 */
    private val confirmedRegistrations: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /**
     * この manager がすでに 404 を数えた端末。[runOnce] は失敗のたびにやり直すので、ログインごとに
     * 1 回だけ数える（同じログインの試し直しで上限に達して、削除待ちを早く外さないため）。
     */
    private val countedNotFound: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /** 保存鍵を失って作り直した前の端末（ログアウトでも消す）。 */
    private val replacedDevices = mutableListOf<PendingDeviceDeletion>()

    /** 処理を始める。動いていれば何もしない。 */
    fun start() {
        if (loop?.isActive == true) return
        loop = background.launch { runLoop() }
    }

    /** 処理を止めて、暗号ストアを閉じる（画面を閉じたとき）。 */
    fun stop() {
        background.coroutineContext[Job]?.cancel()
        logoutStore?.close()
        logoutStore = null
    }

    private suspend fun runLoop() {
        var backoff = firstRetryDelay
        while (true) {
            var connected = false
            try {
                runOnce { connected = true }
            } catch (failure: CancellationException) {
                // この処理が取り消されたのなら止める。内側の期限切れなど、取り消されていないのに
                // 届いたものは、ほかの失敗と同じく間隔をあけて試し直す。
                currentCoroutineContext().ensureActive()
                onError(failure)
            } catch (failure: Exception) {
                onError(failure)
            } finally {
                ready.value = null
                store?.close()
                store = null
            }
            // 登録と補充を終えて Shape を受け取れていたら、そのあとの切断は連続した失敗ではないので、
            // 最初の間隔から数え直す。続けて失敗したら倍にする。
            val wait = if (connected) firstRetryDelay else backoff
            backoff = minOf(wait * 2, maxRetryDelay)
            delay(wait)
        }
    }

    private suspend fun open(): CryptoStore {
        // 開いたものは、取り消されても閉じられるよう、開いたその場で覚える。
        val opened =
            withContext(io) {
                CryptoStore.open(files, userId) { replaced, registered ->
                    // 記録できなければ開かない（前の端末の ID を失わないため）。
                    pending.add(entry(replaced, unconfirmed = !registered))
                }!!.also { store = it.store }
            }
        currentDeviceId = opened.store.deviceId
        opened.replacedDeviceId?.let { replaced ->
            deleteDeviceOrRemember(rememberedEntry(replaced) ?: entry(replaced, unconfirmed = true))
        }
        return opened.store
    }

    private suspend fun runOnce(connected: () -> Unit) {
        retryPendingDeletions()
        var store = open()
        var replaced = false
        while (true) {
            try {
                serve(store, connected)
            } catch (candidate: DeviceGoneCandidate) {
                ready.value = null
                // 作り直した端末がすぐにまた候補になったら、間隔をあけて試し直す（同じ回で作り直し続けない）。
                if (replaced) throw candidate.failure
                // 誤った応答や一時的な失敗で暗号ストアの記録を失わないよう、一覧で確かめ直す。
                if (!confirmDeviceGone(candidate.deviceId)) throw candidate.failure
                replaced = true
                // 別の端末から消された。暗号ストアは消さずに端末だけを作り直し、新しい端末として登録する。
                // 作り直したストアは、取り消されても閉じられるよう、その場で覚える。
                store = withContext(io) { store.replaceDevice().also { this@E2eeDeviceManager.store = it } }
                currentDeviceId = store.deviceId
            }
        }
    }

    /** 登録と補充をして、to-device を処理する。終わらない（失敗で抜ける）。 */
    private suspend fun serve(store: CryptoStore, connected: () -> Unit) {
        val counts = ensureRegistered(store)
        replenish(store, counts)
        ready.value = store
        val deviceId = store.deviceId
        // 起動時の確認と鍵バックアップへの送信は、to-device の処理を待たせないよう別の worker で行う。
        // coroutineScope は、失敗や取り消しで抜ける前に worker の終了を待つので、worker が使っている暗号ストアを
        // 先に閉じない（閉じるのは runLoop の finally）。
        coroutineScope {
            val backups = Channel<Unit>(Channel.CONFLATED)
            launch { backupWorker(backups) }
            // 解錠済みの端末は、署名を確かめて鍵バックアップへ送る。
            backups.trySend(Unit)
            // ack を送れた行は、Shape から消えるまで処理し直さない（ack より先に次の一覧が届くため）。
            val acknowledged = mutableSetOf<String>()
            toDevice(deviceId).collect { rows ->
                connected()
                acknowledged.retainAll(rows.mapTo(mutableSetOf()) { it.id })
                val waiting = rows.filter { it.id !in acknowledged }
                if (waiting.isNotEmpty()) {
                    val result = process(store, deviceId, waiting)
                    acknowledged += result.processed
                    // 受け取った Megolm セッションの鍵を、鍵バックアップに送る（解錠済みの端末だけ。E2eeSetup が確かめる）。
                    if (result.roomKeys > 0) {
                        backups.trySend(Unit)
                    }
                }
            }
            error("to-device の Shape が終わりました")
        }
    }

    /**
     * 起動時の確認（署名し直し）と鍵バックアップへの送信（#360）。最初の 1 回は起動時の確認を行い、そのあとは
     * 鍵を受け取るたびに送る。通信の失敗などの例外は、間隔をのばしながら（[firstRetryDelay] から [maxRetryDelay]
     * まで）試し直す。解錠し直しが要る 409 や、使えない今の版は結果（[BackupUploadResult]）として返るので、
     * 試し直さず、次の鍵の受信か解錠を待つ。
     */
    private suspend fun backupWorker(triggers: ReceiveChannel<Unit>) {
        val setup = setup ?: return
        var startupChecked = false
        for (trigger in triggers) {
            var backoff = firstRetryDelay
            while (true) {
                try {
                    if (startupChecked) setup.uploadKeyBackup()
                    else {
                        setup.runStartupCheck()
                        startupChecked = true
                    }
                    break
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    onError(failure)
                    delay(backoff)
                    backoff = minOf(backoff * 2, maxRetryDelay)
                }
            }
        }
    }

    private suspend fun ensureRegistered(store: CryptoStore): KeyCounts {
        val deviceId = store.deviceId
        // 補充に要る今の数を、空のアップロードで読む。
        if (store.isRegistered) return KeyCounts(uploadKeys(deviceId, EMPTY, EMPTY))
        val body = JsonObject(withContext(io) { store.registrationRequest() } + ("display_name" to JsonPrimitive(displayName)))
        val request = background.async { api.registerDevice(body) }
        request.invokeOnCompletion { cause -> if (cause == null) confirmedRegistrations += deviceId }
        registration = request
        val response =
            try {
                request.await()
            } catch (failure: ApiException) {
                if (isDeletedDeviceId(failure)) throw DeviceGoneCandidate(deviceId, failure)
                throw failure
            }
        withContext(io) { store.markRegistered() }
        return KeyCounts(response)
    }

    private suspend fun replenish(store: CryptoStore, counts: KeyCounts) {
        val upload =
            withContext(io) { store.prepareKeyUpload(counts.oneTimeKeys, counts.hasUnusedFallbackKey) } ?: return
        uploadKeys(store.deviceId, upload.oneTimeKeys, upload.fallbackKeys)
        withContext(io) { store.markKeysPublished() }
    }

    /** 行を処理して ack を送り、ack を送れた ID を返す。 */
    private suspend fun process(store: CryptoStore, deviceId: String, rows: List<ToDeviceRow>): ToDeviceResult {
        val senders = (rows.map { it.senderUserId } + userId).distinct().sorted()
        val keys = api.queryKeys(senders)
        val result = withContext(io) { store.processToDevice(rows, keys.deviceKeys, keys.signatures, keys.raw) }
        // 検証のメッセージは、ack の前に渡す（Web の `onVerifications` と同じ順）。Olm のメッセージは 2 回は
        // 復号できないので、受け取り手がなければ捨てる。
        if (result.verifications.isNotEmpty()) {
            sas?.handleMessages(result.verifications) ?: result.verifications.forEach { it.destroy() }
        }
        if (result.processed.isNotEmpty()) {
            deviceCall(deviceId) { api.ackToDevice(deviceId, result.processed) }
            withContext(io) { store.acknowledged(result.processed) }
        }
        if (result.newOlmSessions > 0) replenish(store, KeyCounts(uploadKeys(deviceId, EMPTY, EMPTY)))
        return result
    }

    private suspend fun uploadKeys(deviceId: String, oneTimeKeys: JsonObject, fallbackKeys: JsonObject): JsonObject =
        deviceCall(deviceId) { api.uploadKeys(deviceId, oneTimeKeys, fallbackKeys) }

    /** 端末を指す API（鍵のアップロード、ack）を呼ぶ。404 `E2EE_DEVICE_NOT_FOUND` は、消された端末の候補にする。 */
    private suspend fun <T> deviceCall(deviceId: String, block: suspend () -> T): T =
        try {
            block()
        } catch (failure: ApiException) {
            if (isDeviceNotFound(failure)) throw DeviceGoneCandidate(deviceId, failure)
            throw failure
        }

    /**
     * 候補になった端末が、本当に消されたかを `GET /api/e2ee/devices` で確かめる。一覧を取れて、そこに端末が
     * ないときだけ真。一覧を取れなければ偽（ふつうの失敗として試し直し、あとでまた候補から確かめる）。
     */
    private suspend fun confirmDeviceGone(deviceId: String): Boolean =
        try {
            deviceId !in api.listDeviceIds()
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            onError(failure)
            false
        }

    /** 端末が消された候補（[isDeletedDeviceId]、[isDeviceNotFound]）。`failure` は API の失敗。 */
    private class DeviceGoneCandidate(val deviceId: String, val failure: ApiException) : Exception(failure)

    /**
     * ログアウトの確認の前に呼ぶ。to-device の処理を止め（処理中のものは終わらせる）、暗号ストアを
     * 開いて、鍵バックアップに送れていない鍵の数を返す。数えられなければ -1（「確かめられなかった」と
     * 示して確かめる）。暗号ストアがなければ 0。
     */
    override suspend fun prepareLogout(): Int =
        control.withLock {
            loop?.cancelAndJoin()
            loop = null
            if (logoutStore == null) {
                try {
                    val opened =
                        withContext(io) {
                            CryptoStore.open(files, userId, create = false) { replaced, registered ->
                                val replacedEntry = entry(replaced, unconfirmed = !registered)
                                pending.add(replacedEntry)
                                synchronized(replacedDevices) { replacedDevices += replacedEntry }
                            }?.also { logoutStore = it.store }
                        } ?: return@withLock 0
                    currentDeviceId = opened.store.deviceId
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    onError(failure)
                    return@withLock -1
                }
            }
            logoutStore?.let { withContext(io) { it.pendingBackupCount() } } ?: -1
        }

    /**
     * [prepareLogout] で開いた暗号ストアに、終わっていない失効があるか（docs/e2ee.md の「失効の手順」。ログアウトすると
     * 暗号ストアの進み具合が消えるので、ログアウトの確認で警告する）。開けていなければ `false`。
     */
    override fun revocationPendingForLogout(): Boolean = logoutStore?.hasPendingRevocation == true

    /** ログアウトを取りやめたら、to-device の処理に戻る。 */
    override suspend fun cancelLogout() {
        control.withLock {
            logoutStore?.close()
            logoutStore = null
            start()
        }
    }

    /**
     * ログアウト：暗号ストアを消してから、端末の削除 API を呼ぶ（docs/e2ee.md の「ログアウトと
     * 端末の削除」）。API が失敗したら削除待ちに残し、同じユーザーの次のログインで消し直す。
     *
     * 登録の要求は、結果を [settleTimeout] まで待ってから端末を消す（先に消すと、あとから届いた登録で
     * 端末ができてしまうため）。それでも分からなければ、いまは消さずに削除待ちに残す。
     */
    override suspend fun destroyForLogout() {
        control.withLock {
            loop?.cancelAndJoin()
            loop = null
            val request = registration
            val registrationUnknown =
                request != null && withTimeoutOrNull(settleTimeout) { request.join() } == null && request.isActive
            val store = logoutStore
            try {
                val deviceId =
                    store?.deviceId ?: currentDeviceId ?: withContext(io) { CryptoStore.storedDeviceId(files, userId) }
                // 登録できたと分かっていなければ、404 でもすぐには消えたものとしない。
                val target =
                    deviceId?.let {
                        entry(it, unconfirmed = store?.isRegistered != true && it !in confirmedRegistrations)
                    }
                // 記録に失敗しても、暗号ストアは消す（API の結果を待たずに、先に消す）。
                target?.let { remember(it) }
                try {
                    withContext(io) { if (store != null) store.destroy() else CryptoStore.destroy(files) }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    // 消せなかったファイルは、次に同じユーザーでログインしたときに開かれ、削除待ちの端末を
                    // 消したあとで、新しい端末として登録し直す。
                    onError(failure)
                }
                if (target != null && !registrationUnknown) deleteDeviceOrRemember(target)
                synchronized(replacedDevices) { replacedDevices.toList() }.forEach { deleteDeviceOrRemember(it) }
            } finally {
                // 途中で失敗しても閉じる（同じプロセスで開き直せるように）。消したあとなら何もしない。
                store?.close()
                logoutStore = null
                // 検証はこのユーザーのもの。ログアウトしたら忘れる。
                sas?.dispose()
                revocation?.dispose()
                background.coroutineContext[Job]?.cancel()
            }
        }
    }

    /** 前のログアウトで消せなかった端末を、同じ接続先とユーザーで消し直す。 */
    private suspend fun retryPendingDeletions() {
        val all =
            try {
                withContext(io) { pending.all() }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                // 一覧を読めなければ、何も消さない（ファイルはそのまま残す）。
                onError(failure)
                return
            }
        all.filter { it.server == server && it.userId == userId }.forEach { deleteDeviceOrRemember(it) }
    }

    private enum class DeleteOutcome { DELETED, NOT_FOUND, FAILED }

    /**
     * 端末を消す。失敗したら削除待ちに残す。404 は、登録できたと分かっている端末なら、消すものが
     * ないので済んだものとする。登録できたか分からない端末（[PendingDeviceDeletion.unconfirmed]）は、
     * あとから届いた登録で端末ができうるので残し、続けて [MAX_NOT_FOUND] 回 404 なら済んだものとする。
     * 404 以外の失敗では、回数を 0 に戻す（React の `deleteOrKeep`、TUI の `delete_device_or_remember` と同じ）。
     */
    private suspend fun deleteDeviceOrRemember(target: PendingDeviceDeletion) {
        remember(target)
        val outcome =
            withTimeoutOrNull(settleTimeout) {
                try {
                    api.deleteDevice(target.deviceId)
                    DeleteOutcome.DELETED
                } catch (failure: ApiException) {
                    if (failure.status == 404) DeleteOutcome.NOT_FOUND else DeleteOutcome.FAILED
                } catch (failure: CancellationException) {
                    throw failure
                } catch (_: Exception) {
                    DeleteOutcome.FAILED
                }
            } ?: DeleteOutcome.FAILED
        val current = rememberedEntry(target.deviceId) ?: target
        when {
            outcome == DeleteOutcome.DELETED -> forget(current)
            outcome == DeleteOutcome.NOT_FOUND && !current.unconfirmed -> forget(current)
            outcome == DeleteOutcome.NOT_FOUND ->
                if (countedNotFound.add(current.deviceId)) {
                    if (current.notFound + 1 >= MAX_NOT_FOUND) forget(current)
                    else pendingWrite { pending.update(current.copy(notFound = current.notFound + 1)) }
                }
            // 404 が続いていない。数え直す（間に失敗をはさんだ 404 は、続けて受けたものとしない）。
            current.notFound != 0 -> pendingWrite { pending.update(current.copy(notFound = 0)) }
            else -> Unit
        }
    }

    /** 削除待ちに足す。書けなくても続ける（通知だけする）。 */
    private suspend fun remember(target: PendingDeviceDeletion) = pendingWrite { pending.add(target) }

    private suspend fun forget(target: PendingDeviceDeletion) = pendingWrite { pending.remove(target) }

    private suspend fun rememberedEntry(deviceId: String): PendingDeviceDeletion? =
        try {
            withContext(io) { pending.all() }.find { it.sameDevice(entry(deviceId)) }
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            null
        }

    private suspend fun pendingWrite(write: () -> Unit) {
        try {
            withContext(io) { write() }
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            onError(failure)
        }
    }

    private fun entry(deviceId: String, unconfirmed: Boolean = false) =
        PendingDeviceDeletion(server, userId, deviceId, unconfirmed)

    private class KeyCounts(response: JsonObject) {
        val oneTimeKeys: Int =
            ((response["one_time_key_counts"] as? JsonObject)?.get("signed_curve25519")?.jsonPrimitive?.longOrNull ?: 0L)
                .toInt()
        val hasUnusedFallbackKey: Boolean =
            (response["unused_fallback_key_types"] as? JsonArray)?.any {
                (it as? JsonPrimitive)?.contentOrNull == "signed_curve25519"
            } == true
    }

    companion object {
        private val EMPTY = JsonObject(emptyMap())

        /** 登録できたか分からない端末を、404 が続いたら消えたものとする回数（次のログインごとに 1 回）。 */
        const val MAX_NOT_FOUND = 3

        /** 登録の 409 `E2EE_DEVICE_EXISTS`（削除済みの device_id）。`code` のない 409 は含めない。 */
        fun isDeletedDeviceId(failure: ApiException): Boolean =
            failure.status == 409 && failure.code() == "E2EE_DEVICE_EXISTS"

        /** 鍵のアップロードや ack の 404 `E2EE_DEVICE_NOT_FOUND`。`code` のない 404 は含めない。 */
        fun isDeviceNotFound(failure: ApiException): Boolean =
            failure.status == 404 && failure.code() == "E2EE_DEVICE_NOT_FOUND"
    }
}
