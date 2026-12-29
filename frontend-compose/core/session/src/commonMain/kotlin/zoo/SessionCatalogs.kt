package zoo

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** 表示に使う連合先。投稿の許可は今回の確認結果に限る。 */
internal data class FederationStatus(val enabled: Boolean, val actor: String?) : ReadProjection

internal object FederationStatusResource : ReadResource<Unit, FederationStatus>("federation-status",
    object : ReadCodec<FederationStatus> {
        override val version = 1
        override fun decode(value: JsonElement) = value.jsonObject.let { row ->
            FederationStatus(row.getValue("enabled").jsonPrimitive.boolean, row.text("actor").ifBlank { null })
        }
        override fun encode(display: FederationStatus) =
            obj("enabled" to display.enabled, "actor" to display.actor).toString()
    }) {
    override fun path(params: Unit) = "/api/activitypub/status"
}

internal class AccountDirectory(val rows: List<Row>) : ReadProjection {
    val byUsername = rows.associateBy { it.text("username") }
}

/** メンションとアカウント絵文字が参照する三項目だけ。署名や認証情報を含む画像 URL は保存しない。 */
internal object MentionResource : ReadResource<Unit, AccountDirectory>("mention-profiles",
    object : ReadCodec<AccountDirectory> {
        override val version = 1
        override fun decode(value: JsonElement): AccountDirectory {
            val rows = value.jsonObject.getValue("accounts").confirmedRows().map { row ->
                val username = row.text("username")
                require(username.isNotBlank())
                obj("username" to username, "display_name" to row.text("display_name"),
                    "avatar_url" to row.text("avatar_url").ifBlank { null })
            }
            return AccountDirectory(rows)
        }

        override fun encode(display: AccountDirectory): String {
            val rows = display.rows.map { row ->
                val avatar = row.text("avatar_url").takeIf(::persistable)
                obj("username" to row.text("username"), "display_name" to row.text("display_name"), "avatar_url" to avatar)
            }
            return obj("accounts" to JsonArray(rows)).toString()
        }

        private fun persistable(input: String): Boolean {
            if (!input.startsWith("https://") || '?' in input || '#' in input) return false
            return publicUrl(input) != null
        }
    }) {
    override fun path(params: Unit) = "/api/emoji-accounts"
}
