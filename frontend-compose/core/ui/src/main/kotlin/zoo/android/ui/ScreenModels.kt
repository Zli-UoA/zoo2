package zoo.android.ui

import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.setValue
import androidx.compose.runtime.getValue
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import zoo.ConversationViewport
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.TextRange

enum class EntryOperation { Forward, Edit, Delete, React, Repost, QuoteRenote, Attachment, AttachmentPreview, Link, Media, Quote }

data class MessageNoticeReads(
    val byMessage: Map<String, Set<String>>, val viewed: (Collection<String>) -> Unit,
    val postKinds: Map<String, String> = emptyMap(),
)

/** 親が存在しても、削除済みなどで表示できない場合は post が null。 */
data class ReplyParent(val post: TimelineItem?)

val TimelineItem.remoteHost: String?
    get() = postHeader?.takeIf { it.remoteServer }?.server

data class ReplyParticipant(val name: String, val avatar: String?)

data class TimelineItem(
    val id: String, val author: String, val body: String, val time: String,
    val editable: Boolean = false, val canReact: Boolean = false, val canRepost: Boolean = false,
    val replyCount: Int = 0, val replyTo: ReplyParent? = null,
    val repostCount: Long? = null, val reactionCount: Long? = null,
    val reposted: Boolean? = false, val reactions: List<TimelineReaction> = emptyList(),
    val attachments: List<Pair<String, String>> = emptyList(), val link: String? = null,
    /** `content_type` が PDF の添付の ID（名前に拡張子がなくてもアプリ内で開く）。 */
    val pdfAttachments: Set<String> = emptySet(),
    val entryKey: String = id,
    /** センシティブ指定の一般添付の ID（開く前に、覆いを外す操作を挟む）。 */
    val sensitiveAttachments: Set<String> = emptySet(),
    val attachmentTypes: Map<String, String> = emptyMap(),
    val attachmentSizes: Map<String, String> = emptyMap(),
    val media: List<TimelineMedia> = emptyList(),
    val quote: TimelineQuote? = null, val repostedBy: String? = null, val reposterAvatar: String? = null,
    val postHeader: PostHeaderData? = null,
    val canForward: Boolean = false,
    val translation: MessageTranslation? = null,
    val forwardedIds: List<String> = emptyList(),
    val richContent: EntryRichContent = EntryRichContent(),
    val linkCard: EntryCard? = null,
    /** 本文に書いた、このアプリのチャンネル・メッセージへのリンク（埋め込みカードを出す。外部には送らない）。 */
    val channelLinks: List<String> = emptyList(),
    val postLinks: List<Pair<String, String>> = emptyList(),
    val emoji: Map<String, TimelineMedia> = emptyMap(),
    val needsWorkspaceEmoji: Boolean = false,
    val avatar: String? = null,
    val attachedImageUrls: Set<String> = emptySet(),
    /** 復号できなかった理由（docs/e2ee.md の「受信時の検証」）。本文の代わりに出す。 */
    val notice: String? = null,
    /** 送信者の確かさ・版・暗号化されていない行の印（本文と一緒に出す）。 */
    val marks: List<String> = emptyList(),
    /** この行の前に出す区切り（暗号化に切り替えた境目、#367）。 */
    val divider: String? = null,
    /** 暗号化した添付（`attachment_id` → 本文の `attachments` の値の JSON。鍵を含むので表示と取得にだけ使う）。 */
    val encryptedFiles: Map<String, String> = emptyMap(),
    val postAuthor: zoo.Row? = null,
    val allowedMentions: Set<String>? = null,
    val mentionsCurrentUser: Boolean = false,
    val dateDivider: String? = null,
    val unreadDivider: String? = null,
    val canQuoteRenote: Boolean = false,
    val delivery: EntryDelivery? = null,
    val recoverDraft: (() -> Unit)? = null,
    /** 前回のアプリから残った送信で、届いたかを確かめられなかったとき。確かめ直すだけで、再送はしない。 */
    val retryDelivery: (() -> Unit)? = null,
    val reactionsKnown: Boolean = false,
    val operationStatus: Map<EntryOperation, EntryOperationStatus> = emptyMap(),
    val continuesGroup: Boolean = false,
    val authorId: String = "",
    val createdAt: String = "",
    val edited: Boolean = false,
    val readOnlyPost: Boolean = false,
    val mcpAppName: String? = null,
    val replyParticipants: List<ReplyParticipant> = emptyList(),
    val postUpdatedAt: String = "",
)
enum class EntryDelivery { Sending, AwaitingSync, Failed }
enum class EntryOperationStatus { Sending, Offline, Denied, Failed }

