package zoo

import androidx.compose.runtime.State
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement

/** 永続化する項目を明示した表示モデルだけが実装する。HTTP 応答や Row を書く API は設けない。 */
sealed interface ReadProjection

data class ThemeTopicDefinition(val prefix: String, val name: String)
data class TopicRegistry(val topics: List<ThemeTopicDefinition>) : ReadProjection
data class AdminDisplay(val value: JsonElement) : ReadProjection

interface ReadCodec<D : ReadProjection> {
    val version: Int
    fun decode(value: JsonElement): D
    fun encode(display: D): String
}

sealed interface CachePolicy {
    data object Default : CachePolicy
    data class Excluded(val reason: String) : CachePolicy {
        init { require(reason.isNotBlank()) }
    }
}

abstract class ReadResource<P, D : ReadProjection>(
    val id: String,
    val codec: ReadCodec<D>,
    val policy: CachePolicy = CachePolicy.Default,
) {
    /** 起動時に欠かせない設定だけを容量による追い出しから保護する。 */
    open val startup = false
    /** 正規化した GET パス（ワークスペース、クエリを含む）を通信とキーで共用する。 */
    abstract fun path(params: P): String
    open fun legacyKey(server: String, userId: String): String? = null
}

/** 保存不可の応答は今の呼び出し元だけに渡し、次の画面の初期値にしない。 */
data class ReadResult<D : ReadProjection>(val display: D, val reusable: Boolean)

interface DisplayReads {
    fun belongsTo(config: Config): Boolean
    suspend fun <P, D : ReadProjection> restored(resource: ReadResource<P, D>, params: P): DisplayEntry<D>
    fun <P, D : ReadProjection> entry(resource: ReadResource<P, D>, params: P): DisplayEntry<D>
}

/** 複数の窓に変更・失効だけを伝える。保存禁止の本文を再配信しない。 */
data class ReadGeneration(val number: Long = 0, val denied: Boolean = false)

interface DisplayEntry<D : ReadProjection> : State<D?> {
    val generation: StateFlow<ReadGeneration>
    suspend fun invalidate()
    suspend fun <T : Any> readLatest(
        api: RequestApi, checkAccess: () -> Unit, connection: () -> Long = { 0L }, project: suspend (D) -> T,
    ): Pair<Long, T>

    suspend fun <T> change(expected: Long, block: suspend () -> T): Pair<Long, T>?
    suspend fun refresh(
        api: RequestApi, displayDispatcher: CoroutineDispatcher = Dispatchers.Default,
        connection: () -> Long = { 0L }, publish: (D?) -> Unit,
    ): ReadResult<D>?

    suspend fun publish(display: D, reusable: Boolean, transient: (D?) -> Unit = {}): ReadResult<D>
}
