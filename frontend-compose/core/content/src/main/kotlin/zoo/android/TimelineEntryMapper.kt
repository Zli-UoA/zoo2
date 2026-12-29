package zoo.android

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import zoo.*
import zoo.android.ui.*

private val interactionFields = setOf("reactions", "likes", "reposts", "reposted")

fun postInteractionIndex(vararg feeds: List<Row>): Map<String, Row> = buildMap {
    for (rows in feeds) for (row in rows) {
        val post = row.nested("post").ifEmpty { row }
        val display = row.nested("display").ifEmpty { post }
        if (display.present("reposted") || display.present("reactions")) {
            val id = post.text("id")
            put(id, JsonObject(get(id).orEmpty() + display.filterKeys { it in interactionFields }))
        }
    }
}

/** 削除済みを除いた時系列の行から、親ごとに最初に返信した順で重複なく拾う。件数は親の display_data を使う。 */
fun conversationEntries(
    displayed: List<Row>, synced: List<Row>, users: Map<String, Row>, base: String, entry: (Row) -> TimelineItem,
): List<TimelineItem> {
    val byParent = mutableMapOf<String, MutableMap<String, ReplyParticipant>>()
    for (row in synced) {
        val parent = row.text("parent_id")
        if (parent.isEmpty()) continue
        val id = row.text("user_id")
        val participants = byParent.getOrPut(parent) { linkedMapOf() }
        if (id.isBlank() || id in participants || participants.size >= ReplyDesign.maxParticipants) continue
        val author = row.nested("display_data").nested("author")
        val user = users[id]
        val name = user?.dmUserName() ?: author.dmUserName() ?: continue
        participants[id] = ReplyParticipant(name, timelineAvatarUrl(base, author, user))
    }
    return displayed.map { row ->
        val item = entry(row)
        // 親の本文を再利用した時も、返信の削除やページ切り替えで範囲外になった参加者は残さない。
        val participants = if (item.replyCount > 0) byParent[item.id]?.values?.toList().orEmpty() else emptyList()
        if (participants != item.replyParticipants) item.copy(replyParticipants = participants)
        else item
    }
}