/** まだ作っていない自分自身との DM（メモ用）の、一覧での行の ID。開くと作る（docs/self-dm.md）。 */
const val SelfDmPendingId = "self-dm:pending"

fun unreadPositionPending(
    online: Boolean, positioned: Boolean, latestPageReady: Boolean, awaitingReadPosition: Boolean,
): Boolean = online && !positioned && (!latestPageReady || awaitingReadPosition)

data class ChannelItem(
    val id: String,
    val title: String,
    val unread: Boolean = false,
    val isUserName: Boolean = false,
    /** 参加中のスレッド（返信があり、アーカイブされていないもの）。 */
    val threads: List<ChannelThreadItem> = emptyList(),
    val direct: Boolean = false,
    val handle: String? = null,
    val avatar: String? = null,
    val groupDm: Boolean = false,
    val isPrivate: Boolean = false,
    val encrypted: Boolean = false,
    val unreadMentions: Int = 0,
    /** 1 対 1 の DM と自分宛てのメモの相手（名前の横にステータスの絵文字を出す）。 */
    val peerId: String? = null,
)
data class ChannelThreadItem(val id: String, val title: String, val replies: Int)
enum class ChannelSectionKind { Pinned, Joined, DirectMessages }
enum class ChannelListFilter { All, Unread, JoinedThreads }

data class ChannelSection(
    val label: String, val channels: List<ChannelItem>, val kind: ChannelSectionKind = ChannelSectionKind.Joined,
    val folders: ChannelFolders? = null,
)

/** プロフィールのフォローボタンの状態。表示する文字は ProfileHeader で翻訳する。 */
enum class FollowState(val key: String, val fallback: String) {
    Follow("home.follow", "フォロー"),
    Unfollow("android.profile.unfollow", "フォローを解除"),
    CancelRequest("android.profile.cancelFollowRequest", "申請を取り消す"),
}

data class ThreadHeaderAction(val id: String, val label: String, val enabled: Boolean = true)

