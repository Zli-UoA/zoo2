package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import zoo.*
import zoo.android.ui.*
import zoo.mvi.Store

internal enum class FeedPage { Home, Profile, Post, NewPost, Edit, Notifications, Bubble }

internal data class FeedVisit(
    val window: String, val revision: Int, val page: FeedPage, val id: String,
) {
    fun current(state: FeedWindow): Boolean {
        val navigation = state.navigation
        if (!navigation.visible || navigation.visitId != window || state.feedScreenRevision != revision) return false
        return when (page) {
            FeedPage.Profile -> state.overlay == "profile" && state.feed.profile.text("id") == id
            FeedPage.Post -> state.overlay == "post" && state.feed.openedPostId == id
            FeedPage.NewPost -> state.overlay == "new-post" && state.feed.composer.quoteDraft?.id.orEmpty() == id
            FeedPage.Edit -> state.overlay == "edit-entry" && state.editing?.item?.id == id
            FeedPage.Home -> state.overlay == null && state.feed.home.timeline == id
            FeedPage.Notifications, FeedPage.Bubble -> state.overlay == null
        }
    }
}

internal data class ProfileImage(val url: String, val online: Boolean)

internal data class FeedState(
    val visit: FeedVisit, val visible: Boolean, val online: Boolean, val focused: Boolean,
    val rows: FeedRows?, val avatar: String?, val follow: FollowState?, val notices: PostNotices?,
    val editor: FeedEditor?, val readOnly: Boolean,
) {
    private val composer get() = (editor as? FeedEditor.Compose)?.channels

    // Android の画像取得はオフライン時に端末の控えだけを使う。再接続時に未取得の画像を再試行する。
    fun requests() = if (visible && visit.page == FeedPage.Profile && avatar != null)
        setOf(ProfileImage(avatar, online)) else emptySet()

    private fun currentRows(state: FeedWindow) = rows?.takeIf {
        it.source === when (visit.page) {
            FeedPage.Home -> state.feed.home.posts
            FeedPage.Profile -> state.feed.profileTimeline?.posts
            FeedPage.Post -> state.feed.postDetail
            FeedPage.Bubble -> state.bubble.entries.value
            else -> null
        }
    }

    /** 画面から届く行は操作対象の手掛かりだけに使う。権限と本文は受理済みの行で判定する。 */
    private fun entry(state: FeedWindow, action: AndroidUiAction.ActOnEntry): AndroidUiAction.ActOnEntry? {
        val item = currentRows(state)?.find(action.item) ?: return null
        val allowed = when (action.operation) {
            EntryOperation.Edit, EntryOperation.Delete -> item.editable && !item.readOnlyPost
            EntryOperation.Repost -> item.canRepost && action.item.reposted == item.reposted
            EntryOperation.QuoteRenote -> item.canQuoteRenote
            EntryOperation.React -> item.canReact && (action.removeReaction == null ||
                item.reactions.any { it.value == action.value && it.canToggle && it.selected == action.removeReaction })
            EntryOperation.Forward -> item.canForward
            EntryOperation.Attachment, EntryOperation.AttachmentPreview ->
                action.value in item.attachmentTypes || item.attachments.any { it.first == action.value }
            EntryOperation.Quote -> item.quote != null
            EntryOperation.Link, EntryOperation.Media -> true
        }
        return if (allowed) action.copy(item = item) else null
    }

    private fun canSend(state: FeedWindow, app: Session): Boolean {
        if (!online || !app.env.online || state.saving) return false
        return when (visit.page) {
            FeedPage.NewPost -> editor is FeedEditor.Compose && editor.channelId == state.feed.composer.postChannelId &&
                editor.visibility == state.feed.composer.postVisibility && state.feed.composer.postSettingsReady && !state.feed.composer.federationPending &&
                state.feed.composer.postFiles.canSend(state.feed.composer.postDraft) && (state.feed.composer.postChannelId == null ||
                    state.feed.composer.postVisibility == "followers" || composer?.allows(state, app) == true)
            FeedPage.Post -> editor is FeedEditor.Reply && editor.post == state.feed.openedPostId && !readOnly &&
                currentRows(state)?.root?.id == visit.id && state.feed.replyDraft.isNotBlank() && state.feed.replyOptions(visit.id) != null
            FeedPage.Edit -> editor is FeedEditor.Edit && state.editing?.item?.let { item ->
                item.editable && !item.readOnlyPost && state.editDraft.isNotBlank() &&
                    if (state.editingPost) item.authorId == app.config.userId
                    else state.navigation.channelId !in app.repo.channelsWithoutAccess.value
            } == true
            FeedPage.Bubble -> true
            else -> false
        }
    }

    private fun resolve(action: AndroidUiAction, state: FeedWindow, app: Session): AndroidUiAction? {
        val page = visit.page
        return when (action) {
            is AndroidUiAction.ActOnEntry -> entry(state, action)
            is AndroidUiAction.ReplyToPost -> action.takeIf {
                val post = currentRows(state)?.byId?.get(it.id)
                post?.postHeader?.audience != null && !post.readOnlyPost && post.delivery == null
            }
            is AndroidUiAction.OpenProfile -> currentRows(state)?.authors?.get(action.author.text("id"))
                ?.let { AndroidUiAction.OpenProfile(it) }
            is AndroidUiAction.OpenSetting -> when (action.id) {
                "profile-follow" -> action.takeIf { page == FeedPage.Profile && online && app.env.online &&
                    !state.feed.followBusy && follow != null && follow == state.feed.followState &&
                    state.feed.profile.flag("remote") && visit.id != app.config.userId }
                "profile-original" -> action.takeIf { page == FeedPage.Profile }
                "toggle-federation" -> action.takeIf { page == FeedPage.NewPost }
                else -> action
            }
            is AndroidUiAction.RespondFollow, is AndroidUiAction.OpenNotification, is AndroidUiAction.ViewedNotification ->
                action.takeIf { page == FeedPage.Notifications && state.inbox.accepts(it) &&
                    (it !is AndroidUiAction.ViewedNotification || focused && online) &&
                    (it !is AndroidUiAction.RespondFollow || online && app.env.online && app.env.homeVisible) }
            AndroidUiAction.RetryNotifications, AndroidUiAction.LoadMoreNotifications ->
                action.takeIf { page == FeedPage.Notifications && online && app.env.homeVisible }
            is AndroidUiAction.SelectTimeline -> action.takeIf { page == FeedPage.Home && savedHomeTimeline(it.id) == it.id }
            AndroidUiAction.RetryTimeline, AndroidUiAction.ShowNewNotes, AndroidUiAction.ScrollToNewNotes ->
                action.takeIf { page == FeedPage.Home }
            AndroidUiAction.RetryProfile, AndroidUiAction.RetryProfileViewport, AndroidUiAction.RetryProfileAccount ->
                action.takeIf { page == FeedPage.Profile && online }
            is AndroidUiAction.ProfileViewport -> action.takeIf { page == FeedPage.Profile && currentRows(state) != null }
            AndroidUiAction.LoadOlderPosts -> action.takeIf { online && (page == FeedPage.Home || page == FeedPage.Profile) }
            AndroidUiAction.RetryPost, AndroidUiAction.OpenPostOriginal -> action.takeIf { page == FeedPage.Post }
            is AndroidUiAction.UseInputTool -> action.takeIf { it.tool != InputTool.Send || canSend(state, app) }
            is AndroidUiAction.SelectPostChannel -> action.takeIf { page == FeedPage.NewPost &&
                (it.id?.let { id -> composer?.selectable(id, app) == true } ?: true) }
            is AndroidUiAction.SelectPhoto -> action.takeIf { page == FeedPage.NewPost && state.recent.any { photo -> photo.id == it.id } }
            is AndroidUiAction.SetPhotoSensitive, is AndroidUiAction.DescribePhoto, AndroidUiAction.SystemPhotos,
            AndroidUiAction.RemoveQuote, is AndroidUiAction.SelectPostVisibility -> action.takeIf { page == FeedPage.NewPost }
            is AndroidUiAction.TextChanged, is AndroidUiAction.SelectInput ->
                action.takeIf { editor != null }
            else -> action
        }
    }

    fun act(state: FeedWindow, app: Session, intent: FeedIntent, openZap: () -> Unit) {
        if (!visible || !visit.current(state) || !app.env.visible) return
        when (intent) {
            is FeedIntent.Ui -> resolve(intent.action, state, app)?.let(intent.perform)
            is FeedIntent.Delete -> {
                val checked = entry(state, intent.action) ?: return
                if (state.confirmingEntry === intent.action && checked.operation == EntryOperation.Delete) {
                    state.confirmingEntry = checked
                    state.confirmDelete(true)
                }
            }
            is FeedIntent.Read -> if (focused && online && notices === intent.source && notices.current(app) &&
                currentRows(state) != null && !state.previewsOpen &&
                state.inputMenu == null && state.confirmingEntry == null) {
                app.notificationInbox.viewedIds(intent.ids.filter { it in notices.kinds })
            }
            is FeedIntent.Reactions -> if (visit.page == FeedPage.Notifications && online) state.inbox.loadReactions(intent.context)
            FeedIntent.Zap -> if (visit.page == FeedPage.Home) openZap()
        }
    }
}

