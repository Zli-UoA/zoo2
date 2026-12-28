package zoo.android

import android.content.Context
import kotlinx.serialization.json.*
import zoo.android.ui.ThemeTopic
import zoo.android.ui.ThemeTopicFolderState
import zoo.android.ui.themeTopicFolderPreferenceKey
import zoo.obj

internal data class TopicRegistry(val topics: List<ThemeTopic>) : ReadProjection

private object TopicCodec : ReadCodec<TopicRegistry> {
    override val version = 1

    override fun decode(value: JsonElement): TopicRegistry {
        fun JsonObject.field(key: String) = getValue(key).jsonPrimitive.let {
            require(it.isString && it.content.isNotBlank())
            it.content
        }
        // 壊れた配列を「全件削除」に変換しない。
        return TopicRegistry(value.jsonObject.getValue("topics").jsonArray.map {
            ThemeTopic(it.jsonObject.field("prefix"), it.jsonObject.field("name"))
        })
    }

    override fun encode(display: TopicRegistry) = obj("topics" to JsonArray(display.topics.map {
        obj("prefix" to it.prefix, "name" to it.name)
    })).toString()
}

internal object ThemeTopics : ReadResource<Unit, TopicRegistry>("theme-topics", TopicCodec) {
    override fun path(params: Unit) = "/api/workspace/theme-topics"
    override fun legacyKey(account: ShareAccount) = "zoo-compose:theme-topics:v1:${account.server}:${account.userId}"
}

/** アカウントを画面へ公開する前に IO 上で開き、接続後もこのまま引き継ぐ。 */
internal class AccountFolders(context: Context, val account: ShareAccount) {
    var startupList: StartupChannelRows? = null
    val store = AccountReadStore.process.open(context, account)
    val registry = store.entry(ThemeTopics, Unit)
    fun beginLogout() = store.beginLogout()
    fun stopWrites() = store.stopWrites()
    fun expire() = AccountReadStore.process.logout(store, erase = false)
    fun logout() = AccountReadStore.process.logout(store)
    val topics get() = registry.value?.topics.orEmpty()
    val expansion = ThemeTopicFolderState(
        context.getSharedPreferences("preferences", 0),
        themeTopicFolderPreferenceKey(account.server, account.userId),
    )
}