sealed interface AndroidScreen {
    data class Home(
        val posts: List<TimelineItem>, val timeline: String? = null, val loadOlder: Boolean = false,
        val loadFailed: Boolean = false, val online: Boolean = true, val newNoteCount: Int = 0,
        val loadingNewNotes: Boolean = false, val newNotesError: Boolean = false,
        val openZap: (() -> Unit)? = null,
        val noticeReads: MessageNoticeReads? = null,
        val onVisiblePosts: ((List<TimelineItem>) -> Unit)? = null,
        val onCachedMediaDrawn: (() -> Unit)? = null,
    ) : AndroidScreen
    data class Channels(
        val sections: List<ChannelSection>, val moreThreads: Boolean = false,
        /** 横に並べた会話で開いているチャンネル・スレッド（一覧で選択中にする）。 */
        val selected: String? = null,
        /** 参加中のスレッドの取得に失敗した（直前の一覧は残す）。 */
        val threadsFailed: Boolean = false,
        /** 参加中のスレッドを取得中（「再試行」「さらに表示」を押せなくする）。 */
        val threadsLoading: Boolean = false,
        val themeTopics: List<ThemeTopic> = emptyList(),
        /** 会話・スレッドと一覧を並べているときの親チャンネル。 */
        val openChannelId: String? = null,
        /**
         * [ChannelItem.unread] が確定した。既読位置を取得できたか、取得に失敗した・オフラインのときに端末に控えた既読位置があれば true。
         * 起動直後のキャッシュ表示や、控えのない初回取得の前は false。
         */
        val unreadReady: Boolean = true,
        /** 参加中のスレッドの取得に一度は成功した。取得中も直前の結果を使う。 */
        val threadsLoaded: Boolean = true,
    ) : AndroidScreen
    data class Notifications(val items: List<InboxItem>, val nextCursor: String? = null, val loadFailed: Boolean = false, val appendFailed: Boolean = false) : AndroidScreen
    data class Bubble(val entries: List<TimelineItem>, val input: InputState, val participants: List<String> = emptyList()) : AndroidScreen
    data class Settings(val groups: List<SettingsGroup>) : AndroidScreen
    data class Conversation(
        val id: String, val name: String, val description: String,
        val entries: List<TimelineItem>, val input: TimelineInput, val canCall: Boolean = false,
        /** 暗号化 DM。名前は省略されうるので、印は名前とは別に出す。 */
        val lockedTitle: Boolean = false,
        val focusMessage: String? = null,
        /** Changes on each request to show [focusMessage] (a search result opened again), unlike the id. */
        val focusRequest: String? = focusMessage,
        /** 古いページが残っていて、いま取れる。 */
        val loadOlder: Boolean = false,
        val historyReady: Boolean = true,
        val loadingDetail: String? = null,
        val retrySync: (() -> Unit)? = null,
        val visitId: String = "",
        val unreadPositionPending: Boolean = false,
        val showPendingHistory: Boolean = false,
        val allowUnreadReposition: Boolean = true,
        val unreadHistoryIncomplete: Boolean = false,
        val returnToLatest: (() -> Unit)? = null,
        val jumpToUnread: (() -> Unit)? = null,
        val unreadJumpOffline: Boolean = false,
        val cancelUnreadJump: (() -> Unit)? = null,
        val historicalWindow: Boolean = false,
        val hideComposer: Boolean = historicalWindow,
        val loadEarlierHistory: (() -> Unit)? = null,
        val loadLaterHistory: (() -> Unit)? = null,
        val onUnreadPositioned: (() -> Unit)? = null,
        val noticeReads: MessageNoticeReads? = null,
        val onReadThrough: ((String?) -> Unit)? = null,
        val initialViewport: ConversationViewport? = null,
        val onViewport: ((ConversationViewport) -> Unit)? = null,
        val channelDetails: ChannelHeaderDetails = ChannelHeaderDetails(),
        val awaitingViewport: Boolean = false,
    ) : AndroidScreen
    data class Thread(
        val channelName: String, val root: TimelineItem, val replies: List<TimelineItem>, val input: TimelineInput,
        val focusMessage: String? = null,
        /** Changes on each request to show [focusMessage] (a search result opened again), unlike the id. */
        val focusRequest: String? = focusMessage,
        val loadOlder: Boolean = false,
        val historyReady: Boolean = true,
        val historicalWindow: Boolean = false,
        val loadEarlierHistory: (() -> Unit)? = null,
        val loadLaterHistory: (() -> Unit)? = null,
        val noticeReads: MessageNoticeReads? = null,
        val headerAction: ThreadHeaderAction? = null,
        val archivedBadge: Boolean = false,
        val lockedTitle: Boolean = false,
        val readOnly: Boolean = false,
        val returnToLatest: (() -> Unit)? = null,
        val initialViewport: ConversationViewport? = null,
        val onViewport: ((ConversationViewport) -> Unit)? = null,
        val visitId: String = "",
        val awaitingViewport: Boolean = false,
    ) : AndroidScreen
    data class OpeningConversation(
        val key: String, val title: String, val online: Boolean, val failed: Boolean = false,
        val threadChannelName: String? = null, val lockedTitle: Boolean = false,
        val loadingDetail: String? = null,
        val retry: (() -> Unit)? = null,
    ) : AndroidScreen
    /** [parent] はレールで選択中にするタブ（投稿を開いた元の画面のタブ）。 */
    data class PostLoading(val online: Boolean, val failed: Boolean, val parent: TopPage = TopPage.Home, val id: String? = null) : AndroidScreen
    /** [parent] はレールで選択中にするタブ（会話の投稿リンクから開いたらチャンネル）。 */
    data class Post(
        val root: TimelineItem, val replies: List<TimelineItem>, val input: InputState,
        val loadFailed: Boolean = false, val online: Boolean = true, val loading: Boolean = false,
        val parent: TopPage = TopPage.Home,
        val noticeReads: MessageNoticeReads? = null,
    ) : AndroidScreen
    data class ChannelSettings(
        val channel: String,
        val groups: List<SettingsGroup>,
        val id: String = channel,
        val notificationsOnly: Boolean = false,
    ) : AndroidScreen
    /** [parent] はレールで選択中にするタブ（スレッド設定はチャンネルから開く）。 */
    data class SettingsDetail(val title: String, val groups: List<SettingsGroup>, val parent: TopPage = TopPage.Settings,
        val editTabs: Boolean = false,
        val settingsId: String? = null,
        val microphoneTest: (@Composable (AndroidColors) -> Unit)? = null,
        val scopeNote: String? = null,
        val keywords: KeywordSettings? = null,
        /** 項目の前に置く見出し（アカウントの本人のアイコン・名前・在席）。 */
        val header: (@Composable (AndroidColors) -> Unit)? = null) : AndroidScreen
    data class EditChannel(
        val title: String,
        val name: String,
        val description: String,
        val submitLabel: String,
        val canSubmit: Boolean,
        /** 新しく作る画面か（送信ボタンのアイコンを「追加」にする）。 */
        val creating: Boolean = false,
        val privateChannel: Boolean? = null,
        val saveError: String? = null,
        val sensitive: Boolean? = null,
        val encrypted: Boolean? = null,
        /** 同じ形の編集画面（自分の公開プロフィール）で使う、欄の名前と説明。 */
        val nameLabel: String? = null,
        val descriptionLabel: String? = null,
        val nameHint: String? = null,
        val description2: String? = null,
        val loading: Boolean = false,
        /** 最新の値を確認できなかったため、取得エラーと再試行を出す。 */
        val loadFailed: Boolean = false,
        val hasCachedValues: Boolean = false,
        /** 既存の値をまだ読めておらず、オフラインのため取得を始めていない。 */
        val offline: Boolean = false,
        val notice: String? = null,
        /** レールで選ぶ親のタブ。公開プロフィールの編集は設定から開くので [TopPage.Settings]。 */
        val parent: TopPage = TopPage.Channels,
        val channelDetails: SettingsGroup? = null,
    ) : AndroidScreen
    data class Directory(
        val title: String, val query: String, val results: List<SelectionItem>,
        val submit: String? = null, val canSubmit: Boolean = false, val encryption: Boolean? = null,
        val scopeId: String? = null,
        val encryptedDmId: String? = null,
        /** レールで選択中にするタブ。ホームの「ユーザーを検索」や Bubble の参加者のように、開いた元のタブを渡す。 */
        val parent: TopPage = TopPage.Channels,
    ) : AndroidScreen
    /** [parent] はレールで選択中にするタブ（投稿の編集はホーム、メッセージの編集はチャンネル）。 */
    data class EditEntry(val input: InputState, val original: String? = null, val parent: TopPage = TopPage.Channels) : AndroidScreen
    data class Search(val state: SearchScreenState) : AndroidScreen
    data class Profile(
        val name: String, val bio: String, val posts: List<TimelineItem>, val follow: FollowState? = null,
        val handle: String? = null, val avatar: ImageBitmap? = null,
        val originalAvailable: Boolean = false,
        val id: String = handle ?: name,
        val postsPending: Boolean = false, val postsLoadFailed: Boolean = false, val online: Boolean = true,
        val accountLoadFailed: Boolean = false, val followBusy: Boolean = false,
        val loadOlder: Boolean = false, val loadingOlder: Boolean = false, val olderError: Boolean = false,
        val viewportError: Boolean = false,
        /** レールで選択中にするタブ（重ねて開いた下の画面のタブ。チャンネルの投稿の詳細から開いたらチャンネル）。 */
        val parent: TopPage = TopPage.Home,
        val nameEmojis: Map<String, TimelineMedia> = emptyMap(),
        val remoteHost: String? = null,
        val noticeReads: MessageNoticeReads? = null,
    ) : AndroidScreen
    data class NewPost(val input: InputState, val recent: List<RecentPhoto>, val showPhotos: Boolean,
        val visibility: String? = null, val attached: List<RecentPhoto> = emptyList(), val federate: Boolean? = null, val quoting: TimelineItem? = null,
        val channels: List<SelectionItem> = emptyList(), val channelId: String? = null,
        val channelPending: Boolean = false, val federationPending: Boolean = false) : AndroidScreen
    data class SignIn(val restoring: Boolean) : AndroidScreen
    data class Call(val caller: String, val incoming: Boolean, val active: Boolean = false,
        val muted: Boolean = false, val speaker: Boolean = false, val avatar: ImageBitmap? = null,
        val hasUser: Boolean = false, val minimize: Boolean = false, val pictureInPicture: Boolean = false,
        val status: String? = null, val connection: CallConnection? = null, val invites: CallInvites? = null,
        val participantCount: Int? = null, val channelRoom: Boolean = false, val incomingChannel: String = "",
        /** 通話中の三点メニューから開く音声処理の項目（設定の子画面と同じ）。null なら項目を出さない。 */
        val audioProcessing: List<SettingsGroup>? = null,
        /** カメラの操作。null なら出さない（映像に非対応の端末・通話・着信中）。 */
        val camera: CallCamera? = null,
        /** 映像の面（通話エンジンが描く映像タイル）。映像がないときは null。 */
        val video: (@Composable () -> Unit)? = null,
        /** 映像タイルを横向きの全画面で出している（エンジンの WebView のタイルのボタンで開く）。[video] があるときだけ効く。 */
        val videoFullscreen: Boolean = false,
        val connectedAt: kotlin.time.TimeMark? = null,
        val mutePending: Boolean = false, val muteUnconfirmed: Boolean = false, val muteFailed: Boolean = false,
        val speakerPending: Boolean = false, val speakerFailed: Boolean = false) : AndroidScreen
}

