package zoo.android

import kotlinx.serialization.json.*
import zoo.android.ui.ThemeTopic
import zoo.android.ui.ThemeTopicFolderState
import zoo.obj

data class TopicRegistry(val topics: List<ThemeTopic>) : ReadProjection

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

object ThemeTopics : ReadResource<Unit, TopicRegistry>("theme-topics", TopicCodec) {
    override fun path(params: Unit) = "/api/workspace/theme-topics"
    override fun legacyKey(account: ShareAccount) = "zoo-compose:theme-topics:v1:${account.server}:${account.userId}"
}

interface FolderState {
    val account: ShareAccount
    var startupList: StartupChannelRows?
    val store: DisplayReads
    val registry: DisplayEntry<TopicRegistry>
    val topics: List<ThemeTopic>
    val expansion: ThemeTopicFolderState
}
