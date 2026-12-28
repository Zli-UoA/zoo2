package zoo.android

import android.graphics.Bitmap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import zoo.*
import zoo.android.ui.UiIcon
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal class ZapPrompt(
    val title: String, val description: String, val alternatives: List<String>, val confirmIcon: UiIcon?,
)

internal data class ZapRuntimeFrame(
    val document: Int = 0, val prompt: ZapPrompt? = null, val loading: String? = null, val image: Bitmap? = null,
)

internal sealed interface ZapRuntimeIntent {
    data object Ready : ZapRuntimeIntent
    class Ask(val prompt: ZapPrompt) : ZapRuntimeIntent
    class Answer(val prompt: ZapPrompt, val option: Int) : ZapRuntimeIntent
    class Loading(val title: String?) : ZapRuntimeIntent
    class Image(val bitmap: Bitmap?) : ZapRuntimeIntent
}

/** 一つの WebView の端末操作。別の確認に古いボタンの押下を渡さない。 */
internal class ZapRuntimeStore(owner: CoroutineScope) : Store<ZapRuntimeFrame, ZapRuntimeIntent> {
    private var pending: CompletableDeferred<Int>? = null
    private val machine = StateMachine<ZapRuntimeFrame, ZapRuntimeFrame, ZapRuntimeIntent, Int>(
        owner, ZapRuntimeFrame(), { it }, { frame, action ->
            when (action) {
                ZapRuntimeIntent.Ready -> Transition(ZapRuntimeFrame(frame.document + 1), -1)
                is ZapRuntimeIntent.Ask -> Transition(frame.copy(prompt = action.prompt))
                is ZapRuntimeIntent.Answer -> if (action.prompt === frame.prompt)
                    Transition(frame.copy(prompt = null), action.option) else Transition(frame)
                is ZapRuntimeIntent.Loading -> Transition(frame.copy(loading = action.title))
                is ZapRuntimeIntent.Image -> Transition(frame.copy(image = action.bitmap))
            }
        },
    ) { result, _ ->
        val waiting = pending
        pending = null
        waiting?.complete(result)
    }

    override val state = machine.state
    override fun dispatch(intent: ZapRuntimeIntent) = machine.dispatch(intent)
    override fun close() {
        machine.close()
        pending?.cancel()
        pending = null
    }

    suspend fun choose(prompt: ZapPrompt): Int {
        if (pending != null) return -1
        val result = CompletableDeferred<Int>()
        pending = result
        dispatch(ZapRuntimeIntent.Ask(prompt))
        return try { result.await() } finally {
            if (pending === result) dispatch(ZapRuntimeIntent.Answer(prompt, -1))
        }
    }
}

/** 同じ JS 呼び出し ID の投稿は一度だけ受け付ける。ページごとに上限付きで保持する。 */
internal class ZapCalls {
    private val running = mutableMapOf<Pair<String, Int>, Job>()
    private val submitted = linkedSetOf<Pair<String, Int>>()

    fun begin(token: String, id: Int, share: Boolean, job: Job): Boolean {
        val key = token to id
        if (running.size >= 16 || key in submitted || key in running) return false
        running[key] = job
        if (share) {
            if (submitted.size >= 256) submitted.remove(submitted.first())
            submitted.add(key)
        }
        return true
    }

    fun end(token: String, id: Int, job: Job) {
        if (running[token to id] === job) running.remove(token to id)
    }

    fun reset() {
        val jobs = running.values.toList()
        running.clear()
        submitted.clear()
        jobs.forEach { it.cancel() }
    }
}

internal fun Session.canShareZap(channel: Pair<String, String>): Boolean {
    val (id, name) = channel
    if (id in repo.channelsWithoutAccess.value || currentEncryptionRecords != EncryptionRecords.Loaded) return false
    val room = repo.channels.synchronizedRows.value?.find { it.text("id") == id && it.text("channel_name") == name } ?: return false
    val members = repo.members.synchronizedRows.value ?: return false
    return zapDestination(room, isMember(members, id, config.userId), config.userId, canAdminister,
        isEncryptedChannel(id) || repo.hasLoadedCiphertext(id))
}

/** 宛先を確認したあと、認証ヘッダーを取得した時点でも再照合する。受理後はセッションが送信を所有する。 */
internal suspend fun sendZapShare(
    api: RequestApi, session: Session?, channel: Pair<String, String>?, content: String,
    current: () -> Boolean, eligible: () -> List<Pair<String, String>>,
) {
    fun validate() {
        if (!current() || session?.env?.online == false || channel != null &&
            (channel !in eligible() || session?.canShareZap(channel) == false)) error("ZAP_PERMISSION_DENIED")
    }
    validate()
    val id = api.platform.uuid()
    suspend fun send() {
        currentCoroutineContext().ensureActive()
        if (channel == null) api.request("/api/home", "POST", obj(
            "visibility" to "local", "apub" to false, "content" to content,
        ), beforeSend = { validate() })
        else api.request("/api/messages", "POST", obj(
            "id" to id, "channel_id" to channel.first, "content" to content,
        ), beforeSend = { validate() })
    }
    if (session == null) send()
    else session.scope.async { runCatching { send() } }.await().getOrThrow()
}
