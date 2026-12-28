package zoo.android

import android.util.Base64
import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.jsonObject
import zoo.*
import zoo.android.ui.*

/** 最初の中断までに入力と宛先を確定し、二重送信を防ぐ。送信の完了はセッションが待つ。 */
fun Session.acceptFeedSend(send: suspend () -> Unit) {
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
        try { send() }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { toast = t("common.errors.network") }
    }
}

class RecentPostPhotos(val rows: List<RecentPhoto>, val bytes: Map<String, ByteArray>)

/** 権限要求は表示中の Activity だけで行い、サムネイルと JSON は Main の外で展開する。 */
suspend fun recentPostPhotos(platform: Platform, current: () -> Boolean): RecentPostPhotos? {
    suspend fun read(action: String): Row {
        val raw = platform.invoke(action, "")
        return withContext(feedDispatcher) { json.parseToJsonElement(raw).jsonObject }
    }
    if (!current()) return null
    var data = read("recentPhotos")
    if (data.flag("supported") && !data.flag("allowed")) {
        if (!current()) return null
        data = read("requestRecentPhotos")
    }
    return withContext(feedDispatcher) {
        val bytes = mutableMapOf<String, ByteArray>()
        val rows = data.array("photos").rows().mapNotNull {
            val id = it.text("id")
            if (id.isBlank()) return@mapNotNull null
            bytes[id] = Base64.decode(it.text("thumbnail"), Base64.DEFAULT)
            RecentPhoto(id, it.text("name"))
        }
        RecentPostPhotos(rows, bytes)
    }.takeIf { current() }
}

/** 同じ本文を再入力した場合も、送信した版の下書きだけを消す。 */
class ReplyDraft {
    private var nextRevision = 0L
    var revision = 0L
        private set
    private val text = mutableStateOf("")
    var value: String
        get() = text.value
        set(value) {
            if (value == text.value) return
            revision = ++nextRevision
            text.value = value
        }

    fun restore(value: String, revision: Long) {
        text.value = value
        this.revision = revision
    }
}

/** 表示した宛先と入力を一緒に発行する。ファイルと変換中の本文は既存の下書きが保持する。 */
internal sealed interface FeedEditor {
    val input: InputState

    data class Compose(
        override val input: InputState, val channels: PostChannels?, val channelId: String?,
        val pending: Boolean, val visibility: String?, val federate: Boolean?, val federationPending: Boolean,
    ) : FeedEditor

    data class Edit(override val input: InputState, val original: String?, val parent: TopPage) : FeedEditor
    data class Reply(override val input: InputState, val post: String) : FeedEditor
    data class Live(override val input: InputState) : FeedEditor
}

@Composable
internal fun feedEditor(
    visit: FeedVisit, app: Session, state: FeedWindow, online: Boolean, parent: TopPage,
    channels: PostChannels?, mentions: MentionCandidates?,
): FeedEditor? = when (visit.page) {
    FeedPage.NewPost -> {
        val ready = state.feed.composer.postSettingsReady
        val linked = state.feed.composer.postChannelId != null && state.feed.composer.postVisibility != "followers"
        val pending = linked && channels?.synchronized != true
        val canSend = online && !state.saving && ready && !state.feed.composer.federationPending &&
            (!linked || channels?.allows(state, app) == true) && state.feed.composer.postFiles.canSend(state.feed.composer.postDraft)
        FeedEditor.Compose(
            InputState(state.feed.composer.postDraft, mentionCandidates = mentions, canSend = canSend, selection = state.feed.composer.postSelection),
            channels, state.feed.composer.postChannelId, pending, state.feed.composer.postVisibility.takeIf { ready },
            state.feed.composer.federatePost.takeIf { ready && (state.feed.composer.federationAvailable || state.feed.composer.federationPending) },
            state.feed.composer.federationPending)
    }
    FeedPage.Edit -> FeedEditor.Edit(
        InputState(state.editDraft, expanded = true, canSend = online && !state.saving && state.editDraft.isNotBlank(),
            mentionCandidates = mentions, selection = state.editSelection, characterLimit = 40_000),
        state.editing?.item?.body, if (state.editingPost) parent else TopPage.Channels)
    FeedPage.Post -> {
        val allowed by remember(state, visit.id) { derivedStateOf { state.feed.replyOptions(visit.id) != null } }
        FeedEditor.Reply(
            InputState(state.feed.replyDraft, mentionCandidates = mentions, canSend = online && !state.saving && allowed,
                characterLimit = 1000, selection = state.feed.replySelection, focusRequest = state.feed.replyFocusRequest,
                lastSend = state.feed.replyLastSend), visit.id)
    }
    FeedPage.Bubble -> FeedEditor.Live(
        InputState(state.bubble.input.collectChannelState().value, live = true, characterLimit = 1000,
            mentionCandidates = mentions))
    else -> null
}