sealed interface AndroidUiAction {
    data class EditKeywords(val action: KeywordAction) : AndroidUiAction
    data class SaveTabs(val tabs: NavigationTabs) : AndroidUiAction
    data class Navigate(val page: TopPage) : AndroidUiAction
    data class OpenNotification(val path: String) : AndroidUiAction
    data object RetryNotifications : AndroidUiAction
    data object LoadMoreNotifications : AndroidUiAction
    data class ActOnEntry(val item: TimelineItem, val operation: EntryOperation, val value: String = "", val reactionImageId: String? = null, val quotedMedia: Boolean = false, val removeReaction: Boolean? = null) : AndroidUiAction {
        val selectedReaction: TimelineReaction? get() = item.reactions.firstOrNull {
            it.selected && it.value == value && (reactionImageId == null || it.imageId == reactionImageId)
        }
    }
    data class RespondFollow(val actor: String, val activity: String, val accept: Boolean) : AndroidUiAction
    data class RetryFile(val id: String) : AndroidUiAction
    data class SetPhotoSensitive(val id: String, val sensitive: Boolean) : AndroidUiAction
    data class DescribePhoto(val id: String, val description: String) : AndroidUiAction
    data class RemoveFile(val id: String) : AndroidUiAction
    data class ToggleFileSensitive(val id: String) : AndroidUiAction
    data class OpenChannelThread(val channelId: String, val threadId: String) : AndroidUiAction
    data object LoadMoreThreads : AndroidUiAction
    data object RetryThreads : AndroidUiAction
    data object RetryPublicProfile : AndroidUiAction
    /** The period of the search, as days (`YYYY-MM-DD`): [after] included, [before] not. */
    data class SelectSearchPeriod(val after: String?, val before: String?) : AndroidUiAction
    data object ResetSearchFilters : AndroidUiAction
    data class SelectInput(val range: TextRange) : AndroidUiAction
    data class ViewedNotification(val id: String) : AndroidUiAction
    data class OpenChannel(val id: String) : AndroidUiAction
    data class OpenChannelSettings(val id: String, val destination: ChannelDestination = ChannelDestination.Settings) : AndroidUiAction
    data class OpenPost(val id: String) : AndroidUiAction
    data object RetryPost : AndroidUiAction
    data object OpenPostOriginal : AndroidUiAction
    data object RetryProfile : AndroidUiAction
    data object RetryProfileViewport : AndroidUiAction
    data object RetryProfileAccount : AndroidUiAction
    data object ShowNewNotes : AndroidUiAction
    data object ScrollToNewNotes : AndroidUiAction
    data object RetryTimeline : AndroidUiAction
    data class OpenProfile(val author: zoo.Row) : AndroidUiAction
    data class ReplyToPost(val id: String) : AndroidUiAction
    data class OpenThread(val id: String) : AndroidUiAction
    data class OpenSetting(val id: String) : AndroidUiAction
    data class Toggle(val id: String, val value: Boolean) : AndroidUiAction
    data class TextChanged(val text: String) : AndroidUiAction
    data class UseInputTool(val tool: InputTool) : AndroidUiAction
    data class Search(val query: String) : AndroidUiAction
    data class SearchMessages(val text: String) : AndroidUiAction
    data object SubmitSearch : AndroidUiAction
    data class SelectSearchType(val type: zoo.GlobalSearchType) : AndroidUiAction
    data class SelectSearchDirectory(val directory: SearchDirectory) : AndroidUiAction
    data object ClearRecentSearches : AndroidUiAction
    data class RepeatSearch(val recent: RecentSearch) : AndroidUiAction
    data class OpenSearchCandidate(val directory: SearchDirectory, val id: String) : AndroidUiAction
    data class SelectSearchFilter(val field: SearchFilterField, val ids: List<String>) : AndroidUiAction
    data class ToggleSearchFilter(val flag: SearchFilterFlag) : AndroidUiAction
    data class OpenSearchResult(val key: String) : AndroidUiAction
    data class OpenSearchMedia(val key: String, val revealedSensitive: Boolean = false) : AndroidUiAction
    data object LoadOlderResults : AndroidUiAction
    data object RetrySearch : AndroidUiAction
    data class ChannelNameChanged(val name: String) : AndroidUiAction
    data class ChannelDescriptionChanged(val description: String) : AndroidUiAction
    data object SubmitChannel : AndroidUiAction
    data class SelectResult(val id: String) : AndroidUiAction
    data class SelectPhoto(val id: String) : AndroidUiAction
    data object SystemPhotos : AndroidUiAction
    data object SignIn : AndroidUiAction
    data object MinimizeCall : AndroidUiAction
    data object FloatCall : AndroidUiAction
    data object Answer : AndroidUiAction
    data object HangUp : AndroidUiAction
    data object Browse : AndroidUiAction
    data object RemoveQuote : AndroidUiAction
    data object ComposePost : AndroidUiAction
    data object CreateChannel : AndroidUiAction
    data object CreateDm : AndroidUiAction
    data object LoadOlderPosts : AndroidUiAction
    data class ProfileViewport(val ids: List<String>, val atTop: Boolean) : AndroidUiAction
    /** チャンネル（開いているスレッドがあれば、その返信）の、次の古い 1 ページ。 */
    data object LoadOlderMessages : AndroidUiAction
    data class SelectTimeline(val id: String) : AndroidUiAction
    data class SelectPostVisibility(val id: String) : AndroidUiAction
    data class SelectPostChannel(val id: String?) : AndroidUiAction
    data object StartCall : AndroidUiAction
    data class InviteToCall(val userId: String) : AndroidUiAction
    data class CancelCallInvite(val id: String) : AndroidUiAction
    data object MuteCall : AndroidUiAction
    data object SpeakerCall : AndroidUiAction
    data object ToggleCamera : AndroidUiAction
    data object SwitchCamera : AndroidUiAction
    /** 全画面の映像を閉じる（戻る操作・通話画面を離れたとき）。 */
    data object ExitVideoFullscreen : AndroidUiAction
    data object DismissCameraError : AndroidUiAction
    /** 通信状況のシートを開いた（true）・閉じた（false）。開いている間だけ統計を集める。 */
    data class SetCallQuality(val mode: String) : AndroidUiAction
    data class WatchCallDiagnostics(val on: Boolean) : AndroidUiAction
    data object Back : AndroidUiAction
}

