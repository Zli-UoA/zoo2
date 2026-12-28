package zoo

import kotlin.time.TimeSource
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

fun clampBubbleContent(value: String): String = buildString {
    var index = 0
    var count = 0
    while (index < value.length && count++ < 1000) {
        val ch = value[index++]
        append(ch)
        if (ch.isHighSurrogate() && index < value.length && value[index].isLowSurrogate())
            append(value[index++])
    }
}

fun shouldClearBubble(
    key: String,
    ctrl: Boolean,
    meta: Boolean,
    shift: Boolean,
    alt: Boolean,
    composing: Boolean,
) = key == "Enter" && (ctrl || meta) && !shift && !alt && !composing

/** A single serialized writer owns seq and retries the latest value, never an old draft. */
class BubbleController(private val app: Session) {
    private val draft = MutableStateFlow("")
    private val rows = MutableStateFlow<List<Row>>(emptyList())
    private val shared = MutableStateFlow(false)
    val input = draft.asStateFlow()
    val entries = rows.asStateFlow()
    val sharing = shared.asStateFlow()
    private val session = app.platform.uuid()
    private val mutex = Mutex()
    private var seq = 0
    private var offset = 0L
    private var edited = TimeSource.Monotonic.markNow()
    private var revision = 0
    private var stoppedRevision = -1
    private var visit = 0
    private var reader: Job? = null

    fun edit(value: String) {
        draft.value = clampBubbleContent(value)
        edited = TimeSource.Monotonic.markNow()
        revision++
    }

    fun restoreDraft(value: String) {
        edit(value)
        stoppedRevision = revision
    }

    private suspend fun write(value: String, ticket: Int): Boolean =
        mutex.withLock {
            if (ticket != visit) return@withLock false
            try {
                val body = buildJsonObject {
                    put("session_id", session)
                    put("seq", ++seq)
                    put("content", value)
                    put("sent_at", (timestampMillis(app.platform.now()) ?: 0L) + offset)
                }
                val exit = buildJsonObject {
                    put("session", session)
                    put("offset", offset)
                    put(
                        "body",
                        buildJsonObject {
                            put("session_id", session)
                            put("seq", seq + 1)
                            put("content", "")
                        },
                    )
                    put(
                        "headers",
                        JsonObject(app.platform.headers().mapValues { JsonPrimitive(it.value) }),
                    )
                }
                if (ticket != visit) return@withLock false
                app.platform.invoke("bubbleExit", exit.toString())
                if (ticket != visit) return@withLock false
                val response =
                    withTimeout(5000) { app.api.request("/api/bubble", "POST", body).jsonObject }
                if (ticket != visit) return@withLock false
                response["server_time"]?.jsonPrimitive?.longOrNull?.let {
                    offset = it - (timestampMillis(app.platform.now()) ?: 0L)
                }
                response.flag("ok") && !response.flag("stale")
            } catch (e: TimeoutCancellationException) {
                false
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                (e as? ApiException)?.body?.get("server_time")?.jsonPrimitive?.longOrNull?.let {
                    offset = it - (timestampMillis(app.platform.now()) ?: 0L)
                }
                false
            }
        }

    /** 一覧の取得は表示中だけ1秒おき。送信は変更時だけ行い、200ms ごとに最新の入力へまとめる。 */
    suspend fun run(): Unit = coroutineScope {
        val ticket = ++visit
        // キャンセルできない古い読み取りが残っていても、前の訪問で入力した本文を再送しない。
        reader?.let { previous ->
            stoppedRevision = revision
            rows.value = emptyList()
            shared.value = false
            previous.cancel()
        }
        reader = coroutineContext[Job]
        try {
            launch {
                var confirmed: String? = null
                var seenRevision = revision
                var idle = false
                while (isActive && visit == ticket) {
                    if (seenRevision != revision) {
                        seenRevision = revision
                        idle = false
                    }
                    if (edited.elapsedNow().inWholeMilliseconds >= 15000) idle = true
                    val value =
                        if (idle || revision == stoppedRevision) ""
                        else input.value.takeIf { it.isNotBlank() }.orEmpty()
                    if (value != confirmed) {
                        val accepted = write(value, ticket)
                        if (!isActive || visit != ticket) break
                        if (accepted) {
                            confirmed = value
                            shared.value = value.isNotEmpty() && stoppedRevision != revision &&
                                edited.elapsedNow().inWholeMilliseconds < 15000 && input.value == value
                        } else {
                            confirmed = null
                            shared.value = false
                            delay(1000)
                        }
                    }
                    delay(200)
                }
            }
            var succeeded = TimeSource.Monotonic.markNow()
            while (isActive && visit == ticket) {
                try {
                    val page = withTimeout(5000) { app.api.request("/api/bubble").rows() }
                    if (!isActive || ticket != visit) break
                    rows.value = page
                    succeeded = TimeSource.Monotonic.markNow()
                } catch (e: TimeoutCancellationException) {
                    if (ticket == visit && succeeded.elapsedNow().inWholeMilliseconds >= 15000)
                        rows.value = emptyList()
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    if (ticket == visit && succeeded.elapsedNow().inWholeMilliseconds >= 15000)
                        rows.value = emptyList()
                }
                delay(1000)
            }
        } finally {
            // 離脱時のクリアが次の訪問の入力や keepalive を消さないよう、送信前後で世代を確認する。
            if (visit == ticket) {
                reader = null
                stoppedRevision = revision
                shared.value = false
                rows.value = emptyList()
                withContext(NonCancellable) {
                    withTimeoutOrNull(5000) {
                        if (write("", ticket) && ticket == visit)
                            app.platform.invoke(
                                "bubbleExit",
                                obj("session" to session, "clear" to "true").toString(),
                            )
                    }
                }
            }
        }
    }
}
