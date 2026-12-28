package zoo.android

import android.content.Context
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.mutableStateOf
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlin.coroutines.ContinuationInterceptor
import zoo.*

/** 一つのインスタンスが一つのログイン世代。失効後は同じアカウントでも再利用しない。 */
class AccountReadStore private constructor(
    val account: ShareAccount,
    private val root: File,
    private val db: DisplayDatabase,
    private val io: CoroutineDispatcher,
) : DisplayReads {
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

    override fun belongsTo(config: zoo.Config) =
        config.apiBaseUrl == account.server && config.userId == account.userId

    override suspend fun <P, D : ReadProjection> restored(resource: ReadResource<P, D>, params: P) =
        withContext(io) { entry(resource, params) }

    /** 初回だけ IO 上で復元してから画面へ渡す。以降は同じ State を同期的に読む。 */
    @Synchronized override fun <P, D : ReadProjection> entry(resource: ReadResource<P, D>, params: P): Entry<P, D> {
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
    ) : DisplayEntry<D> {
        private val codec = resource.codec
        private val state = mutableStateOf(restore())
        override val value get() = state.value
        private var requests: SharedReadRequests<Long, ReadResult<D>?>? = null
        private val observers = mutableMapOf<Long, MutableList<(D?) -> Unit>>()
        private val changes = Mutex()
        private var generation = 0L
        @Volatile private var revision = 0L
        private val writeLock = Any()

        internal fun reset() { state.value = null }

        override suspend fun invalidate() {
            publishIfCurrent(null, false, null) {}
        }

        private val legacyKey get() = resource.legacyKey(account.server, account.userId)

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
                    if (current == null) importWindow(DisplayWindow.projection(slot, version, codec.encode(display), resource.startup))
                    display
                }
            } catch (_: Exception) { null }
        }

        private fun write(display: D) {
            val window = DisplayWindow.projection(slot, version, codec.encode(display), resource.startup)
            db.transaction {
                put(window)
                afterCommit(::cleanup)
            }
        }

        /** 保存中の再訪は応答を待つ。保存前の GET は別のウィンドウからでも引き継がない。 */
        override suspend fun <T : Any> readLatest(
            api: RequestApi, checkAccess: () -> Unit, project: suspend (D) -> T,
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
        override suspend fun <T> change(expected: Long, block: suspend () -> T): Pair<Long, T>? = changes.withLock {
            check(resource.policy is CachePolicy.Excluded)
            lifetime.ensureActive()
            if (expected != generation) return@withLock null
            val result = block()
            synchronized(this@AccountReadStore) {
                generation++
                revision++
            }
            generation to result
        }

        /** 最後の利用者が離れたときだけ通信を中断する。 */
        suspend fun refresh(api: RequestApi, transient: MutableState<D?>? = null): ReadResult<D>? =
            refresh(api) { transient?.value = it }

        override suspend fun refresh(
            api: RequestApi, displayDispatcher: CoroutineDispatcher, publish: (D?) -> Unit,
        ): ReadResult<D>? {
            require(api.config.apiBaseUrl == account.server && api.config.userId == account.userId)
            val dispatcher = currentCoroutineContext()[ContinuationInterceptor] ?: Dispatchers.Default
            val (shared, ticket) = synchronized(this@AccountReadStore) {
                lifetime.ensureActive()
                // ウィンドウの Job や Compose のフレーム時計をアカウントに保持しない。
                val shared = requests ?: SharedReadRequests<Long, ReadResult<D>?>(
                    CoroutineScope(dispatcher + lifetime),
                ).also { requests = it }
                observers.getOrPut(revision) { mutableListOf() }.add(publish)
                shared to revision
            }
            return try {
                shared.read(ticket) { fetch(api, ticket, displayDispatcher) }
            } finally {
                synchronized(this@AccountReadStore) {
                    observers[ticket]?.let { readers ->
                        readers.remove(publish)
                        if (readers.isEmpty()) observers.remove(ticket)
                    }
                }
            }
        }

        private suspend fun fetch(
            api: RequestApi, requestedRevision: Long, displayDispatcher: CoroutineDispatcher,
        ): ReadResult<D>? {
            var accepted: ReadResult<D>? = null
            val request = DisplayRead {
                var reusable = resource.policy == CachePolicy.Default
                val response = api.request(path, onNoStore = { reusable = false })
                val display = withContext(displayDispatcher) { codec.decode(response) }
                ReadResult(display, reusable)
            }
            try {
                // 復元済みの値は entry の State を通じて全窓が参照している。
                request.collect(
                    current = { lifetime.isActive && revision == requestedRevision },
                    onDenied = { publishIfCurrent(null, false, requestedRevision) {} },
                ) { result, _ ->
                    accepted = publishIfCurrent(result.display, result.reusable, requestedRevision) {}
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return null
            }
            return accepted
        }

        /** 書き込みの応答も GET と同じ表示・保存と失効の経路を通す。 */
        override suspend fun publish(display: D, reusable: Boolean, transient: (D?) -> Unit): ReadResult<D> =
            checkNotNull(publishIfCurrent(display, reusable, null, transient))

        private suspend fun publishIfCurrent(
            display: D?, reusable: Boolean, requestedRevision: Long?, transient: (D?) -> Unit,
        ): ReadResult<D>? {
            val job = currentCoroutineContext().job
            val accepted = synchronized(this@AccountReadStore) {
                job.ensureActive()
                lifetime.ensureActive()
                if (requestedRevision != null && requestedRevision != revision) return null
                // no-store でも画面の値が途切れないよう、呼び出し元への引き渡しと共有値の失効を同時に公開する。
                Snapshot.withMutableSnapshot {
                    transient(display.takeUnless { reusable })
                    observers[revision]?.toList()?.forEach { it(display.takeUnless { reusable }) }
                    state.value = display.takeIf { reusable }
                }
                ++revision
            }
            // 採用済みの結果は画面を閉じても保存する。失効・新しい応答と書き込みの順序をそろえる。
            withContext(NonCancellable + io) {
                synchronized(writeLock) {
                    if (lifetime.isActive && revision == accepted) {
                        try {
                            if (reusable) write(checkNotNull(display)) else discard()
                        } catch (_: Exception) {
                            if (!reusable) runCatching { discard() }
                        }
                    }
                }
            }
            return display?.let { ReadResult(it, reusable) }
        }
    }
}