data class AndroidInteractionSettings(
    val swipeReply: Boolean = true,
    val haptics: Boolean = true,
    val reducedMotion: Boolean = false,
)

/**
 * 通話のカメラ（docs/calls.md「ビデオと画面共有」）。[enabled] が false のときはボタンを無効にして
 * [disabledReason] を出す（SFU の部屋など）。
 */
data class CallCamera(
    val on: Boolean,
    val busy: Boolean,
    val enabled: Boolean,
    val error: Boolean = false,
    val disabledReason: String? = null,
    /** 前面・背面を切り替えられる（カメラが 2 台以上で、切り替えに失敗していない）。通話のメニューの切り替えに使う。 */
    val switchable: Boolean = true,
)

fun AndroidScreen.routeKey(): String = when (this) {
    is AndroidScreen.Home -> "home:$timeline"
    is AndroidScreen.Conversation -> if (historicalWindow) "channel:$id:unread" else "channel:$id"
    is AndroidScreen.OpeningConversation -> key
    is AndroidScreen.Thread -> "thread:${root.id}"
    is AndroidScreen.Post -> "post:${root.id}"
    is AndroidScreen.PostLoading -> id?.let { "post:$it" } ?: "post-loading"
    is AndroidScreen.Profile -> if (postsPending && posts.isEmpty()) "profile-loading:$id" else "profile:$id"
    is AndroidScreen.ChannelSettings -> if (notificationsOnly) "channel-notifications:$id" else "channel-settings:$id"
    is AndroidScreen.SettingsDetail -> "settings-detail:${settingsId ?: title}"
    is AndroidScreen.Directory -> "directory:$title:${scopeId.orEmpty()}"
    else -> this::class.simpleName.orEmpty()
}
