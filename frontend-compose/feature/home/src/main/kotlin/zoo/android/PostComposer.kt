package zoo.android

import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*

/** ホームへの投稿に必要な入力、公開範囲と連合の設定、送信中の表示を画面ごとに持つ。 */
class PostComposer(
    private val app: Session,
    private val platform: ScreenPlatform,
    private val entries: PendingEntryMapper,
    private val home: HomeTimeline,
    private val showComposer: (Boolean) -> Unit,
) : PostDraft {
    override val postFiles = AttachmentDrafts(app, "", app.scope) { file ->
        attachmentPayload(app.api.request("/api/home/images", "POST", obj(
            "name" to file.text("name"), "content_type" to attachmentType(file.text("name"), file.text("type")),
            "data" to platform.invoke("fileRead", file.text("id")),
        )))
    }.apply {
        maxImageSize()
        onDiscard = { row ->
            app.scope.launch {
                try { app.api.request("/api/home/images/${row.text("id").encodeURLParameter()}", "DELETE") }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { }
            }
        }
    }
    var federatePost by mutableStateOf(false)
        private set
    val federationAvailable: Boolean
        get() = app.federationDisplayEnabled == true
    val federationPending: Boolean
        get() = federatePost && app.activityPubAvailable == null
    override var postSelection by mutableStateOf<TextRange?>(null)
    var quoteDraft by mutableStateOf<TimelineItem?>(null)
        private set
    override var postDraft by mutableStateOf("")
    var postVisibility by mutableStateOf("unlisted")
        private set
    var postChannelId by mutableStateOf<String?>(null)
        private set
    private var savedPostSettings by mutableStateOf<Row?>(null)
    val postSettingsReady get() = savedPostSettings != null
    private val postSettingsKey = homePreferenceKey(app, "zoo-home-post-settings:v1:")

    private fun visibilityForDraft(value: String): String =
        PostAudience.optionsForQuote(quoteDraft?.postHeader?.audience)
            .firstOrNull { it.apiValue == value }?.apiValue ?: PostAudience.Unlisted.apiValue

    suspend fun restorePostSettings() {
        if (postSettingsReady) return
        val raw = readHomePreference(app, postSettingsKey)
        val saved = kotlinx.coroutines.withContext(feedDispatcher) { parseHomePostSettings(raw, defaultApub = false) }
        if (postSettingsReady) return
        postVisibility = visibilityForDraft(saved.text("visibility"))
        federatePost = saved.flag("apub")
        postChannelId = saved.text("channel_id").takeIf(String::isNotEmpty)
        savedPostSettings = saved
    }

    fun postChannelPending(channels: List<SelectionItem>, initialSyncSucceeded: Boolean): Boolean =
        !initialSyncSucceeded && postVisibility != "followers" &&
            postChannelId?.let { id -> channels.none { it.id == id } } == true

    private fun AttachmentDrafts.maxImageSize() {
        acceptedTypes = imageTypes
        maximumBytes = 8L * 1024 * 1024
        enabled = true
    }

    fun quote(item: TimelineItem?) {
        quoteDraft = item
        if (item != null) postVisibility = visibilityForDraft(postVisibility)
    }

    fun selectVisibility(id: String) {
        if (!postSettingsReady || visibilityForDraft(id) != id) return
        postVisibility = id
        if (postVisibility == "followers") postChannelId = null
    }

    fun selectChannel(id: String?) {
        if (postSettingsReady && postVisibility != "followers") postChannelId = id
    }

    fun toggleFederation() {
        if (postSettingsReady && (federationAvailable || federationPending)) federatePost = !federatePost
    }

    fun replyOptions(parent: Row) = savedPostSettings?.let { homeReplyOptions(it, parent, app.activityPubAvailable) }

    private val outgoing = mutableStateListOf<TimelineItem>()
    private val outgoingQuotes = mutableMapOf<String, TimelineItem>()

    /** 閲覧できなくなった引用だけを取り除き、本人の入力と画像は復元できるようにする。 */
    fun discardQuote(id: String? = null) {
        fun removed(item: TimelineItem) = id == null || item.id == id || item.quote?.postId == id || item.replyTo?.post?.id == id
        if (quoteDraft?.let(::removed) == true) quoteDraft = null
        for (index in outgoing.indices) {
            val item = outgoing[index]
            val original = outgoingQuotes[item.id] ?: continue
            if (removed(original)) {
                outgoingQuotes.remove(item.id)
                outgoing[index] = item.copy(quote = null)
            }
        }
    }

    private val lock = Mutex()

    fun withOutgoing(entries: List<TimelineItem>): List<TimelineItem> {
        if (outgoing.isEmpty()) return entries
        val ids = outgoing.mapTo(mutableSetOf()) { it.id }
        return outgoing.asReversed() + entries.filterNot { it.id in ids }
    }

    fun send() {
        if (!platform.env.online) return
        val text = postDraft
        if (!postFiles.canSend(text) || (text.isBlank() && postFiles.items.isEmpty())) return
        val sent = postFiles.items.toList()
        val uploaded = sent.map { requireNotNull(it.uploaded) }
        val quoted = quoteDraft
        val quoteId = quoted?.id
        val visibility = postVisibility
        val federationPreference = federatePost
        val federate = federationPreference && app.activityPubAvailable == true
        if (!postSettingsReady || federationPending) return
        val linkedChannelId = postChannelId?.takeUnless { visibility == "followers" }
        val linkedChannel = linkedChannelId?.let { id ->
            val directory = app.repo.conversationDirectory.value
            val user = app.config.userId
            if (id in app.repo.channelsWithoutAccess.value ||
                directory.channels !== app.repo.channels.connectionRows.value ||
                directory.members !== app.repo.members.connectionRows.value ||
                user !in directory.memberIds[id].orEmpty()) return
            directory.byId[id]?.takeIf { it.allowsHomePost(user, app.canAdminister) } ?: return
        }
        val id = platform.uuid()
        val quote = quoted?.let { original ->
            val header = original.postHeader
            val username = original.postAuthor?.text("user_name").orEmpty().ifBlank { header?.handle.orEmpty() }
            val authority = if (header?.remoteServer == true) original.authorId else app.config.apiBaseUrl
            TimelineQuote("", original.id, original.author, original.body, original.media, original.emoji,
                avatar = original.avatar, local = true, handle = quoteHandle(username, authority),
                authorEmojis = header?.authorEmojis.orEmpty(), dateTime = header?.dateTime.orEmpty(),
                remoteHost = header?.server?.takeIf { header.remoteServer })
        }
        val entry = entries.sending(app, id, text, platform.now(), sent,
            sensitivePreview = linkedChannel?.flag("is_nsfw") == true, visibility = visibility, quote = quote)
        val releaseSubmission = postFiles.takeIf { sent.isNotEmpty() }?.retainForSubmission()
        outgoing.add(entry)
        if (quoted != null) outgoingQuotes[id] = quoted
        postFiles.items.clear()
        postChannelId = linkedChannelId
        quoteDraft = null
        postDraft = ""
        postSelection = null
        showComposer(false)
        platform.sendingIds.update { it + id }
        app.scope.launch {
            try {
                lock.withLock {
                    val descriptions = sent.mapNotNull { item ->
                        item.description.takeIf { it.isNotBlank() }?.let { item.uploaded!!.text("id") to JsonPrimitive(it) }
                    }.toMap()
                    check(quoteId == null || id in outgoingQuotes)
                    app.api.request("/api/home", "POST", obj("content" to text, "visibility" to visibility, "quote_post_id" to quoteId,
                        "image_ids" to JsonArray(uploaded.map { JsonPrimitive(it.text("id")) }),
                        "image_descriptions" to JsonObject(descriptions), "apub" to federate, "channel_id" to linkedChannelId,
                        "sensitive_image_ids" to JsonArray(sent.filter { it.sensitive }.mapNotNull { it.uploaded?.get("id") })))
                    val saved = obj(
                        "visibility" to visibility,
                        "apub" to federate,
                        "channel_id" to linkedChannelId,
                    )
                    savedPostSettings = saved
                    writeHomePreference(app, postSettingsKey, saved.toString())
                    home.refresh(retain = true)
                }
                postFiles.release(sent)
                outgoingQuotes.remove(id)
                outgoing.removeAll { it.id == id }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                val index = outgoing.indexOfFirst { it.id == id }
                if (index < 0) postFiles.release(sent)
                else outgoing[index] = outgoing[index].copy(delivery = EntryDelivery.Failed, recoverDraft = {
                    if (postDraft.isNotEmpty() || quoteDraft != null || postFiles.items.isNotEmpty()) {
                        app.toast = app.t("android.composer.sendDraftFirst")
                    } else {
                        quoteDraft = outgoingQuotes.remove(id)
                        postDraft = text
                        postVisibility = visibility
                        federatePost = federationPreference
                        postChannelId = linkedChannelId
                        postFiles.items.addAll(sent)
                        showComposer(true)
                        outgoing.removeAll { it.id == id }
                    }
                })
            } finally {
                releaseSubmission?.invoke()
            }
        }.invokeOnCompletion { platform.sendingIds.update { it - id } }
    }
}
