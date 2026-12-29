package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.isActive
import kotlinx.serialization.json.*

data class EditableProfile(val name: String, val summary: String, val hint: String?) : ReadProjection

internal object EditableProfileResource : ReadResource<Unit, EditableProfile>("editable-profile",
    object : ReadCodec<EditableProfile> {
        override val version = 1
        override fun decode(value: JsonElement): EditableProfile {
            val row = value.jsonObject
            fun field(name: String) = row.getValue(name).jsonPrimitive.also { require(it.isString) }.content
            return EditableProfile(field("display_name"), field("summary"), row.text("default_display_name").ifBlank { null })
        }
        override fun encode(display: EditableProfile) = obj("display_name" to display.name, "summary" to display.summary,
            "default_display_name" to display.hint).toString()
    }) {
    override fun path(params: Unit) = "/api/activitypub/profile"
}

internal data class SearchEnginePreference(val engine: String) : ReadProjection

internal object SearchEngineResource : ReadResource<Unit, SearchEnginePreference>("search-engine",
    object : ReadCodec<SearchEnginePreference> {
        override val version = 1
        override fun decode(value: JsonElement): SearchEnginePreference {
            val engine = value.jsonObject.text("search_engine")
            require(engine in searchEngines)
            return SearchEnginePreference(engine)
        }
        override fun encode(display: SearchEnginePreference) = obj("search_engine" to display.engine).toString()
    }) {
    override fun path(params: Unit) = "/api/users/me/preferences"
}

/** 同じ端末のアカウント用ストアを使い、初回復元を GET の開始条件にしない。 */
internal suspend fun <D : ReadProjection> Session.readProjection(
    resource: ReadResource<Unit, D>, revision: Long, refresh: Boolean, restore: Boolean,
    current: () -> Boolean, denied: () -> Unit, publish: (D, DisplayOrigin) -> Unit,
) {
    val connection = networkRevision
    val store = platform.displayReads?.takeIf { it.belongsTo(config) }
    fun valid() = scope.isActive && current() && networkRevision == connection
    val request = DisplayRead(
        saved = if (store == null || !restore || resource.policy != CachePolicy.Default) null else ({
            store.restored(resource, Unit).value?.let { ReadResult(it, true) }
        }),
        latest = {
            val response = displayResponse(resource.path(Unit), revision)
            ReadResult(prepareDisplay { resource.codec.decode(response.body) },
                response.reusable && resource.policy == CachePolicy.Default)
        },
    )
    request.collect(::valid, refresh = refresh, onDenied = {
        denied()
        storeProjection(resource, null, ::valid)
    }) { result, origin ->
        publish(result.display, origin)
        if (origin == DisplayOrigin.Current) storeProjection(resource, result.display.takeIf { result.reusable }, ::valid)
    }
}

internal suspend fun <D : ReadProjection> Session.storeProjection(
    resource: ReadResource<Unit, D>, display: D?, current: () -> Boolean = { true },
) {
    val store = platform.displayReads?.takeIf { it.belongsTo(config) } ?: return
    try {
        // 表示済みの結果は、初回の DB 読み込み中に画面を閉じても保存する。ログアウトと新しい編集を優先する。
        withContext(NonCancellable) {
            val entry = store.restored(resource, Unit)
            if (!scope.isActive || !current()) return@withContext
            if (display == null || resource.policy != CachePolicy.Default) entry.invalidate()
            else entry.publish(display, reusable = true)
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        // 保存先の障害で、受理済みの取得結果や書き込みを取り消さない。
    }
}
