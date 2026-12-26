package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*

internal fun quoteHandle(userName: String, authorityUrl: String): String? {
    val name = userName.trim().removePrefix("@").takeIf { it.isNotBlank() } ?: return null
    if ('@' in name) return "@$name"
    val host = zoo.publicUrl(authorityUrl)?.host ?: return null
    return "@$name@$host"
}

/** Active rows share one request. Only small public previews can survive a short scroll away. */
internal class LinkedPostPreviews(private val fetch: suspend (List<String>) -> List<Row>, private val base: String,
    private val mediaName: (TimelineMediaKind) -> String, private val idleLimit: Int = 8, private val now: () -> Long = { System.nanoTime() / 1_000_000 }) : PostPreviewSource {
    private data class Cached(val preview: PostPreview.Loaded, val expires: Long)
    private val idle = LinkedHashMap<String, Cached>()
    private val expires = mutableMapOf<String, Long>()
    private val references = mutableStateMapOf<String, Int>()
    private val requests = Mutex()
    private val retrying = mutableMapOf<String, Int>()
    private val previews = mutableStateMapOf<String, PostPreview>()
    var revision by mutableIntStateOf(0)
        private set
    val active get() = references.isNotEmpty()
    override fun watch(id: String) {
        references[id] = (references[id] ?: 0) + 1
        idle.remove(id)?.takeIf { it.expires > now() }?.let {
            previews[id] = it.preview
            expires[id] = it.expires
        }
    }
    override fun release(id: String) {
        val remaining = (references[id] ?: return) - 1
        if (remaining > 0) {
            references[id] = remaining
            return
        }
        references.remove(id)
        val preview = previews.remove(id)
        val deadline = expires.remove(id)
        if (idleLimit > 0 && preview is PostPreview.Loaded && deadline != null && deadline > now()) {
            idle[id] = Cached(preview, deadline)
            while (idle.size > idleLimit) idle.remove(idle.keys.first())
        }
    }
    override fun read(id: String) = previews[id] ?: PostPreview.Loading
    override fun retry(id: String) { previews.remove(id); revision++ }
    fun invalidate() {
        idle.clear()
        expires.clear()
        revision++
    }

    fun suspendDisplay() {
        invalidate()
        previews.clear()
    }

    @OptIn(kotlinx.coroutines.FlowPreview::class)
    suspend fun observe(subscribe: (() -> Unit) -> (() -> Unit)) = coroutineScope {
        // 復帰後に画面へ戻った行も、切断前の控えを確定済みとして扱わない。
        invalidate()
        launch {
            snapshotFlow { active }.collectLatest { hasRows ->
                if (!hasRows) return@collectLatest
                // 購読開始前に取得した結果も、サーバーから最初の通知が来たら確認する。
                val unsubscribe = subscribe(::invalidate)
                try { awaitCancellation() } finally { unsubscribe() }
            }
        }
        val observerScope = this
        var appliedRevision = -1
        snapshotFlow { references.keys.toSet() to revision }.debounce(60).collect { (ids, version) ->
            previews.keys.toList().filterNot(ids::contains).forEach(previews::remove)
            refresh(ids, version != appliedRevision, version, observerScope)
            appliedRevision = version
        }
    }

    internal suspend fun refresh(ids: Set<String>, invalidate: Boolean, version: Int = revision,
        retryScope: CoroutineScope? = null,
    ) = coroutineScope {
        val pending = (if (invalidate) ids else ids - previews.keys).filterNot { retrying[it] == version }
        val (requestable, oversized) = pending.partition { it.encodeToByteArray().size <= 2048 }
        oversized.filter(references::containsKey).forEach { previews[it] = PostPreview.Unavailable }
        for (batch in requestable.chunked(100)) {
            if (!fetchBatch(batch, version, lastAttempt = false)) continue
            batch.forEach { retrying[it] = version }
            (retryScope ?: this).launch {
                try {
                    // 待機中は次に画面へ入ったリンクを取得できる。要求自体は直列に送る。
                    delay(1_000)
                    if (fetchBatch(batch, version, lastAttempt = false)) {
                        delay(2_000)
                        fetchBatch(batch, version, lastAttempt = true)
                    }
                } finally {
                    batch.forEach { retrying.remove(it, version) }
                }
            }
        }
    }

    /** 一時エラーで再試行が必要なら true。 */
    private suspend fun fetchBatch(batch: List<String>, version: Int, lastAttempt: Boolean): Boolean = requests.withLock {
        if (version != revision) return@withLock false
        val requested = batch.filter(references::containsKey)
        if (requested.isEmpty()) return@withLock false
        val rows = try {
            fetch(requested)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (version != revision) return@withLock false
            val status = (failure as? ApiException)?.status
            if (!lastAttempt && (status == null || status == 408 || status == 429 || status >= 500)) return@withLock true
            for (id in requested.filter(references::containsKey)) {
                if (status in setOf(401, 403, 404) || previews[id] !is PostPreview.Loaded) {
                    previews[id] = PostPreview.Failed
                    expires.remove(id)
                }
            }
            return@withLock false
        }
        if (version != revision) return@withLock false
        val results = rows.map { it.nested("post").ifEmpty { it } }.associateBy { it.text("id") }
        for (id in requested.filter(references::containsKey)) {
            val row = results[id]
            expires.remove(id)
            if (row != null && row.text("visibility") == "public" && !row.present("deleted_at") &&
                !row.present("ciphertext") && !row.present("quote") && !row.present("parent") &&
                !row.flag("sensitive") && row.array("media").rows().none { it.flag("is_sensitive") } &&
                row.toString().length <= 8192) expires[id] = now() + 30_000
            previews[id] = if (row == null || row.present("deleted_at")) PostPreview.Unavailable else PostPreview.Loaded(
                row.text("display_name").ifBlank { row.text("user_name") }, row.text("content"),
                timelineAvatarUrl(base, row), row.array("media").rows().mapNotNull { timelinePostMedia(base, it, mediaName) },
                quoteHandle(row.text("user_name"), if (row.flag("remote")) row.text("user_id") else base),
                timelineActorEmojis(base, row.array("actor_emojis").rows()),
            )
        }
        false
    }

}

@Composable
internal fun rememberPostPreviews(session: Session, shown: Boolean, active: Boolean, limit: Int): PostPreviewSource {
    // 名前のないメディアの種類名は、取得時に表示言語で訳して持つ。表示言語を変えたら作り直して取り直す（保持中・待機中のプレビューに
    // 前の言語の名前を残さない）。
    val previews = remember(session, limit, session.navigationCacheRevision, session.env.locale) {
        LinkedPostPreviews({ ids -> session.api.request("/api/home/entries", "POST", obj(
            "timeline" to "social", "linked_posts" to true, "entries" to JsonArray(ids.map(::JsonPrimitive)),
        )).rows() }, session.config.apiBaseUrl, { kind -> translatedTimelineMediaName(kind) { session.t(it) } }, limit)
    }
    LaunchedEffect(previews, shown, active) {
        if (!shown) previews.suspendDisplay()
        else if (active) previews.observe(session.homeLive::subscribe)
    }
    return previews
}
