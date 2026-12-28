package zoo

import io.ktor.http.encodeURLParameter
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** 著者と先頭ページは一組。成功した片方だけを次の要求に持ち越さない。 */
internal class ProfilePage(val account: Row, val posts: List<Row>)

internal fun Session.readProfilePage(
    actor: String, path: String, generation: Long, restore: Boolean,
): DisplayRead<ProfilePage> = DisplayRead(
    saved = if (!restore) null else ({
        val page = platform.readActivityPubDisplay(ActivityPubDisplay.profilePosts(actor))
        // 旧版には著者だけの別の窓がある。新形式では同じ書き込みからだけ取り出す。
        val account = if ("account" in page) page.nested("account")
            else if (page.text("actor") == actor) platform.readActivityPubDisplay(ActivityPubDisplay.profile(actor))
            else obj()
        if (page.text("actor") == actor && account.text("id") == actor) {
            prepareDisplay { ProfilePage(account, page.getValue("posts").confirmedRows()) }
        } else null
    }),
    latest = {
        val (account, posts) = DisplayRead.parallel({
            val row = readActivityPub("/api/activitypub/accounts?actor=${actor.encodeURLParameter()}", generation).jsonObject
            require(row.text("id") == actor)
            row
        }, {
            val response = readActivityPub(path, generation)
            prepareDisplay { response.confirmedRows() }
        })
        ProfilePage(account, posts)
    },
)

internal fun ProfilePage.savedAccount() = JsonObject(account - "following")
