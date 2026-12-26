package zoo.android

import android.content.Context
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.State
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.mutableStateOf
import java.io.File
import kotlinx.coroutines.*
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
    private val io: CoroutineDispatcher,
) {
    companion object {
        val process = Registry()
    }

    class Registry(private val io: CoroutineDispatcher = Dispatchers.IO) {
        private val stores = mutableMapOf<File, AccountReadStore>()

        @Synchronized fun open(context: Context, account: ShareAccount): AccountReadStore {
            val root = accountCacheDirectory(context, account.server, account.userId)
            return stores.getOrPut(root) { AccountReadStore(account, root, io) }
        }

        @Synchronized fun logout(owner: AccountReadStore) {
            if (stores[owner.root] !== owner) return
            stores.remove(owner.root)
            owner.invalidate()
            owner.disk.clear()
        }
    }

    private val disk = AccountCache(root.resolve("reads"))
    private val legacy = AccountCache(root)
    private val lifetime = SupervisorJob()
    private data class Key(val resourceId: String, val path: String, val schemaVersion: Int) {
        // 一つのパスには最新版だけを残す。版はファイルの先頭で検査し、不一致ならその場で捨てる。
        val slot get() = "${resourceId.length}:$resourceId:$path"
        val header get() = "v$schemaVersion\n"
    }
    private val entries = mutableMapOf<Key, Entry<*, *>>()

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
        private var flight: Deferred<ReadResult<D>?>? = null
        private val observers = mutableListOf<(D?) -> Unit>()
        @Volatile private var revision = 0L
        private val writeLock = Any()

        internal fun reset() { state.value = null }

        private val legacyKey get() = resource.legacyKey(account)

        private fun discard() {
            disk.delete(key)
            legacyKey?.let(legacy::delete)
        }

        private fun restore(): D? {
            if (resource.policy is CachePolicy.Excluded) {
                discard()
                return null
            }
            val raw = try { disk.read(key) } catch (_: Exception) { return null }
            if (raw != null) {
                legacyKey?.let(legacy::delete)
                return try {
                    require(raw.startsWith(version))
                    codec.decode(Json.parseToJsonElement(raw.removePrefix(version)))
                } catch (_: Exception) {
                    disk.delete(key)
                    null
                }
            }
            val old = legacyKey ?: return null
            val saved = try { legacy.read(old) } catch (_: Exception) { return null } ?: return null
            val display = try {
                codec.decode(Json.parseToJsonElement(saved))
            } catch (_: Exception) {
                legacy.delete(old)
                return null
            }
            // 移行できなくても今回は復元値を使い、次回起動時に旧版から再試行する。
            try { write(display) } catch (_: Exception) { return display }
            return display
        }

        private fun write(display: D) {
            disk.write(key, version + codec.encode(display))
            legacyKey?.let(legacy::delete)
        }

        /** 最後の利用者が離れたときだけ通信を中断する。 */
        suspend fun refresh(api: ZooApi, transient: MutableState<D?>? = null): ReadResult<D>? =
            refresh(api) { transient?.value = it }

        suspend fun refresh(api: ZooApi, publish: (D?) -> Unit): ReadResult<D>? {
            require(api.config.apiBaseUrl == account.server && api.config.userId == account.userId)
            val context = currentCoroutineContext()
            val request = synchronized(this@AccountReadStore) {
                observers.add(publish)
                flight ?: CoroutineScope(context + lifetime).async(start = CoroutineStart.LAZY) {
                    fetch(api)
                }.also { flight = it }
            }
            return try {
                request.await()
            } finally {
                synchronized(this@AccountReadStore) {
                    observers.remove(publish)
                    if (observers.isEmpty()) {
                        flight = null
                        request.cancel()
                    }
                }
            }
        }

        private suspend fun fetch(api: ZooApi): ReadResult<D>? {
            var reusable = resource.policy == CachePolicy.Default
            val display = try {
                codec.decode(api.request(path, onNoStore = { reusable = false }))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                return null
            }
            return publish(display, reusable)
        }

        /** 書き込みの応答も GET と同じ表示・保存と失効の経路を通す。 */
        suspend fun publish(display: D, reusable: Boolean, transient: (D?) -> Unit = {}): ReadResult<D> {
            val job = currentCoroutineContext().job
            val accepted = synchronized(this@AccountReadStore) {
                job.ensureActive()
                lifetime.ensureActive()
                // no-store でも画面の値が途切れないよう、呼び出し元への引き渡しと共有値の失効を同時に公開する。
                Snapshot.withMutableSnapshot {
                    transient(display.takeUnless { reusable })
                    observers.forEach { it(display.takeUnless { reusable }) }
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
                            disk.delete(key)
                        }
                    }
                }
            }
            return ReadResult(display, reusable)
        }
    }
}
