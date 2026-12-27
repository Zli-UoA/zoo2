package zoo.android

import android.content.Context
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.State
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.mutableStateOf
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import zoo.ZooApi

/** 永続化する項目を明示した表示モデルだけが実装する。HTTP 応答や Row を書く API は設けない。 */
internal sealed interface ReadProjection

internal interface ReadCodec<D : ReadProjection> {
    val version: Int
    fun decode(value: JsonElement): D
    fun encode(display: D): String
}

internal sealed interface CachePolicy {
    data object Default : CachePolicy
    data class Excluded(val reason: String) : CachePolicy {
        init { require(reason.isNotBlank()) }
    }
}

internal abstract class ReadResource<P, D : ReadProjection>(
    val id: String,
    val codec: ReadCodec<D>,
    val policy: CachePolicy = CachePolicy.Default,
) {
    /** 正規化した GET パス（ワークスペース、クエリを含む）を通信とキーで共用する。 */
    abstract fun path(params: P): String
    open fun legacyKey(account: ShareAccount): String? = null
}

/** 保存不可の応答は今の呼び出し元だけに渡し、次の画面の初期値にしない。 */
internal data class ReadResult<D : ReadProjection>(val display: D, val reusable: Boolean)

/** 一つのインスタンスが一つのログイン世代。失効後は同じアカウントでも再利用しない。 */
internal class AccountReadStore private constructor(
    val account: ShareAccount,
    private val root: File,
    private val db: DisplayDatabase,
    private val io: CoroutineDispatcher,
) {
    companion object {
        val process = Registry()
    }

    class Registry(private val io: CoroutineDispatcher = Dispatchers.IO) {
        private val stores = mutableMapOf<File, AccountReadStore>()

        @Synchronized fun open(context: Context, account: ShareAccount): AccountReadStore {
            val root = accountCacheDirectory(context, account.server, account.userId)
            return stores.getOrPut(root) { AccountReadStore(account, root, DisplayDatabase.open(context, account), io) }
        }

        @Synchronized fun logout(owner: AccountReadStore, erase: Boolean = true) {
            if (stores[owner.root] !== owner) return
            stores.remove(owner.root)
            owner.invalidate()
            owner.db.close(erase || owner.eraseRequested)
        }
    }

    private val oldReads = AccountCache(root.resolve("reads"))
    private val legacy = AccountCache(root)
    private val lifetime = SupervisorJob()
    private data class Key(val resourceId: String, val path: String, val schemaVersion: Int) {
        // 一つのパスには最新版だけを残す。版は保存値の先頭で検査し、不一致ならその場で捨てる。
        val slot get() = "${resourceId.length}:$resourceId:$path"
        val header get() = "v$schemaVersion\n"
    }
    private val entries = mutableMapOf<Key, Entry<*, *>>()
    private class Flight<D : ReadProjection>(val request: Deferred<ReadResult<D>?>) {
        val observers = mutableListOf<(D?) -> Unit>()
    }

    @Volatile private var eraseRequested = false

    fun beginLogout() {
        eraseRequested = true
        stopWrites()
    }

    fun stopWrites() {
        db.stopWrites()
        lifetime.cancel()
    }

    @Synchronized private fun invalidate() {
        lifetime.cancel()
        entries.values.forEach { it.reset() }
        entries.clear()
    }

    /** 初回だけ IO 上で復元してから画面へ渡す。以降は同じ State を同期的に読む。 */
    @Synchronized fun <P, D : ReadProjection> entry(resource: ReadResource<P, D>, params: P): Entry<P, D> {
        check(lifetime.isActive)
        val path = resource.path(params)
        val key = Key(resource.id, path, resource.codec.version)
        val entry = entries.getOrPut(key) { Entry(resource, path, key.slot, key.header) }
        check(entry.resource === resource) { "Duplicate read resource id" }
        @Suppress("UNCHECKED_CAST")
        return entry as Entry<P, D>
    }

    inner class Entry<P, D : ReadProjection> internal constructor(
        val resource: ReadResource<P, D>,
        private val path: String,
        private val key: String,
        private val version: String,
    ) : State<D?> {
        private val codec = resource.codec
        private val state = mutableStateOf(restore())
        override val value get() = state.value
        private var flight: Flight<D>? = null
        private val changes = Mutex()
        private var generation = 0L
        @Volatile private var revision = 0L
        private val writeLock = Any()

        internal fun reset() { state.value = null }

        private val legacyKey get() = resource.legacyKey(account)

        private val slot get() = "read:$key"

        private fun cleanup() {
            oldReads.delete(key)
            legacyKey?.let(legacy::delete)
        }

        private fun discard() {
            db.transaction {
                delete(slot)
                afterCommit(::cleanup)
            }
        }

        private fun restore(): D? {
            if (resource.policy is CachePolicy.Excluded) {
                runCatching { discard() }
                return null
            }
            return try {
                db.transaction {
                    val current = read(slot)
                    if (current == null && meta("m:$slot") != null) {
                        afterCommit(::cleanup)
                        return@transaction null
                    }
                    val raw = current ?: oldReads.read(key)
                    val value = raw ?: legacyKey?.let(legacy::read) ?: return@transaction null
                    afterCommit(::cleanup)
                    val display = try {
                        if (raw != null) require(value.startsWith(version))
                        codec.decode(Json.parseToJsonElement(if (raw == null) value else value.removePrefix(version)))
                    } catch (_: Exception) {
                        delete(slot)
                        return@transaction null
                    }
                    if (current == null) importWindow(DisplayWindow.projection(slot, version, codec.encode(display)))
                    display
                }
            } catch (_: Exception) { null }
        }

        private fun write(display: D) {
            val window = DisplayWindow.projection(slot, version, codec.encode(display))
            db.transaction {
                put(window)
                afterCommit(::cleanup)
            }
        }

        /** 保存中の再訪は応答を待つ。保存前の GET は別のウィンドウからでも引き継がない。 */
        suspend fun <T : Any> readLatest(
            api: ZooApi, checkAccess: () -> Unit, project: suspend (D) -> T,
        ): Pair<Long, T> {
            while (true) {
                val started = changes.withLock { generation }
                checkAccess()
                val result = refresh(api)
                val value = result?.let { project(it.display) }
                if (changes.withLock { generation == started }) {
                    lifetime.ensureActive()
                    checkAccess()
                    return started to checkNotNull(value)
                }
            }
        }

        /** 永続化しない管理設定の変更。処理中の GET が遅れても新しい読み取りに影響させない。 */
        suspend fun <T> change(expected: Long, block: suspend () -> T): Pair<Long, T>? = changes.withLock {
            check(resource.policy is CachePolicy.Excluded)
            lifetime.ensureActive()
            if (expected != generation) return@withLock null
            val result = block()
            synchronized(this@AccountReadStore) {
                generation++
                revision++
                flight = null
            }
            generation to result
        }

        /** 最後の利用者が離れたときだけ通信を中断する。 */
        suspend fun refresh(api: ZooApi, transient: MutableState<D?>? = null): ReadResult<D>? =
            refresh(api) { transient?.value = it }

        suspend fun refresh(
            api: ZooApi, displayDispatcher: CoroutineDispatcher = Dispatchers.Default, publish: (D?) -> Unit,
        ): ReadResult<D>? {
            require(api.config.apiBaseUrl == account.server && api.config.userId == account.userId)
            val context = currentCoroutineContext()
            val active = synchronized(this@AccountReadStore) {
                val shared = flight ?: run {
                    val requestedRevision = revision
                    val request = CoroutineScope(context + lifetime).async(start = CoroutineStart.LAZY) {
                        fetch(api, requestedRevision, displayDispatcher)
                    }
                    Flight(request).also { flight = it }
                }
                shared.observers.add(publish)
                shared
            }
            return try {
                active.request.await()
            } finally {
                synchronized(this@AccountReadStore) {
                    active.observers.remove(publish)
                    if (active.observers.isEmpty()) {
                        if (flight === active) flight = null
                        active.request.cancel()
                    }
                }
            }
        }

        private suspend fun fetch(
            api: ZooApi, requestedRevision: Long, displayDispatcher: CoroutineDispatcher,
        ): ReadResult<D>? {
            var reusable = resource.policy == CachePolicy.Default
            val display = try {
                val result = api.request(path, onNoStore = { reusable = false })
                withContext(displayDispatcher) { codec.decode(result) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return null
            }
            return publishIfCurrent(display, reusable, requestedRevision) {}
        }

        /** 書き込みの応答も GET と同じ表示・保存と失効の経路を通す。 */
        suspend fun publish(display: D, reusable: Boolean, transient: (D?) -> Unit = {}): ReadResult<D> =
            checkNotNull(publishIfCurrent(display, reusable, null, transient))

        private suspend fun publishIfCurrent(
            display: D, reusable: Boolean, requestedRevision: Long?, transient: (D?) -> Unit,
        ): ReadResult<D>? {
            val job = currentCoroutineContext().job
            val accepted = synchronized(this@AccountReadStore) {
                job.ensureActive()
                lifetime.ensureActive()
                if (requestedRevision != null && requestedRevision != revision) return null
                // no-store でも画面の値が途切れないよう、呼び出し元への引き渡しと共有値の失効を同時に公開する。
                Snapshot.withMutableSnapshot {
                    transient(display.takeUnless { reusable })
                    flight?.observers?.forEach { it(display.takeUnless { reusable }) }
                    state.value = display.takeIf { reusable }
                }
                ++revision
            }
            // 採用済みの結果は画面を閉じても保存する。失効・新しい応答と書き込みの順序をそろえる。
            withContext(NonCancellable + io) {
                synchronized(writeLock) {
                    if (lifetime.isActive && revision == accepted) {
                        try {
                            if (reusable) write(display) else discard()
                        } catch (_: Exception) {
                            if (!reusable) runCatching { discard() }
                        }
                    }
                }
            }
            return ReadResult(display, reusable)
        }
    }
}