class TimelineEntryMapper(
    private val base: String,
    private val userId: String,
    private val timeLabel: (String) -> String,
    private val dayLabel: (String) -> String,
    private val workspaceEmojiIndex: Map<String, String> = emptyMap(),
    private val instanceColors: Map<String, Int?> = emptyMap(),
    /** 名前のない添付・メディアの表示名（表示言語の「画像」「動画」。`translatedTimelineMediaName`）。 */
    private val mediaName: (TimelineMediaKind) -> String,
) {
    private fun dateTime(createdAt: String, time: String = timeLabel(createdAt)): String =
        listOf(dayLabel(createdAt).substringAfter('/'), time).filter { it.isNotBlank() }.joinToString(" ")

    private fun reactionImages(values: List<String>, emoji: Map<String, TimelineMedia>) =
        values.associateWith { emoji[it]?.url ?: workspaceEmojiIndex[it] }

    /** 通常メッセージのリアクションだけが変わった場合にも、初回と同じ集約と画像解決を使う。 */
    fun updateReactions(item: TimelineItem, reactions: List<Row>, users: Map<String, Row>): TimelineItem? {
        // 未取得の絵文字があれば、本文や引用を含めて取得の要否を判定し直す。
        if (item.needsWorkspaceEmoji) return null
        val images = reactionImages(reactions.map { it.text("emoji") }, item.emoji)
        val badges = messageReactions(reactions, users, images)
        return item.copy(reactions = badges, needsWorkspaceEmoji = badges.hasMissingEmoji())
    }

    private fun List<TimelineReaction>.hasMissingEmoji() = any { it.image == null && isWorkspaceEmojiCandidate(it.value) }

    private fun messageReactions(
        reactions: List<Row>, users: Map<String, Row>, reactionEmoji: Map<String, String?>,
    ): List<TimelineReaction> {
        return reactions.groupBy { it.text("emoji") }.map { (value, rows) ->
            val (label, image) = timelineReactionEmoji(base, value, reactionEmoji)
            val accountName = accountEmojiName(value)
            val reactionImage = if (accountName == null) image else {
                val account = users.values.firstOrNull { it.text("user_name") == accountName }
                account?.let { timelineAvatarUrl(base, it) }
            }
            val selected = rows.any { it.text("user_id") == userId }
            TimelineReaction(value, label, rows.size.toString(), selected, reactionImage,
                canToggle = timelineReactionCanToggle(value, selected, canReact = true, post = false))
        }
    }

    fun entry(
        row: Row, users: Map<String, Row>, attachments: List<Row> = emptyList(),
        reactions: List<Row> = emptyList(), writable: Boolean = false,
        allowPreview: Boolean = true, unknownAuthor: String = "Zoo", embeddedParent: Boolean = false,
        canForward: Boolean = false, mentionUsernames: Set<String>? = null,
        parentDisplay: (String) -> Row? = { null },
    ): TimelineItem {
        val post = row.nested("post")
        val data = post.takeIf { it.isNotEmpty() } ?: row
        val display = row.nested("display")
        val isPost = post.isNotEmpty() || data.present("visibility")
        val id = data.text("id").ifBlank { data.text("user_id") }
        val name = data.text("display_name").ifBlank {
            users[data.text("user_id")]?.dmUserName()
                ?: data.nested("display_data").nested("author").dmUserName()
                ?: data.text("user_name").ifBlank { unknownAuthor }
        }
        val quoteRow = data.nested("quote")
        val original = quoteRow.nested("post")
        val quoteUri = publicUrl(quoteRow.text("uri"))?.toString()
        val quote = quoteUri?.let { uri ->
            TimelineQuote(
                uri, original.text("id").takeIf { it.isNotBlank() },
                original.text("display_name").ifBlank { original.text("user_name") },
                original.text("content"), distinctTimelineMedia(original.array("media").rows().mapNotNull(::postMedia)),
                displayEmoji(original, original, original.text("content"), isPost = true),
                avatar = timelineAvatarUrl(base, original, users[original.text("user_id")]),
                remoteHost = remoteHost(original),
                authorEmojis = timelineActorEmojis(base, original.array("actor_emojis").rows()),
                local = quoteRow.flag("local"),
                dateTime = original.text("created_at").takeIf { it.isNotBlank() }?.let { dateTime(it) }.orEmpty(),
                handle = quoteHandle(original.text("user_name"), if (original.flag("remote")) original.text("user_id") else uri),
            )
        }
        val body = data.text("content").let { content ->
            // Local bodies also populate the editor. Only received posts have a federation fallback.
            if (quote != null && data.flag("remote")) homeQuoteComment(content, quoteRow.text("uri")) else content
        }
        val richContent = if (!isPost && !data.present("ciphertext")) messageRichContent(data) else EntryRichContent()
        val metadata = display.ifEmpty { data }
        val emojiBodies = richContent.blocks.asSequence().flatMap { it.displayedText() }.toList()
        val visibleBody = if (richContent.hidesBody) "" else body
        val emoji = if (allowPreview && !data.present("ciphertext")) displayEmoji(data, metadata, visibleBody, isPost, emojiBodies) else emptyMap()
        val reactionEmoji = if (allowPreview && !data.present("ciphertext")) {
            val values = if (isPost) metadata.array("reactions").rows().map { it.text("reaction") }
            else reactions.map { it.text("emoji") }
            reactionImages(values, emoji)
        } else emptyMap()
        val badges = if (isPost) metadata.array("reactions").rows().map {
            val value = it.text("reaction")
            val icon = it.nested("emoji")
            val (label, fallback) = timelineReactionEmoji(base, value, reactionEmoji)
            TimelineReaction(value, label, it.text("count"), it.flag("selected"),
                timelineEmojiUrl(base, icon) ?: fallback, imageId(icon.text("image_id")),
                canToggle = timelineReactionCanToggle(value, it.flag("selected"), it.text("can_react") != "false", post = true))
        } else messageReactions(reactions, users, reactionEmoji)
        val fileRows = (attachments + metadata.array("attachments").rows()).distinctBy { it.text("id") }
        val attachmentMedia = if (allowPreview && !data.present("ciphertext")) fileRows.mapNotNull { timelineAttachmentMedia(it, mediaName) }
        else emptyList()
        val previewIds = attachmentMedia.mapNotNull { it.attachmentId }.toSet()
        val files = fileRows.filterNot { it.text("id") in previewIds }.map { it.text("id") to it.text("file_name") }
        val pdfFiles = fileRows.filter { it.text("content_type").substringBefore(';').trim().equals("application/pdf", true) }
            .mapTo(mutableSetOf()) { it.text("id") }
        val postMedia = data.array("media").rows().mapNotNull(::postMedia)
        // A channel-linked post exposes its attachments through both representations.
        val media = if (isPost && fileRows.isNotEmpty()) {
            val originals = data.array("media").rows().toMutableList()
            distinctTimelineMedia(attachmentMedia.map { attachment ->
                val index = originals.indexOfFirst { original ->
                    val path = original.text("url")
                    path.startsWith("/api/home/images/") && path.substringAfterLast('/') == attachment.attachmentId
                }.takeIf { it >= 0 } ?: originals.indexOfFirst { original ->
                    val name = original.text("name").ifBlank { attachment.name }
                    name == attachment.name && timelineMediaKind(original.text("media_type")) == attachment.kind
                }
                if (index < 0) attachment else {
                    val original = originals.removeAt(index)
                    val image = postMedia(original)
                    attachment.copy(
                        description = original.text("description").ifBlank { null },
                        imageAspectRatio = attachment.imageAspectRatio ?: image?.imageAspectRatio,
                        blurhash = attachment.blurhash ?: image?.blurhash,
                        cachedPublicUrls = listOfNotNull(image?.thumbnailUrl, image?.previewUrl, image?.url).distinct(),
                    )
                }
            })
        } else distinctTimelineMedia(postMedia + attachmentMedia)
        val mediaUrls = timelineImageIdentities(postMedia + quote?.media.orEmpty())
        // このアプリのリンクは自分のデータから埋め込み、外へ送らないので、暗号化チャンネルでも出す。
        // 外部の URL のカードだけを Summaly で取得する。添付として出す画像の URL は、カードにしない。
        // 埋め込みの親は本文のリンクだけを有効にし、カードの取得・購読を増やさない。
        val links = if (!embeddedParent && !richContent.hidesBody && body.contains("http", ignoreCase = true)) {
            messageLinks(body, base, quoteUri, mediaUrls)
        } else MessageLinks(emptyList(), null)
        val url = links.external.takeIf { allowPreview && !data.present("ciphertext") }

        val createdAt = data.text("created_at")
        val time = timeLabel(createdAt)
        val postHeader = if (isPost) {
            val username = data.text("user_name").ifBlank { users[data.text("user_id")]?.text("user_name").orEmpty() }
            val handle = username.trimStart('@').substringBefore('@').takeIf { it.isNotBlank() }?.let { "@$it" }
            val channelName = data.text("channel_name").trimStart('#').takeUnless { it.isBlank() || it.isDmName() }
            val remote = data.flag("remote")
            val server = if (remote) remoteHost(data) else publicUrl(base)?.host
            PostHeaderData(handle, dateTime(createdAt, time),
                PostAudience.fromApi(data.text("visibility")), channelName, server,
                remoteServer = remote, serverRgb = if (remote && server != null) instanceColors[server] else null,
                authorEmojis = timelineActorEmojis(base, data.array("actor_emojis").rows()))
        } else null
        return TimelineItem(id, name, body, time,
            mcpAppName = data.text("mcp_app_name").takeIf {
                it.isNotBlank() && !isPost && !data.present("deleted_at")
            },
            editable = (writable || isPost) && data.text("user_id") == userId && !data.flag("remote"),
            canReact = writable || isPost,
            canForward = canForward,
            mentionsCurrentUser = mentionUsernames != null && bodyMentionsUser(body,
                users[userId]?.text("user_name").orEmpty(), mentionUsernames, null, emoji.keys),
            reactionsKnown = !isPost || metadata["reactions"] is JsonArray,
            canQuoteRenote = isPost && canQuoteHomePost(data),
            canRepost = isPost && data.text("visibility") in setOf("public", "local", "unlisted"),
            reposted = if (isPost) metadata.text("reposted").toBooleanStrictOrNull() else false,
            replyCount = if (isPost) 0 else data.nested("display_data").text("reply_count").toIntOrNull() ?: 0,
            replyTo = if (isPost && !embeddedParent) replyParent(data, users, allowPreview, unknownAuthor, parentDisplay) else null,
            repostCount = metadata.text("reposts").toLongOrNull()?.takeIf { it > 0 },
            reactionCount = metadata.text("likes").toLongOrNull()?.takeIf { it > 0 },
            reactions = badges, attachments = files, pdfAttachments = pdfFiles, link = url,
            sensitiveAttachments = fileRows.filter { it.flag("is_sensitive") }.mapTo(mutableSetOf()) { it.text("id") },
            attachmentTypes = fileRows.associate { it.text("id") to it.text("content_type") },
            attachmentSizes = fileRows.associate { it.text("id") to it.text("file_size") },
            forwardedIds = if (!isPost && allowPreview && !data.present("ciphertext") && !data.present("deleted_at"))
                forwardedMessageIds(data) else emptyList(),
            richContent = richContent, postLinks = links.posts, channelLinks = links.channels.map { it.first },
            needsWorkspaceEmoji = allowPreview && !data.present("ciphertext") && (
                ((!isPost || !data.flag("remote")) && (
                    hasMissingWorkspaceEmoji(visibleBody, emoji) || emojiBodies.any { hasMissingWorkspaceEmoji(it, emoji) } ||
                        badges.hasMissingEmoji()
                )) || (quote != null && !original.flag("remote") && hasMissingWorkspaceEmoji(quote.body, quote.emoji))
            ),
            emoji = emoji, attachedImageUrls = mediaUrls, avatar = timelineAvatarUrl(base, data, users[data.text("user_id")]),
            entryKey = homeTimelineKey(row).ifBlank { id }, media = media, postHeader = postHeader, quote = quote,
            postAuthor = if (isPost) postAuthor(data, name) else null,
            reposterAvatar = timelineAvatarUrl(base, obj("avatar_url" to data["reposter_avatar_url"],
                "avatar" to data["reposter_avatar"]), users[data.text("reposter_actor").removePrefix("local:")]),
            repostedBy = data.text("reposted_by").ifBlank { data.text("reposter_actor") }.ifBlank { null },
            authorId = data.text("user_id"), createdAt = createdAt, edited = !isPost && data.present("updated_at"),
            postUpdatedAt = if (isPost) data.text("updated_at") else "",
        )
    }

    private fun remoteHost(post: Row): String? = if (post.flag("remote")) {
        publicUrl(post.text("user_id"))?.host ?: publicUrl(post.text("url"))?.host
    } else null

    private fun replyParent(post: Row, users: Map<String, Row>, allowPreview: Boolean, unknownAuthor: String,
        parentDisplay: (String) -> Row?): ReplyParent? {
        val id = post.text("parent_id").takeIf { it.isNotBlank() } ?: return null
        val parent = post.nested("parent")
        if (parent.text("id") != id || parent.text("original_visible") == "false" || parent.present("deleted_at") ||
            parent.present("ciphertext") || parent.present("epoch")) {
            return ReplyParent(null)
        }
        // 親自身も返信の場合がある。タイムラインでは直近の一段だけを展開する。
        val known = parentDisplay(id)?.filterKeys { it in interactionFields }.orEmpty()
        return ReplyParent(entry(obj("post" to JsonObject(parent + known)), users, allowPreview = allowPreview,
            unknownAuthor = unknownAuthor, embeddedParent = true))
    }

    private fun postAuthor(post: Row, name: String = post.text("display_name")): Row? =
        post.text("user_id").takeIf { it.isNotBlank() }?.let { id ->
            obj("id" to id, "display_name" to name, "user_name" to post.text("user_name"),
                "remote" to post.flag("remote"), "emojis" to post["actor_emojis"], "avatar" to post["avatar"], "avatar_url" to post["avatar_url"])
        }

    private fun displayEmoji(
        data: Row, metadata: Row, body: String, isPost: Boolean, displayedBlocks: List<String> = emptyList(),
    ): Map<String, TimelineMedia> =
        timelineBodyEmojis(base, data, metadata, body, isPost, workspaceEmojiIndex, displayedBlocks)

    private fun postMedia(row: Row): TimelineMedia? = timelinePostMedia(base, row, mediaName)
}
