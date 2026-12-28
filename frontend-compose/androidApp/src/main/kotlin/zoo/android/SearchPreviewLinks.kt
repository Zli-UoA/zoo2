package zoo.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.setValue
import zoo.android.ui.TimelineItem
import zoo.PreviewData
import zoo.Row
import zoo.flag
import zoo.nested
import zoo.text
import zoo.present
import zoo.timestampMillis

/** 表示行の準備中に必要な絵文字と検索用の更新日時を取り出し、受理した結果だけを索引に反映する。 */
internal class PreparedEntry(row: Row, item: TimelineItem) {
    val emojiNames = row.nested("display_data").nested("emojis").keys
    val preview = if (item.postHeader == null) SearchPreviewUpdate(row, item.link) else null
}

internal class SearchPreviewUpdate(message: Row, link: String?) {
    val key = message.text("channel_id") to message.text("id")
    val url = link?.takeUnless { message.present("deleted_at") || message.present("ciphertext") }
    val version = url?.let { revision(message) }
}

/** Keep URLs already classified from full messages, even after their channel subscription closes. */
internal class SearchPreviewLinks(private val limit: Int = 512) {
    private data class Link(val revision: Long, val url: String)

    private val links = linkedMapOf<Pair<String, String>, Link>()
    private var generation by mutableLongStateOf(0L)

    fun remember(update: SearchPreviewUpdate) {
        val key = update.key
        val previous = links.remove(key)
        val revision = update.version
        val url = update.url
        if (url == null || key.first.isBlank() || key.second.isBlank() || revision == null) {
            if (previous != null) generation++
            return
        }
        val next = Link(revision, url)
        links[key] = next
        if (previous != next) generation++
        if (links.size > limit) links.remove(links.keys.first())
    }

    fun cached(hit: Row, current: Row? = null): String? =
        links[hit.text("channel_id") to hit.text("id")]?.takeIf { valid(hit, current, it.revision) }?.url

    /** Main で既存のキャッシュだけを見る。渡すのは不変の行とカードで、購読や外部取得は始めない。 */
    fun snapshot(
        hits: List<Row>, messages: (String) -> List<Row>, preview: (String) -> PreviewData?,
    ): SearchLinkSnapshot {
        val cards = mutableMapOf<Pair<String, String>, SearchLinkSnapshot.Card>()
        val channels = mutableMapOf<String, List<Row>>()
        if (links.isNotEmpty()) for (hit in hits) {
            if (!hit.containsKey("updated_at") || hit.text("kind") in setOf("file", "note")) continue
            val key = hit.text("channel_id") to hit.text("id")
            val link = links[key] ?: continue
            val card = preview(link.url) ?: continue
            channels.getOrPut(key.first) { messages(key.first) }
            cards[key] = SearchLinkSnapshot.Card(link.revision, link.url, card)
        }
        return SearchLinkSnapshot(generation, cards, channels)
    }

    fun remove(channelId: String, messageId: String) {
        if (links.remove(channelId to messageId) != null) generation++
    }

    fun removeMessage(messageId: String) {
        if (links.keys.removeAll { it.second == messageId }) generation++
    }

}

internal class SearchLinkSnapshot(
    val generation: Long,
    private val cards: Map<Pair<String, String>, Card>,
    private val channels: Map<String, List<Row>>,
) {
    val hasCards get() = cards.isNotEmpty()
    class Card(val revision: Long, val url: String, val preview: PreviewData)

    /** チャンネルごとの索引は表示変換側で一度だけ作る。 */
    fun resolve(): (Row) -> Card? {
        val indexed = channels.mapValues { (_, rows) -> rows.associateBy { it.text("id") } }
        return { hit ->
            val channel = hit.text("channel_id")
            val id = hit.text("id")
            cards[channel to id]?.takeIf { valid(hit, indexed[channel]?.get(id), it.revision) }
        }
    }
}

private fun valid(hit: Row, current: Row?, version: Long): Boolean =
    hit.containsKey("updated_at") && revision(hit) == version &&
        (current == null || !current.present("deleted_at") && !current.present("ciphertext") && revision(current) == version)

private fun revision(row: Row): Long? =
    timestampMillis(row.text("updated_at").ifBlank { row.text("created_at") })

internal fun searchChannelVisible(channel: Row, member: Boolean, guest: Boolean, encrypted: Boolean): Boolean =
    !channel.present("deleted_at") && !encrypted && (member || (!guest && !channel.flag("is_private")))
