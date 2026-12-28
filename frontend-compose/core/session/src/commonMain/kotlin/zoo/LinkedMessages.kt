package zoo

import io.ktor.client.plugins.timeout
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** 取得を始めてから、これだけたっても終わらないときは、読み込めなかったものとする（Web と同じ 10 秒）。 */
val LINK_LOAD_TIMEOUT: Duration = 10.seconds

/** 使う行がなくなってから、購読を閉じるまでの時間。一覧を少しスクロールして戻ったときに取り直さない。 */
val LINK_RELEASE_DELAY: Duration = 30.seconds

private const val LINK_CACHE_SIZE = 256

/** 同時に購読するチャンネルの数の上限。backend のアカウントごとのシェイプの上限は、ほかの画面や端末と分け合う。 */
const val LINK_MAX_CHANNELS = 8

/**
 * 端末の暗号化チャンネルの記録の読み込み。状態と読み込みは、表示するすべてのリンクで共有する。始めてから [timeout]
 * （画面を離れた間も数える）で終わらないか、失敗したら、読めないものとする。[retry] または次の [states] で読み直し、読めたら
 * 表示中のリンクもすべて切り替える。
 */
class EncryptionRecordsLoader(
    private val scope: CoroutineScope,
    private val isLoaded: () -> Boolean,
    private val load: suspend () -> Boolean,
    private val timeout: Duration = LINK_LOAD_TIMEOUT,
) {
    private val state = MutableStateFlow(EncryptionRecords.Loading)
    private var loading: Job? = null
    private var timedOut = false

    /** 読み込みを始めずに、いま分かっている状態を返す（最初の描画用）。 */
    fun current(): EncryptionRecords = if (isLoaded()) EncryptionRecords.Loaded else state.value

    /** 状態の変化を返し続ける。読み込んでいなければ読み込みを始める（失敗したあとは読み直す）。 */
    fun states(): Flow<EncryptionRecords> = flow {
        start()
        emitAll(state)
    }

    /** 表示中のカードからの再試行。別のカードがすでに読み直していたら、その結果を待つ。 */
    fun retry() {
        if (state.value == EncryptionRecords.Unreadable) start(explicitRetry = true)
    }

    private fun start(explicitRetry: Boolean = false) {
        if (isLoaded()) {
            state.value = EncryptionRecords.Loaded
            return
        }
        val previous = loading
        if (previous?.isActive == true && !(explicitRetry && timedOut)) return
        timedOut = false
        // 自動で読み直すときは失敗表示を保ち、利用者が再試行したときだけ読み込み中に戻す。
        if (explicitRetry) state.value = EncryptionRecords.Loading
        loading = scope.launch {
            val result = async {
                // 時間切れでも自動では読み込みを止めない。手動でやり直すときは同時に2件読まない。
                previous?.cancelAndJoin()
                load()
            }
            if (withTimeoutOrNull(timeout) { result.await() } == null) {
                timedOut = true
                state.value = EncryptionRecords.Unreadable
            }
            state.value = if (result.await()) EncryptionRecords.Loaded else EncryptionRecords.Unreadable
        }
    }
}

/** リンク先のメッセージ 1 件の取得の状態。 */
sealed interface LinkedRow {
    data object Loading : LinkedRow

    data class Found(val row: Row) : LinkedRow

    /** 取得できたが、その ID の行がない。 */
    data object Missing : LinkedRow

    /** 再試行されない失敗（認証の期限切れなどの 4xx）。 */
    data object Failed : LinkedRow
}

data class LinkedMessageState(
    val row: LinkedRow = LinkedRow.Loading,
    /** この端末が読み込んでいる、同じチャンネルの行に暗号文があるか。 */
    val hasCiphertext: Boolean = false,
    /** 取得を始めてから [LINK_LOAD_TIMEOUT] たっても終わらない。 */
    val stalled: Boolean = false,
    val accessRejected: Boolean = false,
)