internal sealed interface FeedIntent {
    class Ui(val action: AndroidUiAction, val perform: (AndroidUiAction) -> Unit) : FeedIntent
    class Delete(val action: AndroidUiAction.ActOnEntry) : FeedIntent
    class Read(val source: PostNotices, val ids: Collection<String>) : FeedIntent
    class Reactions(val context: InboxReactionContext) : FeedIntent
    data object Zap : FeedIntent
}

class FeedBinding internal constructor(
    val screen: AndroidScreen?, val homePreview: AndroidScreen.Home?, val bubbleParticipants: List<SelectionItem>,
    private val store: Store<FeedState, FeedIntent>?, val resources: FeedResources? = null,
    val preparingPost: Boolean = false,
) {
    @Composable
    fun dispatcher(perform: (AndroidUiAction) -> Unit): (AndroidUiAction) -> Unit {
        val active = store ?: return perform
        val latest by rememberUpdatedState(perform)
        return remember(active) { { action -> active.dispatch(FeedIntent.Ui(action, latest)) } }
    }

    fun confirmDelete(action: AndroidUiAction.ActOnEntry) { store?.dispatch(FeedIntent.Delete(action)) }
    fun loadReactions(context: InboxReactionContext) { store?.dispatch(FeedIntent.Reactions(context)) }
}