/** リンク先のメッセージを取る、1 チャンネル分の購読。 */
interface LinkedChannelSource {
    data class State(
        val rows: Map<String, Row> = emptyMap(),
        /** 取得が終わった ID。行がなければ、その ID のメッセージはない。 */
        val fetched: Set<String> = emptySet(),
        val failed: Set<String> = emptySet(),
        /** 購読そのものの失敗。 */
        val failure: Throwable? = null,
        /** 届いた行に暗号文があったか。[rows] に残さない行も含む。 */
        val hasCiphertext: Boolean = false,
    )

    val state: StateFlow<State>

    /** [messageId] の 1 件を取る。同じ ID の 2 回目以降は何もしない。 */
    fun request(messageId: String)

    fun refresh() {}

    fun close()
}

/**
 * 本文のリンクが指すメッセージの取得（Web の `useLinkedMessageRows`）。
 *
 * - 開いているチャンネルの同期済みの行にあれば、それを使い、要求を出さない。
 * - ないものは、チャンネルごとに 1 本の購読を共有し、同じメッセージは 1 回だけ取る。
 * - 使う行（[observe] の収集）がなくなって [releaseAfter] たったら閉じる。失敗した購読は、閉じたあとの
 *   [observe] で作り直す。
 * - 同時に購読するチャンネルは [maxChannels] まで。超えるときは使う行がない購読を先に閉じ、なければ
 *   読み込めなかったものとして、空くのを待つ。
 * - 暗号文の行を一度でも見たチャンネルは、購読を閉じたあとも覚える。覚えた結果の平文を出さないようにする。
 * - メッセージの ID の形でない値（[fetchable]）は取得せず、ないものとする。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LinkedMessages(
    private val scope: CoroutineScope,
    private val openRows: (channelId: String) -> StateFlow<List<Row>>?,
    private val openSource: (channelId: String) -> LinkedChannelSource,
    private val stallAfter: Duration = LINK_LOAD_TIMEOUT,
    private val releaseAfter: Duration = LINK_RELEASE_DELAY,
    private val clock: TimeSource = TimeSource.Monotonic,
    private val maxChannels: Int = LINK_MAX_CHANNELS,
    private val fetchable: (messageId: String) -> Boolean = ::isMessageId,
) {
    private class Entry(val source: LinkedChannelSource) {
        var users = 0
        var release: Job? = null
        /** 使う行がなくなった時刻。 */
        var idleSince: TimeMark? = null
    }

    private data class Key(val channelId: String, val messageId: String)

    private val entries = mutableMapOf<String, Entry>()
    /** 取得できた結果。画面に戻ったときに、枠を経由せず表示する。 */
    private val results = LinkedHashMap<Key, LinkedRow>()
    private val started = mutableMapOf<Key, TimeMark>()
    /** 暗号文の行を見たチャンネル。増えたら、表示中のリンクも判定し直す。 */
    private val ciphertextChannels = MutableStateFlow(emptySet<String>())
    val channelsWithCiphertext: StateFlow<Set<String>> = ciphertextChannels.asStateFlow()
    private val denied = MutableStateFlow(emptySet<String>())
    val deniedChannels = denied.asStateFlow()
    private fun rejected(id: String) = LinkedMessageState(LinkedRow.Failed,
        id in ciphertextChannels.value, accessRejected = true)

    /** 使う行がない購読ができるたびに進め、空きを待つ取得に知らせる。 */
    private val vacancies = MutableStateFlow(0)

    /** 転送直前には、リンク表示への通知を待っている変更や、画面外で届いた行も確認する。 */
    fun hasCiphertext(channelId: String): Boolean =
        channelId in ciphertextChannels.value ||
            sawCiphertext(channelId, openRows(channelId)?.value, entries[channelId]?.source?.state?.value)

    /** 要求を出さずに、いま分かっている状態を返す（最初の描画用）。 */
    fun peek(channelId: String, messageId: String): LinkedMessageState {
        if (!fetchable(messageId)) return LinkedMessageState(LinkedRow.Missing)
        if (channelId in denied.value) return rejected(channelId)
        val rows = openRows(channelId)?.value
        val source = entries[channelId]?.source?.state?.value
        val ciphertext = sawCiphertext(channelId, rows, source)
        val open = rows?.firstOrNull { it.text("id") == messageId }
        if (open != null) return LinkedMessageState(LinkedRow.Found(open), ciphertext)
        // 拒否された取得は、画面に戻っても読み込み中に戻さない。
        if (source?.rejects(messageId) == true) return LinkedMessageState(LinkedRow.Failed, ciphertext, accessRejected = true)
        val key = Key(channelId, messageId)
        // 購読の上限で取得できないリンクも、読み込み中に戻さない。
        val row = results[key] ?: if (isFull(channelId)) LinkedRow.Failed else LinkedRow.Loading
        val stalled = row == LinkedRow.Loading && started[key]?.let { it.elapsedNow() >= stallAfter } == true
        return LinkedMessageState(row, ciphertext, stalled)
    }

    fun observe(channelId: String, messageId: String): Flow<LinkedMessageState> {
        if (!fetchable(messageId)) return flowOf(LinkedMessageState(LinkedRow.Missing))
        // 暗号文は、同じチャンネルのほかのリンクの取得で見つかることもある。
        val visible = denied.map { channelId in it }.distinctUntilChanged().flatMapLatest { blocked ->
            if (blocked) flowOf(rejected(channelId)) else rowState(channelId, messageId)
        }
        return combine(visible, ciphertextChannels) { state, seen ->
            if (channelId in seen) state.copy(hasCiphertext = true) else state
        }.distinctUntilChanged()
    }

    private fun rowState(channelId: String, messageId: String): Flow<LinkedMessageState> {
        val loaded = openRows(channelId) ?: return fetched(channelId, messageId)
        return loaded
            .map { rows -> rows.firstOrNull { it.text("id") == messageId } to sawCiphertext(channelId, rows) }
            .distinctUntilChanged()
            .flatMapLatest { (row, ciphertext) ->
                if (row != null) flowOf(LinkedMessageState(LinkedRow.Found(row), ciphertext))
                else fetched(channelId, messageId).map { it.copy(hasCiphertext = it.hasCiphertext || ciphertext) }
            }
    }

    private fun fetched(channelId: String, messageId: String): Flow<LinkedMessageState> = flow {
        val key = Key(channelId, messageId)
        var acquired = acquire(channelId)
        while (acquired == null) {
            val seen = vacancies.value
            emit(LinkedMessageState(results[key] ?: LinkedRow.Failed, sawCiphertext(channelId)))
            vacancies.first { it != seen }
            acquired = acquire(channelId)
        }
        val entry = acquired
        try {
            val since = started.getOrPut(key) { clock.markNow() }
            entry.source.request(messageId)
            val stalled = flow {
                val remaining = stallAfter - since.elapsedNow()
                if (remaining.isPositive()) {
                    emit(false)
                    delay(remaining)
                }
                emit(true)
            }
            emitAll(combine(entry.source.state, stalled) { state, late -> result(key, state, late) }
                .distinctUntilChanged())
        } finally {
            release(channelId, entry)
        }
    }

    private fun result(key: Key, state: LinkedChannelSource.State, late: Boolean): LinkedMessageState {
        if (key.channelId in denied.value) return rejected(key.channelId)
        val row = state.rows[key.messageId]
        // 再試行されない失敗（認証や権限の 4xx）は、その前に取得できた行があっても出さない。
        val current = when {
            state.rejects(key.messageId) -> LinkedRow.Failed
            row != null -> LinkedRow.Found(row)
            key.messageId in state.fetched -> LinkedRow.Missing
            else -> null
        }
        if (current is LinkedRow.Found || current == LinkedRow.Missing) {
            started.remove(key)
            remember(key, current!!)
        }
        discardRejected(key.channelId, state)
        // 取り直しや再試行の間は、前に取得できた結果を出す。
        val shown = current ?: results[key]
        return LinkedMessageState(
            shown ?: LinkedRow.Loading,
            sawCiphertext(key.channelId, source = state),
            stalled = late && current == null,
            accessRejected = current == LinkedRow.Failed,
        )
    }

    /** 購読そのものか、その ID の取得が、再試行されない失敗になったか。 */
    private fun LinkedChannelSource.State.rejects(messageId: String): Boolean =
        failure != null || messageId in failed

    /** 拒否された取得の、前の結果を捨てる。購読そのものの失敗では、そのチャンネルのすべてを捨てる。 */
    private fun discardRejected(channelId: String, state: LinkedChannelSource.State) {
        results.keys.removeAll { it.channelId == channelId && state.rejects(it.messageId) }
    }

    private fun remember(key: Key, row: LinkedRow) {
        results.remove(key)
        results[key] = row
        while (results.size > LINK_CACHE_SIZE) results.remove(results.keys.first())
    }

    /** [channelId] で暗号文の行を見たことがあるか。[rows] と購読の状態に暗号文があれば覚える。 */
    private fun sawCiphertext(
        channelId: String, rows: Collection<Row>? = null, source: LinkedChannelSource.State? = null,
    ): Boolean {
        fun encrypted(candidates: Collection<Row>?) = candidates?.any { it.present("ciphertext") } == true
        if (source?.hasCiphertext == true || encrypted(rows) || encrypted(source?.rows?.values)) {
            ciphertextChannels.update { it + channelId }
        }
        return channelId in ciphertextChannels.value
    }

    /** [channelId] の購読がなく、上限まで使っていて空けられないか。 */
    private fun isFull(channelId: String): Boolean =
        channelId !in entries && entries.size >= maxChannels && entries.values.none { it.users == 0 }

    /** 購読を使い始める。上限まで使っていて空けられなければ `null`。 */
    private fun acquire(channelId: String): Entry? {
        if (channelId in denied.value) return null
        val entry = entries[channelId] ?: run {
            if (entries.size >= maxChannels && !closeIdle()) return null
            Entry(openSource(channelId)).also { entries[channelId] = it }
        }
        entry.release?.cancel()
        entry.release = null
        entry.idleSince = null
        entry.users++
        return entry
    }

    private fun release(channelId: String, entry: Entry) {
        if (--entry.users > 0 || entries[channelId] !== entry) return
        entry.idleSince = clock.markNow()
        entry.release = scope.launch {
            delay(releaseAfter)
            if (entry.users == 0 && entries[channelId] === entry) remove(channelId, entry)
        }
        vacancies.update { it + 1 }
    }

    /** 使う行がない購読のうち、いちばん前に使わなくなったものを閉じる。なければ `false`。 */
    private fun closeIdle(): Boolean {
        val idle = entries.entries.filter { it.value.users == 0 }
            .maxByOrNull { it.value.idleSince?.elapsedNow() ?: Duration.ZERO } ?: return false
        idle.value.release?.cancel()
        remove(idle.key, idle.value)
        return true
    }

    private fun remove(channelId: String, entry: Entry) {
        entries.remove(channelId)
        // 閉じたあとの取得は、改めて時間を数える。
        started.keys.removeAll { it.channelId == channelId }
        sawCiphertext(channelId, source = entry.source.state.value)
        discardRejected(channelId, entry.source.state.value)
        entry.source.close()
    }

    fun allow(ids: Set<String>) {
        denied.update { it - ids }
    }

    fun invalidate(ids: Set<String>) {
        denied.update { it + ids }
        ids.forEach { channelId ->
            entries[channelId]?.let {
                it.release?.cancel()
                remove(channelId, it)
            }
        }
        results.keys.removeAll { it.channelId in ids }
        vacancies.update { it + 1 }
    }

    fun refresh() {
        entries.values.toList().forEach { it.source.refresh() }
    }

    fun close() {
        val open = entries.values.toList()
        entries.clear()
        results.clear()
        started.clear()
        ciphertextChannels.value = emptySet()
        open.forEach {
            it.release?.cancel()
            it.source.close()
        }
    }
}
