package zoo.android.ui


import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.EaseInOutSine
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.Transition
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.runtime.State
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.gestures.BringIntoViewSpec
import androidx.compose.foundation.gestures.LocalBringIntoViewSpec
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.structuralEqualityPolicy
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import zoo.attachmentSize
import zoo.ConversationViewport
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.withSaveLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import kotlin.math.roundToInt
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

enum class EntryOperation { Forward, Edit, Delete, React, Repost, QuoteRenote, Attachment, AttachmentPreview, Link, Media, Quote }

data class MessageNoticeReads(
    val byMessage: Map<String, Set<String>>, val viewed: (Collection<String>) -> Unit,
    val postKinds: Map<String, String> = emptyMap(),
)

/** 親が存在しても、削除済みなどで表示できない場合は post が null。 */
data class ReplyParent(val post: TimelineItem?)

internal val TimelineItem.remoteHost: String?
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
)
data class ChannelThreadItem(val id: String, val title: String, val replies: Int)
enum class ChannelSectionKind { Pinned, Joined, DirectMessages }
enum class ChannelListFilter { All, Unread, JoinedThreads }

data class ChannelSection(
    val label: String, val channels: List<ChannelItem>, val kind: ChannelSectionKind = ChannelSectionKind.Joined,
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
        val returnToLatest: (() -> Unit)? = null,
        val initialViewport: ConversationViewport? = null,
        val onViewport: ((ConversationViewport) -> Unit)? = null,
        val visitId: String = "",
        val awaitingViewport: Boolean = false,
    ) : AndroidScreen
    data class OpeningConversation(
        val key: String, val title: String, val online: Boolean, val failed: Boolean = false,
        val loadingDetail: String? = null,
        val retry: (() -> Unit)? = null,
        val showSaved: (() -> Unit)? = null,
    ) : AndroidScreen
    /** [parent] はレールで選択中にするタブ（投稿を開いた元の画面のタブ）。 */
    data class PostLoading(
        val online: Boolean, val failed: Boolean, val parent: TopPage = TopPage.Home, val id: String? = null,
        val showSaved: (() -> Unit)? = null,
    ) : AndroidScreen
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
        val keywords: KeywordSettings? = null) : AndroidScreen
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
        /** 既存の値を読めなかった（編集欄の代わりに、取得エラーと再試行を出す）。 */
        val loadFailed: Boolean = false,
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
    data class SaveTabs(val tabs: NavigationTabs) : AndroidUiAction
    data class EditKeywords(val action: KeywordAction) : AndroidUiAction
    data class Navigate(val page: TopPage) : AndroidUiAction
    data class OpenNotification(val path: String) : AndroidUiAction
    data object RetryNotifications : AndroidUiAction
    data object LoadMoreNotifications : AndroidUiAction
    data class ActOnEntry(val item: TimelineItem, val operation: EntryOperation, val value: String = "", val reactionImageId: String? = null, val quotedMedia: Boolean = false, val removeReaction: Boolean? = null) : AndroidUiAction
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

// 本画面の保存状態を消費せず、直前の会話の表示位置だけを戻るプレビューに渡す。
private data class ConversationPosition(val route: String, val anchor: String, val offset: Int)
private class ConversationPreview {
    var position: ConversationPosition? = null
    var header: ConversationHeaderPosition? = null
}
private data class ConversationHeaderPosition(val route: String, val height: Int, val visible: Boolean)
private val LocalConversationPreview = staticCompositionLocalOf<ConversationPreview?> { null }
private val LocalPreviewPosition = staticCompositionLocalOf<ConversationPosition?> { null }
private val LocalPreviewHeader = staticCompositionLocalOf<ConversationHeaderPosition?> { null }

// 遷移の開始と終了で変わる。入力や既読判定など、状態を読む箇所だけを再構成する。
internal val LocalPageInteractive = compositionLocalOf { true }
internal val LocalPageActive = compositionLocalOf { true }

// 退出中も画面は描く。下の画面へのタップの通り抜けと、開始済みの操作の確定を防ぐ。
private val inactivePage = Modifier.clearAndSetSemantics {}
    .focusProperties { canFocus = false }
    .onPreviewKeyEvent { true }
    .pointerInput(Unit) {
        awaitPointerEventScope {
            while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
        }
    }

class BackGesture {
    val progress = Animatable(0f)
    private var previewRoute: String? = null
    private var releasedRoute: String? = null
    internal var releasedProgress by mutableFloatStateOf(0f)

    fun release() {
        releasedRoute = previewRoute
        releasedProgress = progress.value
    }

    internal fun previewing(screen: AndroidScreen?) {
        previewRoute = screen?.motionRouteKey()
    }

    internal fun releaseFor(screen: AndroidScreen) =
        if (releasedRoute == screen.motionRouteKey()) releasedProgress else 0f
    val active by derivedStateOf { progress.value != 0f }
}

@Composable
fun AndroidScreens(
    screen: AndroidScreen,
    dark: Boolean,
    foreground: Boolean,
    dispatch: (AndroidUiAction) -> Unit,
    language: String? = null,
    interaction: AndroidInteractionSettings = AndroidInteractionSettings(),
    remoteAudioLevel: () -> Float = { 0f },
    loadNotificationAvatar: suspend (String) -> ImageBitmap? = { null },
    loadNotificationReactions: (InboxReactionContext) -> Unit = {},
    pageState: SaveableStateHolder = rememberSaveableStateHolder(),
    /** 幅の広い画面で、会話の横に並べるチャンネル一覧。 */
    sidebar: AndroidScreen.Channels? = null,
    /** 表示中のチャンネル一覧が使う共有取得を保持し、一覧が消えたときに解放する。 */
    retainChannelList: (() -> (() -> Unit))? = null,
    themeTopicFolderState: ThemeTopicFolderState? = null,
    /** チャンネル一覧のスクロール位置。会話ごとの保存状態の外（呼び出し側）で持つ。 */
    channelListState: LazyListState = rememberLazyListState(),
    searchPosition: SearchPosition = rememberSaveable(pageState, saver = SearchPosition.Saver) { SearchPosition() },
    /** チャンネル一覧のフィルター。スクロール位置と同じく、呼び出し側がアカウント単位で持つ。 */
    channelListFilter: MutableState<ChannelListFilter> = rememberSaveable { mutableStateOf(ChannelListFilter.All) },
    /** スレッド表示の開閉状態。通常の一覧と分け、戻るプレビューにも渡す。 */
    collapsedThreadChannelSections: MutableState<ArrayList<String>> = rememberSaveable(pageState) { mutableStateOf(arrayListOf()) },
    homeScroll: Pair<String, LazyListState>? = null,
    homeHeader: CollapsingHeaderState? = null,
    backGesture: BackGesture? = null,
    backPreview: () -> AndroidScreen? = { null },
    historyEntryIds: Set<String>? = null,
    photo: @Composable (RecentPhoto, Modifier) -> Unit,
) {
    val layoutDirection = androidx.compose.ui.platform.LocalLayoutDirection.current
    val systemHaptics = LocalHapticFeedback.current
    // 振動の設定変更で静的な LocalHapticFeedback の配下全体を再構成しない。
    val hapticsEnabled by rememberUpdatedState(interaction.haptics)
    val haptics = remember(systemHaptics) {
        object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                if (hapticsEnabled) systemHaptics.performHapticFeedback(hapticFeedbackType)
            }
        }
    }
    val waitingRoute = when (screen) {
        is AndroidScreen.Conversation -> screen.routeKey().takeIf { screen.loadingDetail != null }
        is AndroidScreen.OpeningConversation -> screen.routeKey().takeIf {
            screen.loadingDetail != null && screen.online && !screen.failed
        }
        else -> null
    }
    var showLoadingDetail by remember(waitingRoute) { mutableStateOf(false) }
    LaunchedEffect(waitingRoute) {
        if (waitingRoute != null) {
            delay(5_000)
            showLoadingDetail = true
        }
    }
    pageState.SaveableStateProvider("screen-history") {
        var recentRoutes by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
        val route = screen.pageStateKey(homeScroll != null)
        LaunchedEffect(pageState, route, historyEntryIds) {
            val updated = recentRoutes.filterNot { it == route } + route
            val retained = updated.filter { key ->
                !key.startsWith(THREAD_VISIT_STATE_PREFIX) || historyEntryIds == null ||
                    key.removePrefix(THREAD_VISIT_STATE_PREFIX).substringBefore(':') in historyEntryIds
            }.takeLast(32)
            updated.filterNot { it in retained }.forEach(pageState::removeState)
            recentRoutes = ArrayList(retained)
        }
    }
    val conversationPreview = remember(pageState) { ConversationPreview() }
    val collapsedChannelSections = rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    val railPreference = LocalNavigationRailPreference.current ?: rememberSaveable { mutableStateOf<Boolean?>(null) }
    CompositionLocalProvider(
        LocalNavigationRailPreference provides railPreference,
        LocalHapticFeedback provides haptics,
        LocalChannelListState provides channelListState,
        LocalSearchPosition provides searchPosition,
        LocalCollapsedChannelSections provides collapsedChannelSections,
        LocalCollapsedThreadChannelSections provides collapsedThreadChannelSections,
        LocalChannelListFilter provides channelListFilter,
        LocalThemeTopicFolderState provides themeTopicFolderState,
    ) {
        val currentRoute by rememberUpdatedState(screen.routeKey())
        // 退出中の画面に新しいコールバックを配り直さず、操作時に有効な経路と処理を参照する。
        val currentDispatch by rememberUpdatedState(dispatch)
        val currentMotionRoute = screen.motionRouteKey()
        val destination = if (!interaction.reducedMotion && backGesture?.active == true) {
            backPreview()?.takeIf { it.motionRouteKey() != currentMotionRoute }
        } else null
        val previewLayer: @Composable (AndroidScreen, ChatPane?) -> Unit = { preview, detailColors ->
            if (backGesture != null) Box(Modifier.fillMaxSize().then(inactivePage)) {
                // 本画面の保存キーを消費せず、取り消しても表示位置や処理済みの移動要求を書き戻さない。
                val previewSearch = remember(searchPosition) {
                    SearchPosition(searchPosition.key, searchPosition.scroll.previewCopy(),
                        androidx.compose.foundation.ScrollState(searchPosition.scopeScroll.value))
                }
                val previewHome = remember(homeScroll) { homeScroll?.let { it.first to it.second.previewCopy() } }
                val previewHomeHeader = remember(homeHeader, preview) {
                    homeHeader?.takeIf { preview is AndroidScreen.Home }?.let { header ->
                        CollapsingHeaderState().apply { height = header.height; visible = header.visible }
                    }
                }
                CompositionLocalProvider(
                    LocalPageInteractive provides false,
                    LocalPageActive provides false,
                    LocalPreviewPosition provides conversationPreview.position?.takeIf { it.route == preview.routeKey() },
                    LocalPreviewHeader provides conversationPreview.header?.takeIf { it.route == preview.routeKey() },
                    LocalSaveableStateRegistry provides null,
                    LocalSearchPosition provides previewSearch,
                    LocalChannelListState provides remember(channelListState) { channelListState.previewCopy() },
                ) {
                    RenderAndroidScreen(preview, dark, false, {}, language, interaction, { 0f }, { null }, {},
                        false, previewHome, previewHomeHeader, { _, _ -> }, detailColors)
                }
                Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures {} }.drawBehind {
                    drawRect(Color.Black, alpha = BackMotion.previewScrim * (1f - kotlin.math.abs(backGesture.progress.value)))
                })
            }
        }
      ChatPanes(screen, sidebar, dark, language, dispatch, interaction.reducedMotion,
          backGesture, destination, previewLayer, retainChannelList) { pageScreen, detailColors, railNavigation ->
        val render: @Composable (AndroidScreen, Boolean) -> Unit = { visibleScreen, interactive ->
            val id = visibleScreen.routeKey()
            val active = id == currentRoute
            val acceptInput by rememberUpdatedState(interactive)
            pageState.SaveableStateProvider(visibleScreen.pageStateKey(homeScroll != null)) {
                CompositionLocalProvider(
                    LocalPageInteractive provides (active && interactive),
                    LocalPageActive provides active,
                    LocalConversationPreview provides conversationPreview,
                ) {
                    Box(if (active && interactive) Modifier else inactivePage) {
                        RenderAndroidScreen(visibleScreen, dark, foreground && active,
                            { action ->
                                if (id == currentRoute && (acceptInput || action == AndroidUiAction.LoadOlderMessages)) {
                                    currentDispatch(action)
                                }
                            },
                            language, interaction, remoteAudioLevel, loadNotificationAvatar, loadNotificationReactions,
                            showLoadingDetail && id == waitingRoute, homeScroll, homeHeader, photo, detailColors)
                    }
                }
            }
        }
        if (interaction.reducedMotion) {
            render(pageScreen, true)
            return@ChatPanes
        }
        // 読み込み完了や新着で画面データが変わっても、同じ経路の移動は中断しない。
        // 遷移元は離れる直前の内容を保持する。
        val route = key(if (pageScreen is AndroidScreen.Home) pageScreen.pageStateKey(homeScroll != null)
            else pageScreen.motionRouteKey()) { rememberUpdatedState(pageScreen) }
        val transition = key(railNavigation) { updateTransition(route, label = "Android screen") }
        // 中断時の currentState は開きかけの画面を指すため、直近の遷移完了時の画面を覚えておく。
        var settledRoute by remember { mutableStateOf(pageScreen.motionRouteKey()) }
        val settled = !transition.isRunning && transition.currentState == transition.targetState
        if (settled) {
            SideEffect { settledRoute = pageScreen.motionRouteKey() }
        }
        val direction = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) 1 else -1
        val from = transition.segment.initialState.value
        val to = transition.segment.targetState.value
        val chat = from.isChatStep(to)
        // 右端から戻ると、退出中の画面より先に親の送信ボタンが露出する。
        val returning = chat && from.chatDepth() > to.chatDepth() &&
            (transition.isRunning || transition.currentState != transition.targetState)
        // 指を離した位置と向きは、履歴の更新後もこの遷移が終わるまで保つ。
        val released = remember(from.motionRouteKey(), to.motionRouteKey()) { backGesture?.releaseFor(to) ?: 0f }
        val settingsRelease = released.takeIf { from.isSettingsDetailOf(to) } ?: 0f
        val settingsPreview = destination != null &&
            (pageScreen is AndroidScreen.Settings || pageScreen.isSettingsDetailOf(destination))
        // 設定の子画面が退出中でも、現在の設定画面から戻り先をプレビューできる。
        val preview = destination?.takeIf {
            ((settingsPreview && (settingsRelease != 0f || settled)) ||
                (settledRoute == currentMotionRoute && !transition.isRunning)) &&
                (detailColors == null || it.chatDepth() >= 0)
        }
        // 進捗だけの変化は描画レイヤーで扱う。設定では現在の画面だけを動かす。
        val previewMotion = if (preview == null || backGesture == null) Modifier else Modifier.graphicsLayer {
            translationX = size.width * BackMotion.travelFraction * backGesture.progress.value
        }
        val postRelease = released.takeIf { from.isHomeDetailOf(to) } ?: 0f
        if (pageScreen.routeKey() == currentRoute) SideEffect {
            backGesture?.previewing(if (detailColors != null && destination?.chatDepth() == -1) destination else preview)
        }
        if (backGesture != null && backGesture.releasedProgress != 0f) SideEffect { backGesture.releasedProgress = 0f }
        // 次の戻る操作では、新しい戻り先の暗幕をその操作の確定位置から薄くする。
        val settingsScrim = if (settingsRelease == 0f) null else key(route) {
            transition.animateFloat(transitionSpec = { settingsExitTween() }, label = "Settings back scrim") {
                if (it == route) 0f else BackMotion.previewScrim * (1f - kotlin.math.abs(settingsRelease))
            }
        }
        // 会話が移動中でもスレッドを開ける。階層ごとに進捗を持ち、手前の画面が変わっても
        // 背後で移動中の画面を終点に飛ばさない。
        val conversation = transition.animateChatLayer(1, released != 0f && from.chatDepth() == 1)
        val thread = transition.animateChatLayer(2, released != 0f && from.chatDepth() == 2)
        // 1ペインの一覧だけは、会話の背後で LazyColumn の構成と最終寸法を保つ。
        // アカウントの切り替え、他のタブへの移動、レール表示では破棄する。
        val keepList = detailColors != null && !detailColors.rail
        val listPreview = (preview as? AndroidScreen.Channels)?.takeIf { keepList }
        val channelList = if (keepList) {
            var last by remember(channelListState) { mutableStateOf<AndroidScreen.Channels?>(null) }
            if (pageScreen is AndroidScreen.Channels) SideEffect { last = pageScreen }
            pageScreen as? AndroidScreen.Channels ?: listPreview ?: last
        } else null
        Box {
            if (channelList != null) {
                val current = pageScreen is AndroidScreen.Channels
                val shown = current || listPreview != null || (!settled && from is AndroidScreen.Channels)
                val background = if (shown) Modifier.drawWithContent {
                    drawContent()
                    val covered = maxOf(conversation.value, thread.value).coerceIn(0f, 1f)
                    val progress = if (listPreview != null && backGesture != null) backGesture.progress.value else released
                    if (covered > 0f) drawRect(Color.Black, alpha = BackMotion.previewScrim * covered *
                        (1f - kotlin.math.abs(progress)))
                } else Modifier.layout { _, _ -> layout(0, 0) {} }
                Box(background) {
                    // 戻る操作中は一覧を二重に作らず、キャンセル時に元の位置へ書き戻さない。
                    val scroll = if (listPreview != null) remember(channelListState) { channelListState.previewCopy() }
                        else channelListState
                    CompositionLocalProvider(
                        LocalChannelListState provides scroll,
                        LocalHomeRowVisible provides if (shown) null else false,
                    ) {
                        render(channelList, current)
                    }
                }
            }
            if (preview != null && listPreview == null && backGesture != null) {
                previewLayer(preview, detailColors)
            }
            transition.AnimatedContent(
                modifier = if (settingsPreview) Modifier else previewMotion,
                // タブ同士は同じ描画枠を即座に差し替え、各画面の保存状態は routeKey で分ける。
                contentKey = { if (it.value.isTopLevel()) "tabs" else it.value.motionRouteKey() },
                transitionSpec = {
                    val source = initialState.value
                    val target = targetState.value
                    val opening = target.isDetailOf(source)
                    val closing = source.isDetailOf(target)
                    // 下の画面は不透明なまま残し、上に重ねる画面だけを動かす。
                    // 両方を同時に薄くすると、途中でウィンドウの背景が透ける。
                    when {
                        source.isChatStep(target) -> {
                            // 戻り先は手前の画面より下に置く。両画面の寸法は動かさない。
                            (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                                if (target.chatDepth() < source.chatDepth()) {
                                    targetContentZIndex = target.chatDepth() - 2f
                                }
                            } using null
                        }
                        settingsRelease != 0f -> {
                            val remaining = kotlin.math.sign(settingsRelease) - settingsRelease * BackMotion.travelFraction
                            val slide = slideOutHorizontally(settingsExitTween()) {
                                (it * remaining).roundToInt()
                            }
                            (EnterTransition.None togetherWith slide).apply {
                                // 詳細 → カテゴリ → 設定トップの順に下に重ねる。
                                targetContentZIndex = if (target is AndroidScreen.Settings) -2f else -1f
                            } using null
                        }
                        target.isHomeDetailOf(source) || source.isHomeDetailOf(target) ->
                            homeDetailTransition(opening, direction, postRelease)
                        released != 0f -> EnterTransition.None togetherWith ExitTransition.None
                        // 遷移の途中で戻ると、元の画面が下に残っている。手前の画面だけを消す。
                        settledRoute == target.motionRouteKey() && source.motionRouteKey() != settledRoute ->
                            EnterTransition.None togetherWith fadeOut(tween(90))
                        opening || closing -> detailTransition(opening, layoutDirection)
                        else -> EnterTransition.None togetherWith ExitTransition.None
                    }
                },
            ) { state ->
                val page = state.value
                if (keepList && page is AndroidScreen.Channels) {
                    Spacer(Modifier.fillMaxSize())
                    return@AnimatedContent
                }
                // フレームごとの読み取りは描画レイヤーだけ。戻り先の一覧と下部バーは固定する。
                val layer = page.chatDepth()
                // 連続して戻ると、先に退出し始めたスレッドもまだ画面上に残っている。
                val release = remember(layer > to.chatDepth()) {
                    released.takeIf { layer == from.chatDepth() } ?: 0f
                }
                val settingsOffset = remember(this.transition.targetState == EnterExitState.PostExit) {
                    settingsRelease.takeIf { page.routeKey() == from.routeKey() } ?: 0f
                }
                val postOffset = remember(this.transition.targetState == EnterExitState.PostExit) {
                    postRelease.takeIf { page.routeKey() == from.routeKey() } ?: 0f
                }
                val motion = if (postOffset != 0f) Modifier.graphicsLayer {
                    translationX = size.width * BackMotion.travelFraction * postOffset
                } else if (settingsOffset != 0f) {
                    // slideOutHorizontally は、指を離した位置から残りの距離だけ動かす。
                    Modifier.graphicsLayer { translationX = size.width * BackMotion.travelFraction * settingsOffset }
                } else if (settingsPreview && state == route) previewMotion else if (!chat) Modifier else {
                    val position = when (layer) {
                        1 -> conversation
                        2 -> thread
                        else -> null
                    }
                    val slide = if (position == null) Modifier else Modifier.graphicsLayer {
                        val distance = 1f - position.value.coerceIn(0f, 1f)
                        val start = release * BackMotion.travelFraction
                        val end = if (release == 0f) direction.toFloat() else kotlin.math.sign(release)
                        translationX = size.width * lerp(start, end, distance)
                    }
                    slide.drawWithContent {
                        drawContent()
                        val covered = when (layer) {
                            0 -> maxOf(conversation.value, thread.value)
                            1 -> thread.value
                            else -> 0f
                        }.coerceIn(0f, 1f)
                        if (covered > 0f) {
                            drawRect(Color.Black, alpha = BackMotion.previewScrim * covered * (1f - kotlin.math.abs(released)))
                        }
                    }
                }
                val scrim = if (state != route || settingsScrim == null) Modifier else Modifier.drawWithContent {
                    drawContent()
                    drawRect(Color.Black, alpha = settingsScrim.value)
                }
                Box(motion.then(scrim)) { key(page.pageStateKey(homeScroll != null)) { render(page, !(returning && page is AndroidScreen.Conversation)) } }
            }
        }
      }
    }
}

private fun LazyListState.previewCopy() = LazyListState(firstVisibleItemIndex, firstVisibleItemScrollOffset)

private fun AndroidScreen.isTopLevel() = this is AndroidScreen.Home || this is AndroidScreen.Channels ||
    this is AndroidScreen.Notifications || this is AndroidScreen.Search || this is AndroidScreen.Bubble || this is AndroidScreen.Settings

// 読み込み中も同じ階層に置き、データが届いても移動をやり直さない。
private fun AndroidScreen.chatDepth() = when (this) {
    is AndroidScreen.Channels -> 0
    is AndroidScreen.Conversation -> 1
    is AndroidScreen.Thread -> 2
    is AndroidScreen.OpeningConversation -> if (key.startsWith("thread:")) 2 else 1
    else -> -1
}

private fun AndroidScreen.isChatStep(other: AndroidScreen) =
    chatDepth() >= 0 && other.chatDepth() >= 0 && chatDepth() != other.chatDepth()

@Composable
private fun Transition<State<AndroidScreen>>.animateChatLayer(depth: Int, released: Boolean): State<Float> =
    animateFloat(transitionSpec = {
        when {
            !initialState.value.isChatStep(targetState.value) -> snap()
            targetState.value.chatDepth() >= depth -> tween(BackMotion.openMillis, easing = EaseInOutSine)
            else -> tween(BackMotion.closeMillis, easing = if (released) LinearOutSlowInEasing else EaseInOutSine)
        }
    }, label = if (depth == 1) "Channel" else "Thread") {
        if (it.value.chatDepth() >= depth) 1f else 0f
    }

private fun <T> settingsExitTween() = tween<T>(BackMotion.closeMillis, easing = LinearOutSlowInEasing)

private fun AndroidScreen.isSettingsDetailOf(parent: AndroidScreen) = when (this) {
    is AndroidScreen.SettingsDetail -> this.parent == TopPage.Settings && isDetailOf(parent)
    is AndroidScreen.EditChannel -> this.parent == TopPage.Settings && isDetailOf(parent)
    else -> false
}

private fun AndroidScreen.isDetailOf(parent: AndroidScreen): Boolean = when (this) {
    is AndroidScreen.ChannelSettings -> parent is AndroidScreen.Conversation ||
        (notificationsOnly && parent is AndroidScreen.ChannelSettings && !parent.notificationsOnly && parent.id == id)
    is AndroidScreen.EditChannel -> parent is AndroidScreen.ChannelSettings || parent is AndroidScreen.Channels ||
        (parent is AndroidScreen.SettingsDetail && parent.settingsId == "account")
    is AndroidScreen.SettingsDetail -> parent is AndroidScreen.Settings || parent is AndroidScreen.ChannelSettings ||
        (parent is AndroidScreen.SettingsDetail && parent.settingsId != null && settingsParent(settingsId) == parent.settingsId)
    is AndroidScreen.Post, is AndroidScreen.PostLoading -> parent is AndroidScreen.Home || parent is AndroidScreen.Conversation || parent is AndroidScreen.Profile
    is AndroidScreen.NewPost, is AndroidScreen.Profile -> parent is AndroidScreen.Home
    else -> false
}

private fun AndroidScreen.isHomeDetailOf(parent: AndroidScreen) =
    parent is AndroidScreen.Home && (this is AndroidScreen.NewPost || this is AndroidScreen.Post ||
        this is AndroidScreen.PostLoading || this is AndroidScreen.Profile)

private fun AndroidScreen.routeKey(): String = when (this) {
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

private const val THREAD_VISIT_STATE_PREFIX = "thread-visit:"

// 同じ親を開いた別の履歴項目には、リンク処理やスクロール位置を引き継がない。
private fun AndroidScreen.pageStateKey(externalHomeViewport: Boolean): String =
    if (this is AndroidScreen.Thread && visitId.isNotEmpty()) "$THREAD_VISIT_STATE_PREFIX$visitId:${root.id}"
    else if (this is AndroidScreen.Home && externalHomeViewport) "home" else routeKey()

// 通常・未読・リンク先の履歴で保存位置が変わっても、同じ会話として移動を続ける。
private fun AndroidScreen.motionRouteKey() =
    if (this is AndroidScreen.Conversation) "channel:$id" else routeKey()

@Composable
private fun RenderAndroidScreen(
    screen: AndroidScreen,
    dark: Boolean,
    foreground: Boolean,
    dispatch: (AndroidUiAction) -> Unit,
    language: String?,
    interaction: AndroidInteractionSettings,
    remoteAudioLevel: () -> Float,
    loadNotificationAvatar: suspend (String) -> ImageBitmap?,
    loadNotificationReactions: (InboxReactionContext) -> Unit,
    showLoadingDetail: Boolean,
    homeScroll: Pair<String, LazyListState>?,
    homeHeader: CollapsingHeaderState?,
    photo: @Composable (RecentPhoto, Modifier) -> Unit,
    detailColors: ChatPane?,
) {
    val top = when (screen) {
        is AndroidScreen.Home -> TopPage.Home
        is AndroidScreen.Channels -> TopPage.Channels
        is AndroidScreen.Search -> TopPage.Search
        is AndroidScreen.Notifications -> TopPage.Notifications
        is AndroidScreen.Bubble -> TopPage.Bubble
        is AndroidScreen.Settings -> TopPage.Settings
        else -> null
    }
    val back = { dispatch(AndroidUiAction.Back) }
    val latestDispatch by rememberUpdatedState(dispatch)
    val openSetting = remember { { id: String -> latestDispatch(AndroidUiAction.OpenSetting(id)) } }
    val toggle = remember { { id: String, value: Boolean -> latestDispatch(AndroidUiAction.Toggle(id, value)) } }
    val section = top ?: when (screen) {
        is AndroidScreen.Conversation, is AndroidScreen.Thread, is AndroidScreen.OpeningConversation,
        is AndroidScreen.ChannelSettings -> TopPage.Channels
        is AndroidScreen.Directory -> screen.parent
        is AndroidScreen.EditChannel -> screen.parent
        is AndroidScreen.Post -> screen.parent
        is AndroidScreen.PostLoading -> screen.parent
        is AndroidScreen.Profile -> screen.parent
        is AndroidScreen.NewPost -> TopPage.Home
        is AndroidScreen.SettingsDetail -> screen.parent
        is AndroidScreen.EditEntry -> screen.parent
        else -> null
    }
    val body: @Composable ColumnScope.(AndroidColors) -> Unit = { colors ->
        when (screen) {
            is AndroidScreen.Home -> HomePage(if (foreground) screen else screen.copy(noticeReads = null, onCachedMediaDrawn = null), colors, dispatch,
                scroll = homeScroll?.takeIf { it.first == screen.timeline }?.second ?: rememberLazyListState(),
                headerState = homeHeader, foreground = foreground, reducedMotion = interaction.reducedMotion)
            is AndroidScreen.Channels -> ChannelPage(screen, colors, dispatch, reducedMotion = interaction.reducedMotion)
            is AndroidScreen.Notifications -> NotificationPage(screen.items, foreground, colors,
                nextCursor = screen.nextCursor, loadAvatar = loadNotificationAvatar, loadReactions = loadNotificationReactions,
                onViewed = { dispatch(AndroidUiAction.ViewedNotification(it)) },
                onOpen = { dispatch(AndroidUiAction.OpenNotification(it)) },
                loadMore = { dispatch(AndroidUiAction.LoadMoreNotifications) },
                appendFailed = screen.appendFailed, loadFailed = screen.loadFailed, retry = { dispatch(AndroidUiAction.RetryNotifications) },
                respond = { actor, activity, accept -> dispatch(AndroidUiAction.RespondFollow(actor, activity, accept)) },
            )
            is AndroidScreen.Bubble -> BubblePage(screen, colors, dispatch)
            is AndroidScreen.Settings -> SettingsPage(screen.groups, colors, openSetting, toggle)
            is AndroidScreen.Conversation -> ConversationPage(
                screen, colors, dispatch, back, interaction, foreground, showLoadingDetail,
            )
            is AndroidScreen.Thread -> ThreadPage(screen, colors, dispatch, foreground, interaction.reducedMotion)
            is AndroidScreen.OpeningConversation ->
                OpeningConversationPage(screen, colors, back, showLoadingDetail)
            is AndroidScreen.PostLoading -> {
                PageHeader(androidLabel("android.post.title", "投稿"), colors, onBack = back)
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    LoadingStatus(screen.online, screen.failed, colors, { dispatch(AndroidUiAction.RetryPost) })
                    screen.showSaved?.let { SavedScreenAction(colors, it) }
                }
            }
            is AndroidScreen.Post -> {
                LoadingHeader(screen.loading && screen.online && !screen.loadFailed, colors.accent) {
                    PageHeader(androidLabel("android.post.title", "投稿"), colors, onBack = back) {
                        UiIconButton(UiIcon.External, androidLabel("android.post.openInBrowser", "ブラウザーで投稿を開く"), colors.foreground,
                            { dispatch(AndroidUiAction.OpenPostOriginal) })
                    }
                }
                if (screen.loadFailed && screen.online) FeedLoadError(androidLabel("common.errors.network", "通信エラー"), colors) {
                    dispatch(AndroidUiAction.RetryPost)
                }
                TimelineWithInput(listOf(screen.root) + screen.replies, screen.input, colors, dispatch,
                    noticeReads = screen.noticeReads.takeIf { foreground }, posts = true, hideComposer = screen.root.readOnlyPost,
                    reducedMotion = interaction.reducedMotion,
                    composerHint = androidLabel("home.replyTo", "${screen.root.author}さんに返信", "name" to screen.root.author))
            }
            is AndroidScreen.EditEntry -> {
                PageHeader(androidLabel("messages.edit", "編集"), colors, onBack = back)
                screen.original?.takeIf { it != screen.input.text }?.let {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                        Text(androidLabel("android.message.beforeEdit", "編集前"), color = colors.secondary, fontSize = 12.sp)
                        Text(it, color = colors.secondary, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
                ConversationInput(screen.input, colors, { dispatch(AndroidUiAction.TextChanged(it)) },
                    { dispatch(AndroidUiAction.UseInputTool(it)) }, Modifier.weight(1f),
                    onSelection = { dispatch(AndroidUiAction.SelectInput(it)) })
            }
            is AndroidScreen.SettingsDetail -> SettingsPage(screen.groups, colors, openSetting, toggle, screen.title, back,
                scopeNote = screen.scopeNote) { scroll, viewport ->
                if (screen.editTabs) NavigationTabSettings(colors, scroll, viewport) { dispatch(AndroidUiAction.SaveTabs(it)) }
                screen.microphoneTest?.invoke(colors)
                screen.keywords?.let { NotificationKeywordSettings(it, colors) { action ->
                    dispatch(AndroidUiAction.EditKeywords(action))
                } }
            }
            is AndroidScreen.ChannelSettings -> SettingsPage(
                screen.groups, colors, openSetting, toggle,
                if (screen.notificationsOnly) androidLabel("notifications.title", "通知") else screen.channel,
                back,
            )
            is AndroidScreen.EditChannel -> ChannelEditorPage(screen, colors, dispatch)
            is AndroidScreen.Directory -> DirectoryPage(
                screen.title, screen.query, screen.results, colors, back,
                { dispatch(AndroidUiAction.Search(it)) }, { dispatch(AndroidUiAction.SelectResult(it)) },
                screen.submit, screen.canSubmit, screen.encryption, screen.encryptedDmId != null,
                { dispatch(AndroidUiAction.OpenSetting("submit-dm")) },
                { dispatch(AndroidUiAction.OpenSetting("encrypted-dm")) },
            )
            is AndroidScreen.Profile -> {
                PageHeader(androidLabel("android.profile.title", "プロフィール"), colors, onBack = back, paintBackground = false) {
                    if (screen.originalAvailable) UiIconButton(UiIcon.External, androidLabel("android.profile.openOriginal", "公開プロフィールを開く"), colors.foreground,
                        { dispatch(AndroidUiAction.OpenSetting("profile-original")) })
                }
                if (screen.viewportError && screen.online) {
                    TimelineLoadError(colors) { dispatch(AndroidUiAction.RetryProfileViewport) }
                }
                Timeline(screen.posts, colors, Modifier.weight(1f), dispatch, posts = true, showReplyContext = true,
                    loadOlder = if (screen.loadOlder) { { dispatch(AndroidUiAction.LoadOlderPosts) } } else null,
                    noticeReads = screen.noticeReads.takeIf { foreground },
                    onViewport = { ids, atTop -> dispatch(AndroidUiAction.ProfileViewport(ids, atTop)) },
                    footer = if (screen.loadingOlder || screen.olderError && screen.online) {
                        {
                            Box(Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                                LoadingStatus(screen.online, screen.olderError, colors, { dispatch(AndroidUiAction.LoadOlderPosts) })
                            }
                        }
                    } else null,
                    header = {
                        Column {
                            ProfileHeader(screen, colors) { dispatch(AndroidUiAction.OpenSetting("profile-follow")) }
                            if (screen.accountLoadFailed && screen.online) {
                                FeedLoadError(androidLabel("common.errors.network", "通信エラー"), colors) {
                                    dispatch(AndroidUiAction.RetryProfileAccount)
                                }
                            }
                            if (screen.postsPending) {
                                Box(Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                                    LoadingStatus(screen.online, screen.postsLoadFailed, colors, { dispatch(AndroidUiAction.RetryProfile) })
                                }
                            }
                        }
                    },
                )
            }
            is AndroidScreen.NewPost -> NewPostPage(screen, colors, dispatch, photo)
            is AndroidScreen.Search -> SearchPage(screen, colors, dispatch)
            is AndroidScreen.SignIn -> BrandPage(
                "Zoo", if (screen.restoring) "" else androidLabel("android.signIn.description", "ブラウザーで認証を完了すると、Zooに戻ります。"),
                colors, loading = screen.restoring,
            ) {
                if (screen.restoring) {
                    TextAction(androidLabel("android.signIn.openLoginPage", "ログイン画面を開く"), colors, icon = UiIcon.SignIn, style = TextActionStyle.Plain, click = back)
                } else TextAction(androidLabel("auth.login", "ログイン"), colors, icon = UiIcon.SignIn) { dispatch(AndroidUiAction.SignIn) }
            }
            is AndroidScreen.Call -> CallPage(screen, colors, foreground && !interaction.reducedMotion,
                remoteAudioLevel, dispatch)
        }
    }
    if (detailColors != null) {
        val colors = detailColors.colors
        Column(Modifier.fillMaxSize().background(colors.background)) {
            if (detailColors.split && screen is AndroidScreen.Channels) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(androidLabel("welcome.description", "左のリストからチャンネルを選択すると、メッセージのやり取りを表示します。"), color = colors.secondary)
                }
            } else if (!detailColors.rail && screen is AndroidScreen.Channels) {
                // 下部タブを一覧と一緒に残し、会話の開閉中に一覧の高さを変えない。
                Column(Modifier.weight(1f).fillMaxWidth()) { body(colors) }
                AppNavigationBar(TopPage.Channels, colors) { dispatch(AndroidUiAction.Navigate(it)) }
            } else body(colors)
        }
        return
    }
    AndroidShell(top, dark, { dispatch(AndroidUiAction.Navigate(it)) }, language, section = section,
        allowRail = !LocalConversationWindow.current && screen !is AndroidScreen.Call && screen !is AndroidScreen.SignIn,
        tintedHeader = screen !is AndroidScreen.Profile && screen !is AndroidScreen.Call,
        settingsSurface = screen is AndroidScreen.Settings || screen is AndroidScreen.SettingsDetail ||
            screen is AndroidScreen.ChannelSettings || (screen is AndroidScreen.EditChannel && (screen.parent == TopPage.Settings || screen.channelDetails != null)),
        homeHeader = homeHeader.takeIf { screen is AndroidScreen.Home }, screen = body)
}

private fun AnimatedContentTransitionScope<*>.detailTransition(
    opening: Boolean, direction: androidx.compose.ui.unit.LayoutDirection,
): androidx.compose.animation.ContentTransform {
    val sign = if (opening == (direction == androidx.compose.ui.unit.LayoutDirection.Ltr)) 1 else -1
    val slide = slideInHorizontally(tween(if (opening) 200 else 180)) { sign * it / 7 }
    return (fadeIn(tween(160)) + slide) togetherWith ExitTransition.KeepUntilTransitionsFinished
}

private fun AnimatedContentTransitionScope<*>.homeDetailTransition(opening: Boolean, direction: Int, release: Float): androidx.compose.animation.ContentTransform =
    if (opening) {
        (slideInHorizontally(tween(BackMotion.openMillis, easing = EaseInOutSine)) { it * direction }
            togetherWith ExitTransition.KeepUntilTransitionsFinished) using null
    } else {
        // 戻り先を固定し、手前の画面だけを指を離した位置から画面端まで送る。
        val travel = if (release == 0f) direction.toFloat() else kotlin.math.sign(release) - release * BackMotion.travelFraction
        val slide = slideOutHorizontally(tween(BackMotion.closeMillis, easing = LinearOutSlowInEasing)) {
            (it * travel).roundToInt()
        }
        (EnterTransition.None togetherWith slide).apply { targetContentZIndex = -1f } using null
    }

private data class ChatPane(val colors: AndroidColors, val split: Boolean, val rail: Boolean)

private fun AndroidScreen.opensConversationFrom(parent: AndroidScreen) =
    chatDepth() > 0 && (parent is AndroidScreen.Home || parent is AndroidScreen.Search || parent is AndroidScreen.Notifications)

// レール表示では会話内の移動と、設定など画面全体の移動を分ける。
// 一覧の有無が変わっても外側の遷移元を保持し、戻るプレビューにも本来の幅を渡す。
@Composable
private fun ChatPanes(
    screen: AndroidScreen, list: AndroidScreen.Channels?, dark: Boolean, language: String?,
    dispatch: (AndroidUiAction) -> Unit, reduced: Boolean, gesture: BackGesture?, preview: AndroidScreen?,
    previewLayer: @Composable (AndroidScreen, ChatPane?) -> Unit,
    retainChannelList: (() -> (() -> Unit))?,
    content: @Composable (AndroidScreen, ChatPane?, Int) -> Unit,
) {
    val direction = androidx.compose.ui.platform.LocalLayoutDirection.current
    val slideDirection = if (direction == LayoutDirection.Ltr) 1f else -1f
    var railNavigation by remember { mutableIntStateOf(0) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        // 幅が変わっても会話は同じ場所で描き、スクロール位置と入力状態を保つ。
        val allowRail = !LocalConversationWindow.current
        val rail = allowRail && maxWidth >= AndroidLayout.railMinWidth
        val chat = screen.chatDepth() >= 0
        val fullPreview = chat && preview != null && preview.chatDepth() < 0
        if (fullPreview) previewLayer(preview, null)
        val host = key(chat) { rememberUpdatedState(screen to list) }
        // ページの保存キーは保ち、レールで選んだ画面への遷移だけを即時にする。
        val transition = key(railNavigation) { updateTransition(host, label = "Channel layout") }
        // 一覧と会話をまとめて動かす場合も、指を離した位置から画面端まで移動を続ける。
        val released = remember(host) { if (reduced) 0f else gesture?.releaseFor(screen) ?: 0f }
        val source = transition.segment.initialState.value.first
        val target = transition.segment.targetState.value.first
        val fullSlide = !reduced && (target.opensConversationFrom(source) || source.opensConversationFrom(target))
        val slide = fullSlide || released != 0f
        val chatFraction = transition.animateFloat(transitionSpec = {
            when {
                released != 0f -> tween(BackMotion.closeMillis, easing = LinearOutSlowInEasing)
                !fullSlide -> snap()
                targetState.value.first.chatDepth() > 0 -> tween(BackMotion.openMillis, easing = EaseInOutSine)
                else -> tween(BackMotion.closeMillis, easing = EaseInOutSine)
            }
        }, label = "Channel layout slide") { if (it.value.first.chatDepth() >= 0) 1f else 0f }
        transition.AnimatedContent(
            contentKey = { it.value.first.chatDepth() >= 0 },
            modifier = if (!fullPreview || gesture == null) Modifier else Modifier.graphicsLayer {
                translationX = size.width * BackMotion.travelFraction * gesture.progress.value
            },
            transitionSpec = {
                val source = initialState.value.first
                val target = targetState.value.first
                val opening = target.isDetailOf(source)
                when {
                    slide -> (EnterTransition.None togetherWith ExitTransition.KeepUntilTransitionsFinished).apply {
                        if (released != 0f || !chat) targetContentZIndex = -1f
                    } using null
                    !reduced && (opening || source.isDetailOf(target)) -> detailTransition(opening, direction)
                    else -> EnterTransition.None togetherWith ExitTransition.None
                }
            },
        ) { state ->
            val (page, sidebar) = state.value
            val outgoing = state !== host
            val moving = if (released != 0f) outgoing else page.chatDepth() >= 0
            val motion = when {
                !slide -> Modifier
                moving -> Modifier.graphicsLayer {
                    val distance = if (released != 0f && chat) chatFraction.value else 1f - chatFraction.value
                    val start = BackMotion.travelFraction * released
                    val end = if (released == 0f) slideDirection else kotlin.math.sign(released)
                    translationX = size.width * lerp(start, end, distance)
                }
                else -> Modifier.drawWithContent {
                    drawContent()
                    val covered = if (released != 0f && chat) 1f - chatFraction.value else chatFraction.value
                    drawRect(Color.Black, alpha = BackMotion.previewScrim * covered * (1f - kotlin.math.abs(released)))
                }
            }
            Box(if (outgoing) motion.then(inactivePage) else motion) {
                if (page.chatDepth() < 0) {
                    content(page, null, railNavigation)
                    return@Box
                }
                val safe = WindowInsets.safeDrawing.asPaddingValues()
                val width = this@BoxWithConstraints.maxWidth - safe.calculateLeftPadding(direction) - safe.calculateRightPadding(direction)
                AndroidShell(null, dark, {
                    if (it != TopPage.Channels || page !is AndroidScreen.Channels) railNavigation++
                    dispatch(AndroidUiAction.Navigate(it))
                }, language,
                    section = TopPage.Channels, allowRail = allowRail, headerKey = page.routeKey(),
                    hasBottomBar = page is AndroidScreen.Channels) { colors ->
                    // レールのアニメーション中の実測値でペイン構成を切り替えると、ばねの揺れで一覧が出入りする。
                    val paneWidth = width - LocalNavigationRailTargetWidth.current
                    val split = rail && sidebar != null && width >= AndroidLayout.listDetailMinWindowWidth &&
                        paneWidth >= AndroidLayout.listPaneWidth + 1.dp + AndroidLayout.detailPaneMinWidth
                    if (!outgoing && (page is AndroidScreen.Channels || split) && retainChannelList != null) {
                        DisposableEffect(retainChannelList) {
                            val release = retainChannelList()
                            onDispose { release() }
                        }
                    }
                    Row(Modifier.fillMaxSize()) {
                        if (split) {
                            BoxWithConstraints {
                                // 折りたたみ中に一覧が戻っても、一時的に会話を狭くしない。
                                val listWidth = (maxWidth - AndroidLayout.detailPaneMinWidth - 1.dp)
                                    .coerceIn(0.dp, AndroidLayout.listPaneWidth)
                                Column(Modifier.width(listWidth).fillMaxHeight().testTag("channel-list-pane")) {
                                    ChannelPage(sidebar, colors, dispatch, reducedMotion = reduced)
                                }
                            }
                            Box(Modifier.width(1.dp).fillMaxHeight().background(colors.inputBoundary))
                        }
                        Box(Modifier.weight(1f).fillMaxHeight().clipToBounds()) {
                            content(page, ChatPane(colors, split, rail), railNavigation)
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun LoginRequiredPage(colors: AndroidColors, actions: @Composable () -> Unit) {
    PageHeader(androidLabel("auth.login", "ログイン"), colors)
    BoxWithConstraints(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).heightIn(min = maxHeight),
            verticalArrangement = Arrangement.Center) {
            actions()
        }
    }
}

@Composable
private fun rememberFeedOffset(timeline: String?, reducedMotion: Boolean): State<Float> {
    var previous by remember { mutableStateOf(timeline) }
    val direction = if (androidx.compose.ui.platform.LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
    val offset = remember(timeline, reducedMotion) {
        val from = homeTimelineIds.indexOf(previous)
        val to = homeTimelineIds.indexOf(timeline)
        // キャッシュ済みの一覧は直ちに描画し、取得や位置の復元をアニメーションに依存させない。
        Animatable(if (!reducedMotion && from >= 0 && to >= 0 && from != to)
            direction * (to - from).compareTo(0) * BackMotion.feedTravelFraction else 0f)
    }
    SideEffect { previous = timeline }
    LaunchedEffect(offset) {
        if (offset.value != 0f) offset.animateTo(0f, tween(SelectionTrackDesign.motionMillis, easing = LinearOutSlowInEasing))
    }
    return offset.asState()
}

@Composable
fun HomePage(
    screen: AndroidScreen.Home,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    sessionActions: (@Composable () -> Unit)? = null,
    scroll: LazyListState = rememberLazyListState(),
    headerState: CollapsingHeaderState? = null,
    foreground: Boolean = true,
    reducedMotion: Boolean = false,
) {
    val selectTimeline: (String) -> Unit = { id ->
        if (id != screen.timeline) dispatch(AndroidUiAction.SelectTimeline(id))
    }
    val feedOffset = rememberFeedOffset(screen.timeline, reducedMotion)
    var newNotesAnchor by remember(scroll, screen.timeline) { mutableStateOf<Pair<Any, Int>?>(null) }
    var previousPostKeys by remember(scroll, screen.timeline) { mutableStateOf<Set<String>>(emptySet()) }
    val canScrollToNewNotes by rememberUpdatedState(screen.newNoteCount > 0 && !screen.loadingNewNotes)
    val entries by rememberUpdatedState(screen.posts)
    fun visibleAnchor(keys: Set<String>): Pair<Any, Int>? =
        scroll.layoutInfo.visibleItemsInfo.firstOrNull { it.key in keys }?.let { it.key to -it.offset }

    fun requestNewNotes() {
        previousPostKeys = entries.map(TimelineItem::entryKey).toSet()
        newNotesAnchor = visibleAnchor(previousPostKeys)
        dispatch(AndroidUiAction.ScrollToNewNotes)
    }
    val requestLatestNewNotes by rememberUpdatedState(::requestNewNotes)
    var requestedNewNotes by remember(scroll, screen.timeline) { mutableStateOf(false) }
    LaunchedEffect(scroll, screen.timeline) {
        snapshotFlow { scroll.isScrollInProgress }.collect { scrolling ->
            if (!scrolling) requestedNewNotes = false
        }
    }
    val newerScroll = remember(scroll, screen.timeline) {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && consumed.y + available.y > 0f &&
                    !scroll.canScrollBackward && canScrollToNewNotes && !requestedNewNotes
                ) {
                    requestedNewNotes = true
                    requestLatestNewNotes()
                }
                return Offset.Zero
            }
        }
    }
    val showError = screen.posts.isNotEmpty() && screen.loadFailed && screen.online
    val hasListHeader = sessionActions != null || showError
    SideEffect {
        if (previousPostKeys.isNotEmpty() && screen.newNoteCount == 0) {
            val anchor = visibleAnchor(previousPostKeys) ?: newNotesAnchor
            if (anchor != null) {
                val index = screen.posts.indexOfFirst { it.entryKey == anchor.first }
                if (index >= 0) scroll.requestScrollToItem(index + if (hasListHeader) 1 else 0, anchor.second)
            }
            previousPostKeys = emptySet()
            newNotesAnchor = null
        }
    }
    val drawScope = rememberCoroutineScope()
    CollapsingHeader(forceVisible = screen.posts.isEmpty(), sharedState = headerState, header = {
        HomeControls(screen.timeline, screen.openZap, colors, selectTimeline, dispatch)
    }) { headerHeight, headerVisible ->
        val density = LocalDensity.current
        val visibleHeaderHeight = if (headerVisible) headerHeight else 0.dp
        // ボタンはフィードを切り替えても同じ位置に残る。再計測前も覆われた行を既読にしない。
        var newNotesHeight by remember { mutableStateOf(0.dp) }
        Box(Modifier.fillMaxSize().nestedScroll(newerScroll).drawWithContent {
            drawContent()
            screen.onCachedMediaDrawn?.let { onDrawn -> drawScope.launch { onDrawn() } }
        }) {
            val feedSwipe = screen.timeline?.let { Modifier.swipeSelection(homeTimelineIds, it, selectTimeline) } ?: Modifier
            Box(Modifier.fillMaxSize().clipToBounds().then(feedSwipe).testTag("home-timeline")) {
                key(screen.timeline) {
                    Timeline(
                        screen.posts, colors, Modifier.fillMaxSize().graphicsLayer { translationX = size.width * feedOffset.value }, dispatch,
                        posts = true, showReplyContext = true,
                        noticeReads = screen.noticeReads,
                        noticeTopInset = if (screen.newNoteCount > 0) newNotesHeight else 0.dp,
                        topContentPadding = headerHeight,
                        headerOverlayHeight = visibleHeaderHeight,
                        homeForeground = foreground,
                        onVisibleHomePosts = screen.onVisiblePosts,
                        loadOlder = if (screen.loadOlder) { { dispatch(AndroidUiAction.LoadOlderPosts) } } else null,
                        scroll = if (screen.posts.isEmpty()) rememberLazyListState() else scroll,
                        header = if (!hasListHeader) null else ({
                            Column {
                                sessionActions?.invoke()
                                if (showError) {
                                    TimelineLoadError(colors) { dispatch(AndroidUiAction.RetryTimeline) }
                                }
                            }
                        }),
                    )
                }
            }
            if (screen.newNoteCount > 0) {
                if (screen.loadingNewNotes) {
                    LoadingBar(colors.accent, Modifier.align(Alignment.TopCenter).padding(top = visibleHeaderHeight))
                }
                Column(Modifier.align(Alignment.TopCenter).padding(top = visibleHeaderHeight)
                    .onSizeChanged { newNotesHeight = with(density) { it.height.toDp() } },
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    if (screen.newNotesError) {
                        Column(Modifier.background(colors.background)) {
                            TimelineLoadError(colors, ::requestNewNotes)
                        }
                    }
                    ConversationJumpButton(androidLabel("home.newPosts", "新しい投稿を見る（${screen.newNoteCount}件）",
                        "count" to screen.newNoteCount.toString()), colors) {
                        previousPostKeys = emptySet()
                        newNotesAnchor = null
                        dispatch(AndroidUiAction.ShowNewNotes)
                        scroll.requestScrollToItem(0)
                    }
                }
            }
            if (screen.posts.isEmpty()) {
                Column(Modifier.align(Alignment.Center).padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    when {
                        !screen.online -> Text(androidLabel("offline.bannerTitle", "オフラインです"), color = colors.secondary)
                        screen.loadFailed -> TimelineLoadError(colors) { dispatch(AndroidUiAction.RetryTimeline) }
                    }
                }
            }
            Box(Modifier.align(Alignment.BottomEnd).padding(16.dp)) {
                UiIconButton(UiIcon.Create, androidLabel("android.post.new", "新しい投稿"), Color.Black,
                    action = { dispatch(AndroidUiAction.ComposePost) }, fill = colors.accent)
            }
        }
    }
}

@Composable
fun ColumnScope.OpeningConversationPage(
    screen: AndroidScreen.OpeningConversation,
    colors: AndroidColors,
    back: () -> Unit,
    showLoadingDetail: Boolean = false,
) {
    PageHeader(screen.title, colors, onBack = back)
    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
        LoadingStatus(screen.online, screen.failed, colors, screen.retry, screen.loadingDetail.takeIf { showLoadingDetail })
        screen.showSaved?.let { SavedScreenAction(colors, it) }
    }
}

@Composable
private fun BoxScope.SavedScreenAction(colors: AndroidColors, showSaved: () -> Unit) {
    TextAction(androidLabel("android.signIn.showSaved", "保存済みの画面を見る"), colors,
        style = TextActionStyle.Outlined, modifier = Modifier.align(Alignment.BottomCenter).padding(PageHeaderDesign.inset),
        click = showSaved)
}

@Composable
private fun LoadingStatus(online: Boolean, failed: Boolean, colors: AndroidColors, retry: (() -> Unit)?, detail: String? = null) {
    when {
        !online -> Text(androidLabel("offline.bannerTitle", "オフラインです"), color = colors.secondary)
        failed -> retry?.let { TextAction(androidLabel("offline.retry", "再試行"), colors, click = it) }
        else -> ChannelLoadingIndicator(colors, detail)
    }
}

@Composable
private fun ChannelLoadingIndicator(colors: AndroidColors, detail: String?) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        CircularProgressIndicator(color = colors.accent)
        if (detail != null) {
            Text(
                detail,
                Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = colors.secondary,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
private fun TimelineLoadError(colors: AndroidColors, retry: () -> Unit) {
    FeedLoadError(androidLabel("home.loadError", "タイムラインを取得できませんでした。"), colors, retry)
}

@Composable
private fun FeedLoadError(message: String, colors: AndroidColors, retry: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(message, color = colors.secondary)
        TextAction(androidLabel("offline.retry", "再試行"), colors, click = retry)
    }
}

val LocalConversationWindow = staticCompositionLocalOf { false }
private val LocalChannelListState = staticCompositionLocalOf<LazyListState?> { null }
private val LocalCollapsedChannelSections = staticCompositionLocalOf<MutableState<ArrayList<String>>?> { null }
private val LocalCollapsedThreadChannelSections = staticCompositionLocalOf<MutableState<ArrayList<String>>?> { null }
val LocalThemeTopicFolderState = staticCompositionLocalOf<ThemeTopicFolderState?> { null }
/** 一覧を単独で表示するときと、会話の横に並べるときで共有する。 */
private val LocalChannelListFilter = staticCompositionLocalOf<MutableState<ChannelListFilter>?> { null }

// 会話の既読位置にはスレッド返信へのメンションが反映されない。
private val ChannelItem.hasUnreadActivity: Boolean get() = unread || unreadMentions > 0

/**
 * 「未読」フィルターで残す行。ピン留め・参加中・DM のどれでも未読の会話だけを残し、空になった区分は出さない。
 * 作成前のセルフ DM の行は未読にならないので消える。横に並べて開いている会話は、読んでも一覧から消えないよう残す。
 */
internal fun unreadOnlySections(sections: List<ChannelSection>, keep: Set<String?>): List<ChannelSection> =
    sections.map { section -> section.copy(channels = section.channels.filter { it.hasUnreadActivity || it.id in keep }) }
        .filter { it.channels.isNotEmpty() }

@Composable
fun ColumnScope.BubblePage(
    screen: AndroidScreen.Bubble,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    sessionActions: (@Composable () -> Unit)? = null,
) {
    TopPageHeader(androidLabel("bubbleChat.title", "Bubble"), colors) {
        if (screen.participants.isNotEmpty()) UiIconButton(UiIcon.Bubble, androidLabel("bubbleChat.participants", "参加者"), colors.foreground,
            { dispatch(AndroidUiAction.OpenSetting("bubble-participants")) })
    }
    sessionActions?.invoke()
    Text(androidLabel("android.bubble.description", "入力中の内容がリアルタイムに表示されます"), Modifier.padding(16.dp),
        color = colors.secondary, fontSize = 13.sp)
    // 入力途中の URL は展開しない。#チャンネル は同期済みの一覧だけで解決する。
    CompositionLocalProvider(LocalChannelLinks provides null) {
        TimelineWithInput(screen.entries, screen.input, colors, dispatch)
    }
}

@Composable
fun ColumnScope.ThreadPage(
    screen: AndroidScreen.Thread, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
    foreground: Boolean = true, reducedMotion: Boolean = false, settingsAvailable: Boolean = true,
) {
    val back = { dispatch(AndroidUiAction.Back) }
    PageHeader(
        androidLabel("threads.title", "スレッド"), colors, onBack = back,
        onOpen = if (settingsAvailable) ({ dispatch(AndroidUiAction.OpenSetting("thread-settings")) }) else null,
    ) {
        when {
            screen.headerAction != null -> TextAction(
                screen.headerAction.label, colors, enabled = screen.headerAction.enabled,
                style = TextActionStyle.Neutral,
                modifier = Modifier.testTag("thread-header-action"),
            ) { dispatch(AndroidUiAction.OpenSetting(screen.headerAction.id)) }
            screen.archivedBadge -> Text(
                androidLabel("moderation.archived", "アーカイブ済み"),
                Modifier.testTag("thread-archived-badge"),
                color = colors.secondary, fontSize = 13.sp, maxLines = 1,
            )
        }
    }
    val encryptedLabel = androidLabel("e2ee.badge", "暗号化")
    Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
        .semantics { if (screen.lockedTitle) stateDescription = encryptedLabel },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (screen.lockedTitle) UiGlyph(UiIcon.ChannelLockKeyhole, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
        Text("# ${screen.channelName}", Modifier.weight(1f, fill = false),
            color = colors.secondary, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    val entries = remember(screen.root, screen.replies) { listOf(screen.root) + screen.replies }
    TimelineWithInput(entries, screen.input, colors, dispatch,
        awaitingViewport = screen.awaitingViewport,
        focusMessage = screen.focusMessage,
        focusRequest = screen.focusRequest,
        threadParentId = screen.root.id,
        visitId = screen.visitId,
        historyReady = screen.historyReady, reducedMotion = reducedMotion,
        noticeReads = screen.noticeReads.takeIf { foreground },
        historicalWindow = screen.historicalWindow,
        hideComposer = !settingsAvailable,
        returnToLatest = screen.returnToLatest,
        initialViewport = screen.initialViewport,
        onViewport = screen.onViewport.takeIf { foreground },
        conversationPreviews = true,
        channelComposer = true,
        loadEarlier = screen.loadEarlierHistory ?: if (screen.loadOlder) { { dispatch(AndroidUiAction.LoadOlderMessages) } } else null,
        loadLater = screen.loadLaterHistory)
}

@Composable
fun ColumnScope.ConversationPage(
    screen: AndroidScreen.Conversation,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    back: () -> Unit,
    interaction: AndroidInteractionSettings = AndroidInteractionSettings(),
    foreground: Boolean = true,
    showLoadingDetail: Boolean = false,
) {
    val preview = LocalConversationPreview.current
    val previewHeader = LocalPreviewHeader.current
    val headerState = remember(previewHeader) {
        previewHeader?.let {
            CollapsingHeaderState().apply {
                height = it.height
                visible = it.visible
            }
        }
    }
    val route = screen.routeKey()
    val density = LocalDensity.current
    val active = LocalPageActive.current
    val interactive = LocalPageInteractive.current
    val menu = remember(screen.id, screen.visitId, interactive) { MutableTransitionState(false) }
    // 開閉中も既読の報告を止める。メニューの状態は報告先がある本文だけで読む。
    val menuVisible by remember(menu) {
        derivedStateOf { menu.targetState || menu.currentState || !menu.isIdle }
    }
    CollapsingHeader(
        header = {
            ConversationChannelHeader(screen, colors, dispatch, back, menu,
                onDismiss = { menu.targetState = false },
                onToggle = { if (interactive) menu.targetState = !menu.targetState },
                reducedMotion = interaction.reducedMotion)
        },
        sharedState = headerState,
        motionMillis = if (interaction.reducedMotion) 0 else ChannelConversationDesign.scrollMotionMillis,
        bodyModifier = { height, headerProgress -> Modifier.conversationSurface(colors, height, headerProgress) },
    ) { headerHeight, headerVisible ->
        if (preview != null && active) SideEffect {
            preview.header = ConversationHeaderPosition(route, with(density) { headerHeight.roundToPx() }, headerVisible)
        }
        val visibleHeaderHeight = if (headerVisible) headerHeight else 0.dp
        val hasStatusAboveHistory = screen.retrySync != null
        if (hasStatusAboveHistory) Spacer(Modifier.height(visibleHeaderHeight))
        screen.retrySync?.let { retry ->
            FeedLoadError(androidLabel("common.errors.network", "通信エラー"), colors, retry)
        }
        // ページ取得の前後で引数内のラムダの有無が変わると、Compose が一覧のスクロール状態を作り直す。
        val loadOlder = { dispatch(AndroidUiAction.LoadOlderMessages) }
        val loadEarlier = screen.loadEarlierHistory ?: loadOlder.takeIf { screen.loadOlder }
        TimelineWithInput(screen.entries, screen.input, colors, dispatch, swipeReply = interaction.swipeReply, allowThreads = true, focusMessage = screen.focusMessage, focusRequest = screen.focusRequest, historyReady = screen.historyReady, reducedMotion = interaction.reducedMotion,
            conversationRoute = route,
            awaitingViewport = screen.awaitingViewport,
            initialViewport = screen.initialViewport,
            onViewport = screen.onViewport.takeIf { foreground },
            conversationPreviews = true,
            channelComposer = true,
            visitId = screen.visitId,
            unreadPositionPending = screen.unreadPositionPending,
            showPendingHistory = screen.showPendingHistory,
            allowUnreadReposition = screen.allowUnreadReposition,
            loadingDetail = screen.loadingDetail.takeIf { showLoadingDetail },
            returnToLatest = screen.returnToLatest,
            jumpToUnread = screen.jumpToUnread,
            unreadJumpOffline = screen.unreadJumpOffline,
            cancelUnreadJump = screen.cancelUnreadJump,
            historicalWindow = screen.historicalWindow,
            hideComposer = screen.hideComposer,
            onUnreadPositioned = screen.onUnreadPositioned,
            noticeReads = screen.noticeReads?.takeIf { foreground && !menuVisible },
            onReadThrough = screen.onReadThrough?.takeIf { foreground && !screen.unreadHistoryIncomplete && !menuVisible },
            headerMeasured = headerHeight > 0.dp,
            topContentPadding = if (hasStatusAboveHistory) 0.dp else headerHeight,
            headerOverlayHeight = if (hasStatusAboveHistory) 0.dp else visibleHeaderHeight,
            loadEarlier = loadEarlier,
            loadLater = screen.loadLaterHistory)
    }
}

private fun Modifier.conversationSurface(
    colors: AndroidColors,
    headerHeight: Dp,
    headerProgress: State<Float>,
) = drawWithCache {
    val reveal = headerProgress.value
    val design = ChannelConversationDesign
    val top = (headerHeight.toPx() * reveal).coerceAtMost(size.height)
    val corner = CornerRadius(design.topCorner.toPx() * reveal)
    val outline = Path().apply {
        addRoundRect(RoundRect(Rect(0f, top, size.width, size.height), topLeft = corner, topRight = corner))
    }
    onDrawWithContent {
        drawRect(colors.headerLight)
        clipPath(outline) {
            drawRect(colors.background)
            this@onDrawWithContent.drawContent()
        }
    }
}

@Composable
fun ColumnScope.ChannelPage(
    screen: AndroidScreen.Channels,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    reducedMotion: Boolean = false,
    sessionActions: (@Composable () -> Unit)? = null,
    channelListFilterState: MutableState<ChannelListFilter>? = null,
    collapsedThreadSections: MutableState<ArrayList<String>>? = null,
) {
    val filterState = channelListFilterState ?: LocalChannelListFilter.current ?: rememberSaveable { mutableStateOf(ChannelListFilter.All) }
    var requestedFilter by filterState
    val availableFilters = ChannelListFilter.entries.filter { option ->
        when (option) {
            ChannelListFilter.All -> true
            ChannelListFilter.Unread -> screen.unreadReady
            ChannelListFilter.JoinedThreads -> screen.threadsLoaded || screen.threadsFailed
        }
    }
    // 復元したフィルターが使えるようになるまで、全件を表示する。
    val filter = requestedFilter.takeIf { it in availableFilters } ?: ChannelListFilter.All
    val collapsedState: MutableState<ArrayList<String>> = LocalCollapsedChannelSections.current
        ?: rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    val filteringThreads = filter == ChannelListFilter.JoinedThreads
    // スレッドは最初から見えるようにし、絞り込み中の開閉を通常の一覧へ持ち越さない。
    val threadCollapsedState = collapsedThreadSections ?: LocalCollapsedThreadChannelSections.current
        ?: rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    var collapsedSections by if (filteringThreads) threadCollapsedState else collapsedState
    val themeTopicFolderState = LocalThemeTopicFolderState.current.takeUnless { filteringThreads }
    val scroll = LocalChannelListState.current ?: rememberLazyListState()
    // 作成用の行（セルフ DM）だけでは、実際のチャンネルが復元されたとみなさない。
    val visibleScroll = if (screen.sections.any { section -> section.channels.any { it.id != SelfDmPendingId } }) scroll else rememberLazyListState()
    fun selectFilter(option: ChannelListFilter) {
        if (option != requestedFilter) {
            requestedFilter = option
            scroll.requestScrollToItem(0)
        }
    }
    ChannelControls(filter, availableFilters, colors, ::selectFilter, dispatch)
    val swipeDirection = if (androidx.compose.ui.platform.LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
    val chooseFilter by rememberUpdatedState<(ChannelListFilter) -> Unit>(::selectFilter)
    val filterSwipe = Modifier.pointerInput(filter, availableFilters, swipeDirection) {
        val distance = ChannelListDesign.filterSwipeDistance.toPx()
        var drag = 0f
        detectHorizontalDragGestures(
            onDragStart = { drag = 0f },
            onDragEnd = {
                if (kotlin.math.abs(drag) >= distance) {
                    val next = if (drag * swipeDirection < 0) {
                        availableFilters.firstOrNull { it.ordinal > filter.ordinal }
                    } else {
                        availableFilters.lastOrNull { it.ordinal < filter.ordinal }
                    }
                    next?.let(chooseFilter)
                }
            },
            onHorizontalDrag = { _, delta -> drag += delta },
        )
    }
    val keepChannels = setOf(screen.selected, screen.openChannelId)
    val filteringUnread = filter == ChannelListFilter.Unread
    val sections = remember(filter, screen.sections, keepChannels) {
        when (filter) {
            ChannelListFilter.All -> screen.sections
            ChannelListFilter.Unread -> unreadOnlySections(screen.sections, keepChannels)
            ChannelListFilter.JoinedThreads -> screen.sections.mapNotNull { section ->
                val channels = section.channels.filter { !it.direct && (it.threads.isNotEmpty() || it.id in keepChannels) }
                section.copy(channels = channels).takeIf { channels.isNotEmpty() }
            }
        }
    }
    // 未読の最初の子が入れ替わっても、見出しは全件表示の順を保つ。
    val joinedEntries = remember(screen.sections, screen.themeTopics, sections) {
        val joined = screen.sections.firstOrNull { it.kind == ChannelSectionKind.Joined }
        val visible = sections.firstOrNull { it.kind == ChannelSectionKind.Joined }
        if (joined == null || visible == null || screen.themeTopics.isEmpty()) emptyList()
        else themeTopicFolders(joined.channels, screen.themeTopics, visible.channels)
    }
    val hasJoinedThreads = filteringThreads && sections.any { section -> section.channels.any { it.threads.isNotEmpty() } }
    // スレッドだけに絞った結果が空でも、失敗した取得の再試行や次ページを開ける。
    val canShowThreads = filteringThreads || sections.any { section ->
        section.kind != ChannelSectionKind.DirectMessages && section.kind.name !in collapsedSections &&
            section.channels.any { !it.direct }
    }
    fun LazyListScope.channelRows(channels: List<ChannelItem>, inFolder: Boolean = false) {
        val channelIndent = if (inFolder) ChannelListDesign.hierarchyIndent else 0.dp
        channels.forEachIndexed { channelIndex, channel ->
            val lastChannel = !inFolder || channelIndex == channels.lastIndex
            item(key = channel.id) {
                val motion = if (reducedMotion) Modifier else Modifier.animateItem()
                ChannelListRow(
                    channel, colors, selected = channel.id == screen.selected, indent = channelIndent,
                    modifier = motion.channelGroupSurface(colors, first = !inFolder,
                        last = lastChannel && channel.threads.isEmpty()),
                ) { dispatch(AndroidUiAction.OpenChannel(channel.id)) }
            }
            itemsIndexed(channel.threads, key = { _, thread -> "thread:${thread.id}" }) { index, thread ->
                val motion = if (reducedMotion) Modifier else Modifier.animateItem()
                ChannelThreadRow(channel.id, thread, colors, dispatch, current = thread.id == screen.selected,
                    modifier = motion.channelGroupSurface(colors, last = lastChannel && index == channel.threads.lastIndex),
                    indent = channelIndent + ChannelListDesign.hierarchyIndent)
            }
        }
    }
    LazyColumn(Modifier.weight(1f).then(filterSwipe).testTag("channel-list"), state = visibleScroll, contentPadding = PaddingValues(
        horizontal = ChannelListDesign.inset, vertical = ChannelListDesign.gap,
    )) {
        if (filteringUnread && sections.isEmpty()) item(key = "channels:unread-empty") {
            Text(androidLabel("catchUp.empty", "未読の会話はありません"),
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 24.dp).testTag("channels-unread-empty")
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = colors.secondary, textAlign = TextAlign.Center)
        }
        if (filteringThreads && !hasJoinedThreads && !screen.threadsFailed && !screen.moreThreads) {
            item(key = "threads:empty") {
                Text(androidLabel("android.channels.noJoinedThreads", "表示できる参加中のスレッドはありません"),
                    Modifier.fillMaxWidth().padding(vertical = ChannelListDesign.emptyPadding)
                    .semantics { liveRegion = LiveRegionMode.Polite }, color = colors.secondary, textAlign = TextAlign.Center,
                    style = LocalTextStyle.current.copy(lineBreak = LineBreak.Heading))
            }
        }
        sections.forEach { section ->
            val sectionKey = section.kind.name
            val dm = section.kind == ChannelSectionKind.DirectMessages
            val expanded = sectionKey !in collapsedSections
            item(key = "channel-section:$sectionKey") {
                ChannelSectionHeader(section.label, colors, expanded, reducedMotion,
                    modifier = if (reducedMotion) Modifier else Modifier.animateItem(),
                    unread = !expanded && section.channels.any(ChannelItem::hasUnreadActivity),
                    onCreateDm = if (dm) { { dispatch(AndroidUiAction.CreateDm) } } else null,
                ) {
                    collapsedSections = ArrayList(if (expanded) collapsedSections + sectionKey else collapsedSections - sectionKey)
                }
            }
            if (!expanded) return@forEach
            if (section.kind == ChannelSectionKind.Joined && screen.themeTopics.isNotEmpty()) {
                joinedEntries.forEach { entry ->
                    when (entry) {
                        is ChannelListEntry.Channel -> channelRows(listOf(entry.channel))
                        is ChannelListEntry.Folder -> {
                            val folderKey = "theme-topic:${entry.topic.prefix}"
                            val folderOpen = themeTopicFolderState?.isOpen(entry.topic.prefix) ?: (folderKey !in collapsedSections)
                            val visibleChannels = if (folderOpen) entry.channels else entry.channels.filter {
                                it.hasUnreadActivity || it.id == screen.openChannelId || (filteringUnread && it.id in keepChannels)
                            }
                            item(key = folderKey) {
                                // 消える見出しを元の位置に重ねず、残る項目だけを移動する。
                                val motion = if (reducedMotion) Modifier else Modifier.animateItem(fadeOutSpec = null)
                                ChannelSectionHeader(entry.topic.name, colors, folderOpen, reducedMotion, onCreateDm = null,
                                    modifier = motion.channelGroupSurface(colors, first = true, last = visibleChannels.isEmpty()),
                                    icon = UiIcon.Folder, unread = entry.channels.any(ChannelItem::hasUnreadActivity),
                                ) {
                                    if (themeTopicFolderState != null) {
                                        themeTopicFolderState.setOpen(entry.topic.prefix, !folderOpen)
                                    } else {
                                        collapsedSections = ArrayList(if (folderOpen) collapsedSections + folderKey else collapsedSections - folderKey)
                                    }
                                }
                            }
                            channelRows(visibleChannels, inFolder = true)
                        }
                    }
                }
            } else {
                channelRows(section.channels)
            }
        }
        if (canShowThreads && screen.threadsFailed) item(key = "threads:error") {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp).testTag("threads-error"),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(androidLabel("threads.indexError", "スレッド一覧を取得できませんでした。"), Modifier.weight(1f),
                    color = colors.secondary, fontSize = 13.sp)
                TextAction(androidLabel("threads.retry", "再試行"), colors, enabled = !screen.threadsLoading,
                    style = TextActionStyle.Plain, icon = UiIcon.Refresh) { dispatch(AndroidUiAction.RetryThreads) }
            }
        }
        if (canShowThreads && screen.moreThreads && !screen.threadsFailed) item(key = "threads:more") {
            Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp), contentAlignment = Alignment.CenterStart) {
                TextAction(androidLabel("threads.more", "さらに表示"), colors, enabled = !screen.threadsLoading,
                    style = TextActionStyle.Plain, icon = UiIcon.Refresh) { dispatch(AndroidUiAction.LoadMoreThreads) }
            }
        }
    }
    sessionActions?.invoke()
}

private fun Modifier.channelGroupSurface(colors: AndroidColors, first: Boolean = false, last: Boolean = false): Modifier {
    val top = if (first) ChannelListDesign.groupCorner else 0.dp
    val bottom = if (last) ChannelListDesign.groupCorner else 0.dp
    return padding(bottom = if (last) ChannelListDesign.groupGap else 0.dp)
        .clip(RoundedCornerShape(topStart = top, topEnd = top, bottomStart = bottom, bottomEnd = bottom))
        .background(colors.inputSurface)
}

@Composable
private fun ChannelSectionHeader(
    title: String, colors: AndroidColors, expanded: Boolean, reducedMotion: Boolean, onCreateDm: (() -> Unit)?,
    modifier: Modifier = Modifier, icon: UiIcon? = null, unread: Boolean = false, onToggle: () -> Unit,
) {
    val open = androidLabel("common.open", "開く")
    val close = androidLabel("cards.showLess", "折りたたむ")
    val unreadLabel = androidLabel("notifications.unreadStatus", "未読")
    val ltr = androidx.compose.ui.platform.LocalLayoutDirection.current == LayoutDirection.Ltr
    val rotation by animateFloatAsState(
        if (expanded) 0f else if (ltr) -90f else 90f,
        animationSpec = if (reducedMotion) snap() else tween(ChannelListDesign.folderMotionMillis),
        label = "Channel folder chevron",
    )
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f)
                .heightIn(min = AndroidControlSize.target)
                .clip(if (icon == null) ChannelListDesign.selectionShape else PopupDesign.menuShape)
                .clickable(role = Role.Button, onClickLabel = if (expanded) close else open, onClick = onToggle)
                .semantics {
                    heading()
                    if (unread) stateDescription = unreadLabel
                    val toggleSection = {
                        onToggle()
                        true
                    }
                    if (expanded) collapse(close, toggleSection) else expand(open, toggleSection)
                }.padding(start = if (icon == null) ChannelListDesign.rowInset else ChannelListDesign.rowInset + ChannelListDesign.selectionInset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) {
                ChannelRowIconSlot { UiGlyph(icon, colors.secondary, AndroidControlSize.inlineIcon) }
                Spacer(Modifier.width(ChannelListDesign.gap))
                ChannelRowTitle(title, colors, unread, Modifier.weight(1f))
            } else {
                Text(title, Modifier.weight(1f), color = if (unread) colors.unreadConversationName else colors.secondary,
                    fontSize = 13.sp, fontWeight = if (unread) AndroidWeights.unreadConversation else AndroidWeights.label)
            }
            Box(Modifier.size(AndroidControlSize.target), contentAlignment = Alignment.Center) {
                Box(Modifier.graphicsLayer { rotationZ = rotation }) {
                    UiGlyph(UiIcon.ExpandMore, colors.secondary, AndroidControlSize.inlineIcon)
                }
            }
        }
        if (onCreateDm != null) {
            MaterialIconAction(UiIcon.Add, androidLabel("android.channels.createDm", "DMを作成"), colors.secondary,
                onCreateDm, iconSize = AndroidControlSize.inlineIcon)
        }
    }
}

@Composable
private fun ChannelTreeRow(
    modifier: Modifier, colors: AndroidColors, selected: Boolean, onOpen: () -> Unit,
    indent: Dp, status: String? = null, label: String? = null,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier.fillMaxWidth().padding(horizontal = ChannelListDesign.selectionInset)
            .heightIn(min = AndroidControlSize.target)
            .clip(ChannelListDesign.selectionShape)
            .then(if (selected) Modifier.background(colors.headerLight) else Modifier)
            .clickable(role = Role.Button, onClick = onOpen)
            .semantics {
                this.selected = selected
                if (status != null) stateDescription = status
                if (label != null) contentDescription = label
            }
            .padding(start = ChannelListDesign.rowInset + indent, end = ChannelListDesign.rowInset),
        horizontalArrangement = Arrangement.spacedBy(ChannelListDesign.gap),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

@Composable
private fun ChannelListRow(channel: ChannelItem, colors: AndroidColors, selected: Boolean,
    modifier: Modifier, indent: Dp, onOpen: () -> Unit) {
    val mentionDescription = if (channel.unreadMentions > 0) {
        val label = androidLabel("notifications.mentionContext", "メンション")
        val unread = androidLabel("notifications.unreadStatus", "未読")
        "${channel.title}, $label, $unread ${channel.unreadMentions}"
    } else null
    val status = buildList {
        if (channel.unread && mentionDescription == null) add(androidLabel("notifications.unreadStatus", "未読"))
        if (!channel.direct && channel.isPrivate) add(androidLabel("channelLink.privateChannel", "非公開チャンネル"))
        if (channel.encrypted) add(androidLabel("e2ee.badge", "暗号化"))
    }.joinToString(", ")
    ChannelTreeRow(
        modifier, colors, selected, onOpen, indent, status = status.ifEmpty { null }, label = mentionDescription,
    ) {
        ChannelRowIconSlot {
            when {
                channel.groupDm -> UiGlyph(UiIcon.Groups, colors.secondary)
                channel.isUserName || channel.avatar != null ->
                    TimelineAvatar(channel.title, channel.avatar, colors, size = AndroidControlSize.icon)
                channel.direct -> UiGlyph(UiIcon.Person, colors.secondary)
                else -> {
                    val icon = when {
                        channel.encrypted -> UiIcon.ChannelLockKeyhole
                        channel.isPrivate -> UiIcon.ChannelLock
                        else -> UiIcon.ChannelHash
                    }
                    UiGlyph(icon, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
                }
            }
        }
        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(ChannelListDesign.gap),
            verticalAlignment = Alignment.CenterVertically) {
            ChannelRowTitle(channel.title, colors, channel.hasUnreadActivity, Modifier.weight(1f, fill = false),
                isUserName = channel.isUserName)
            // 名前が省略されても暗号化 DM の印は名前のすぐ隣に残す。
            if (channel.direct && channel.encrypted) {
                UiGlyph(UiIcon.ChannelLockKeyhole, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
            }
        }
        if (channel.unreadMentions > 0) ChannelMentionBadge(channel.unreadMentions)
    }
}

@Composable
private fun ChannelMentionBadge(count: Int) {
    val design = ChannelMentionBadgeDesign
    Box(
        Modifier.clearAndSetSemantics {}.sizeIn(minWidth = design.minimum, minHeight = design.minimum)
            .background(design.background, CircleShape).padding(horizontal = design.horizontalPadding),
        contentAlignment = Alignment.Center,
    ) {
        Text(if (count > 99) "99+" else count.toString(), color = Color.White, fontSize = design.fontSize,
            lineHeight = design.lineHeight, fontWeight = AndroidWeights.emphasis, maxLines = 1)
    }
}

@Composable
private fun ChannelRowIconSlot(content: @Composable BoxScope.() -> Unit) {
    Box(Modifier.size(AndroidControlSize.icon), contentAlignment = Alignment.Center, content = content)
}

@Composable
private fun ChannelRowTitle(
    title: String, colors: AndroidColors, unread: Boolean, modifier: Modifier, isUserName: Boolean = false,
) {
    Text(
        title,
        modifier,
        color = if (unread) colors.unreadConversationName else colors.readConversationName,
        fontWeight = when {
            unread -> AndroidWeights.unreadConversation
            isUserName -> AndroidWeights.userName
            else -> AndroidWeights.body
        },
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** チャンネルの下に字下げして並べる、参加中のスレッド（Web のサイドバーと iOS のチャンネル一覧と同じ）。 */
@Composable
private fun ChannelThreadRow(
    channelId: String, thread: ChannelThreadItem, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit, current: Boolean = false,
    modifier: Modifier, indent: Dp,
) {
    val label = androidLabel("threads.sidebarOpen", "スレッドを開く: ${thread.title}（${thread.replies} 件の返信）",
        "title" to thread.title, "count" to thread.replies.toString())
    ChannelTreeRow(
        modifier, colors, current, indent = indent, label = label,
        onOpen = { dispatch(AndroidUiAction.OpenChannelThread(channelId, thread.id)) },
    ) {
        ChannelRowIconSlot { UiGlyph(UiIcon.Bubble, colors.secondary, iconSize = AndroidControlSize.inlineIcon) }
        Text(thread.title, Modifier.weight(1f), color = colors.readConversationName, fontSize = ChannelListDesign.threadTitleSize,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(thread.replies.toString(), color = colors.secondary, fontSize = ChannelListDesign.replyCountSize)
    }
}

private const val ConversationEndKey = "conversation:end"

/** The first layout already has a scroll request from composition. Confirm it without measuring twice. */
private class TimelinePlacement(private val scroll: LazyListState) {
    private data class Request(val index: Int, val offset: Int, val previousLayout: LazyListLayoutInfo)

    private var pending: Request? = null

    fun clear() {
        pending = null
    }

    fun request(index: Int, offset: Int = 0) {
        if (pending?.let { it.index == index && it.offset == offset } == true) return
        pending = Request(index, offset, scroll.layoutInfo)
        scroll.requestScrollToItem(index, offset)
    }

    suspend fun complete(index: Int, offset: Int = 0, requireVisible: Boolean = false) {
        val request = pending
        if (request != null && request.index == index && request.offset == offset) {
            snapshotFlow {
                val layout = scroll.layoutInfo
                layout !== request.previousLayout && layout.totalItemsCount > 0 &&
                    (!requireVisible || layout.visibleItemsInfo.any { it.index == index })
            }.first { it }
            if (pending === request) clear()
        } else {
            clear()
            scroll.scrollToItem(index, offset)
        }
    }
}

/**
 * 末尾の目印 (高さ 0) だけが表示範囲の下に残っているか。目印の直前の行が下端に揃うと、目印は表示範囲に
 * 入らず `canScrollForward` が真のまま残る。そこで末尾へのスクロールを要求すると同じ位置に戻り、
 * 再描画が止まらなくなるため、この状態は末尾にいるとみなす。
 */
private fun onlyEndAnchorBelow(layout: LazyListLayoutInfo, hasEndAnchor: Boolean): Boolean {
    if (!hasEndAnchor) return false
    val last = layout.visibleItemsInfo.lastOrNull() ?: return false
    return last.index == layout.totalItemsCount - 2 &&
        last.offset + last.size <= layout.viewportEndOffset - layout.afterContentPadding
}

/** 末尾まで表示しているか。末尾の目印だけが下に残っている状態も末尾とみなす。 */
private fun LazyListState.reachedEnd(hasEndAnchor: Boolean): Boolean =
    !canScrollForward || onlyEndAnchorBelow(layoutInfo, hasEndAnchor)

/** 「最新のメッセージへ」を出す、画面の下に隠れたメッセージの件数。Web・TUI と同じ値。 */
internal const val ReturnToLatestThreshold = 100

/** 画面の下端にある行の位置から、最新までに隠れている件数がしきい値以上かを返す。 */
internal fun isFarFromLatest(lastVisibleIndex: Int, count: Int, threshold: Int = ReturnToLatestThreshold): Boolean =
    lastVisibleIndex >= 0 && count > 0 && count - 1 - lastVisibleIndex >= threshold

@Composable
private fun ConversationJumpButton(
    label: String,
    colors: AndroidColors,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val interactions = remember { MutableInteractionSource() }
    Box(
        Modifier.heightIn(min = AndroidControlSize.target)
            .clickable(interactions, indication = null, enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            Modifier.clip(CircleShape).background(if (enabled) colors.accent else colors.inputBoundary)
                .indication(interactions, ripple(bounded = false, color = Color.Black))
                .padding(horizontal = 12.dp, vertical = 6.dp),
            color = if (enabled) Color.Black else colors.secondary,
            fontSize = 12.sp,
            fontWeight = AndroidWeights.emphasis,
        )
    }
}

/** Reaching an edge requests its next page; unchanged edges can be retried by scrolling again. */
@Composable
private fun TimelinePageTrigger(
    atEdge: Boolean,
    positioned: Boolean,
    gestures: Int,
    edgeKey: String?,
    load: (() -> Unit)?,
    requireGesture: Boolean = false,
) {
    val request by rememberUpdatedState(load)
    var servedGesture by remember { mutableIntStateOf(0) }
    var servedEdge by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(atEdge, positioned, gestures, edgeKey, load != null) {
        if (!atEdge || edgeKey == null || request == null) return@LaunchedEffect
        if (requireGesture) {
            if (gestures <= servedGesture) return@LaunchedEffect
        } else if (!positioned || (gestures <= servedGesture && edgeKey == servedEdge)) {
            return@LaunchedEffect
        }
        servedGesture = gestures
        servedEdge = edgeKey
        request?.invoke()
    }
}

@Composable
fun ColumnScope.TimelineWithInput(
    entries: List<TimelineItem>,
    input: TimelineInput,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    swipeReply: Boolean = false,
    allowThreads: Boolean = false,
    focusMessage: String? = null,
    focusRequest: String? = focusMessage,
    posts: Boolean = false,
    historyReady: Boolean = true,
    loadEarlier: (() -> Unit)? = null,
    loadLater: (() -> Unit)? = null,
    headerMeasured: Boolean = true,
    topContentPadding: Dp = 0.dp,
    headerOverlayHeight: Dp = 0.dp,
    visitId: String = "",
    unreadPositionPending: Boolean = false,
    showPendingHistory: Boolean = false,
    allowUnreadReposition: Boolean = true,
    loadingDetail: String? = null,
    returnToLatest: (() -> Unit)? = null,
    jumpToUnread: (() -> Unit)? = null,
    unreadJumpOffline: Boolean = false,
    cancelUnreadJump: (() -> Unit)? = null,
    historicalWindow: Boolean = false,
    hideComposer: Boolean = false,
    onUnreadPositioned: (() -> Unit)? = null,
    noticeReads: MessageNoticeReads? = null,
    onReadThrough: ((String?) -> Unit)? = null,
    reducedMotion: Boolean = false,
    imeInsets: WindowInsets = WindowInsets.ime.exclude(WindowInsets.systemBars),
    conversationRoute: String? = null,
    conversationPreviews: Boolean = false,
    channelComposer: Boolean = false,
    initialViewport: ConversationViewport? = null,
    onViewport: ((ConversationViewport) -> Unit)? = null,
    threadParentId: String? = null,
    composerHint: String? = null,
    awaitingViewport: Boolean = false,
) {
    val previewPosition = LocalPreviewPosition.current
    val scroll = rememberLazyListState()
    val placement = remember(scroll) { TimelinePlacement(scroll) }
    val scrollScope = rememberCoroutineScope()
    val endIndex = if (allowThreads) entries.size else entries.lastIndex
    var latestButtonHeight by remember {
        mutableStateOf(AndroidControlSize.target + AndroidControlSize.postActionInset)
    }
    val density = LocalDensity.current
    var positioned by rememberSaveable { mutableStateOf(previewPosition != null) }
    // スレッドは、親が先頭にあるので、最初から先頭に見える。利用者がスクロールするまでは、古い返信を読まない。
    var drags by remember { mutableIntStateOf(0) }
    // ドラッグだけでなく、フリングやアクセシビリティ操作のスクロールも、1 回の操作として数える。
    LaunchedEffect(scroll) {
        snapshotFlow { scroll.isScrollInProgress }.collect { if (it) drags++ }
    }
    var openedTarget by rememberSaveable { mutableStateOf<String?>(null) }
    var automaticLinkPosition by rememberSaveable { mutableStateOf(false) }
    val emptyUnreadHistory = historicalWindow && focusRequest != null && focusMessage == null && entries.isEmpty()
    val readyToPage = positioned && (focusRequest == null || openedTarget == focusRequest)
    val atTop by remember(historicalWindow) {
        derivedStateOf { if (historicalWindow) !scroll.canScrollBackward else scroll.firstVisibleItemIndex == 0 }
    }
    val atEnd by remember(allowThreads) { derivedStateOf { scroll.reachedEnd(allowThreads) } }
    TimelinePageTrigger(atTop, readyToPage, drags, entries.firstOrNull()?.entryKey, loadEarlier,
        requireGesture = !allowThreads && !historicalWindow)
    TimelinePageTrigger(atEnd, readyToPage, drags, entries.lastOrNull()?.entryKey, loadLater)
    // 全行が消えると端の行を使ったページ取得ができない。空になったときだけ隣のページを要求する。
    val adjacentPage = loadLater ?: loadEarlier
    LaunchedEffect(emptyUnreadHistory, focusRequest, adjacentPage != null) {
        if (emptyUnreadHistory && openedTarget != focusRequest) {
            openedTarget = focusRequest
            positioned = true
            adjacentPage?.invoke()
        }
    }
    var jumpRequest by remember(visitId) { mutableStateOf<String?>(null) }
    var jumpIntensity by remember { mutableFloatStateOf(0f) }
    LaunchedEffect(jumpRequest, focusRequest, reducedMotion) {
        jumpIntensity = 0f
        if (focusRequest != null && jumpRequest == focusRequest) {
            jumpIntensity = 0.5f
            kotlinx.coroutines.delay(if (reducedMotion) 1500L else 650L)
            if (!reducedMotion) {
                val fadeStart = withFrameNanos { it }
                while (jumpIntensity > 0f) {
                    jumpIntensity = withFrameNanos { frame ->
                        0.5f * (1f - (frame - fadeStart) / 250_000_000f).coerceAtLeast(0f)
                    }
                }
            }
            jumpIntensity = 0f
        }
    }
    var seenFocusRequest by rememberSaveable { mutableStateOf<String?>(null) }
    var followedSend by rememberSaveable { mutableStateOf<String?>(null) }
    var anchor by rememberSaveable { mutableStateOf<String?>(null) }
    val savedViewport = remember(awaitingViewport) {
        initialViewport.takeIf { focusRequest == null && previewPosition == null && anchor == null && !positioned }
    }
    val restoredAnchor = remember(awaitingViewport) { previewPosition?.anchor ?: anchor ?: savedViewport?.messageId }
    val restoredOffset = remember(awaitingViewport) {
        previewPosition?.offset ?: savedViewport?.offset ?: scroll.firstVisibleItemScrollOffset
    }
    // 保存した末尾を表示中は、既読位置の確定前でもカードや画像の高さの変化に追従する。
    // 未読への移動は確定時に行うため、ここでは positioned や consumedVisit を進めない。
    // ヘッダーだけが表示された段階では、復元対象の末尾追従を消費しない。
    var followEnd by if (awaitingViewport) remember { mutableStateOf(false) } else rememberSaveable {
        mutableStateOf(savedViewport?.followTail == true && !historicalWindow && unreadPositionPending && showPendingHistory)
    }
    val preview = LocalConversationPreview.current
    if (!awaitingViewport && preview != null && conversationRoute != null) {
        DisposableEffect(preview, conversationRoute, scroll) {
            onDispose {
                preview.position = anchor?.takeUnless { followEnd }?.let {
                    ConversationPosition(conversationRoute, it, scroll.firstVisibleItemScrollOffset)
                }
            }
        }
    }
    var restorePending by remember(awaitingViewport) { mutableStateOf(restoredAnchor != null && !followEnd) }
    // 最新への復帰や未読の先頭が消えたときは、末尾で要求を完了する。次のページの投稿には再移動しない。
    val focusEnd = allowThreads && focusRequest != null && focusMessage == null
    val restoringThreadParent = historicalWindow && threadParentId != null && initialViewport?.messageId == threadParentId
    val historyViewportIndex = if (
        focusRequest != null && !focusEnd && initialViewport?.messageId != null &&
        (focusRequest.startsWith("unread:") || restoringThreadParent)
    ) {
        entries.indexOfFirst { it.id == initialViewport.messageId }
    } else -1
    val focusedIndex = when {
        focusEnd -> endIndex
        historyViewportIndex >= 0 -> historyViewportIndex
        else -> entries.indexOfFirst { it.id == focusMessage }
    }
    val focusPending = focusRequest != null && openedTarget != focusRequest
    // Generic disk restoration yields to a new focus request. A saved position for
    // that request is handled above and completes the request just like a jump.
    val restoredIndex = if (restorePending && !followEnd && (!focusPending || savedViewport == null)) {
        entries.indexOfFirst { it.entryKey == restoredAnchor || it.id == restoredAnchor }
    } else -1
    val unreadIndex = remember(entries) { entries.indexOfFirst { it.unreadDivider != null } }
    val unreadKey = entries.getOrNull(unreadIndex)?.entryKey
    // 下端の行から最新までの件数は、描画中の行の位置と項目数だけで求める（一覧を走査しない）。
    // 項目は [見出し] + メッセージ + [末尾の目印 (allowThreads)] の順で、見出しは下の件数に関係しない。
    val farFromLatest by remember(scroll, allowThreads) {
        derivedStateOf {
            val layout = scroll.layoutInfo
            val lastVisible = layout.visibleItemsInfo.lastOrNull { it.key != ConversationEndKey }
            val latestItemIndex = layout.totalItemsCount - 1 - (if (allowThreads) 1 else 0)
            isFarFromLatest(lastVisible?.index ?: -1, latestItemIndex + 1)
        }
    }
    var viewport by remember { mutableStateOf<Pair<Float, Float>?>(null) }
    var unreadBounds by remember(unreadKey) { mutableStateOf<Pair<Float, Float>?>(null) }
    val headerHeightPx = with(density) { headerOverlayHeight.toPx() }
    val focusOffset = if (historicalWindow && !focusEnd) {
        initialViewport?.takeIf { it.messageId == focusMessage }?.offset ?: -headerHeightPx.roundToInt()
    } else 0
    val unreadDividerVisible by remember(scroll, unreadKey, headerHeightPx) {
        derivedStateOf {
            unreadKey != null && viewport?.let { (top, bottom) ->
                unreadBounds?.let { (dividerTop, dividerBottom) ->
                    dividerTop >= top + headerHeightPx && dividerBottom <= bottom
                }
            } == true && scroll.layoutInfo.visibleItemsInfo.any { it.key == unreadKey }
        }
    }
    var seenUnreadKey by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(unreadKey, unreadDividerVisible, unreadPositionPending) {
        if (unreadDividerVisible && !unreadPositionPending) seenUnreadKey = unreadKey
    }
    // 既読位置の確定は、キャッシュで未読を表示した後や、利用者が読み始めた後にも届く。
    // その場合も確定は通知するが、表示位置は変えない。
    var consumedVisit by rememberSaveable { mutableStateOf<String?>(null) }
    val seekUnread = onUnreadPositioned != null
    val shouldPositionUnread = savedViewport?.followTail != false && focusRequest == null && focusMessage == null && !unreadPositionPending && unreadIndex >= 0 &&
        consumedVisit != visitId && (seekUnread || (!positioned && !restorePending))
    var firstLayoutRequested by remember { mutableStateOf(false) }
    val waitingForPosition = when {
        awaitingViewport || !headerMeasured -> true
        focusRequest != null -> focusPending && focusedIndex < 0 && restoredIndex < 0
        else -> (unreadPositionPending && !showPendingHistory && !firstLayoutRequested) ||
            (restorePending && restoredIndex < 0 && !historyReady && !shouldPositionUnread)
    }

    val requestedFocusOffset = if (historyViewportIndex >= 0) initialViewport?.offset ?: focusOffset else focusOffset

    SideEffect {
        if (waitingForPosition) {
            firstLayoutRequested = false
            placement.clear()
        } else if (entries.isNotEmpty()) {
            // Prime the list before it is measured or exposed at a different position.
            // The effect below completes the request before enabling read reporting.
            when {
                !firstLayoutRequested && savedViewport != null && restoredIndex >= 0 ->
                    placement.request(restoredIndex, restoredOffset)
                !firstLayoutRequested && focusPending && focusedIndex >= 0 ->
                    placement.request(focusedIndex, requestedFocusOffset)
                !firstLayoutRequested && shouldPositionUnread ->
                    placement.request(unreadIndex, -with(density) { headerOverlayHeight.roundToPx() })
                !firstLayoutRequested && restoredIndex >= 0 ->
                    scroll.requestScrollToItem(restoredIndex, restoredOffset)
                !firstLayoutRequested && (savedViewport?.followTail == true ||
                    allowThreads && (!positioned || followEnd || restorePending)) ->
                    placement.request(endIndex)
            }
            firstLayoutRequested = true
        }
    }
    val active = LocalPageActive.current
    LaunchedEffect(active, visitId, input.lastSend, awaitingViewport, focusRequest, focusedIndex, entries.isNotEmpty(),
        restoredIndex, historyReady, headerMeasured, unreadPositionPending, unreadIndex, seekUnread) {
        if (seenFocusRequest != focusRequest) {
            seenFocusRequest = focusRequest
            if (focusRequest != null && openedTarget != focusRequest) {
                followedSend = input.lastSend
                followEnd = false
            } else if (focusRequest == null && threadParentId == null) {
                openedTarget = null
            }
        }
        if (awaitingViewport || !headerMeasured || entries.isEmpty()) return@LaunchedEffect
        when {
            active && input.lastSend != null && input.lastSend != followedSend -> {
                placement.clear()
                followedSend = input.lastSend
                if (focusRequest != null || threadParentId == null) openedTarget = focusRequest
                restorePending = false
                consumedVisit = visitId
                followEnd = true
                positioned = true
                scroll.requestScrollToItem(endIndex)
                automaticLinkPosition = false
                onUnreadPositioned?.invoke()
                return@LaunchedEffect
            }
            savedViewport != null && restoredIndex >= 0 -> {
                placement.complete(restoredIndex, restoredOffset)
                restorePending = false
                openedTarget = focusRequest
                consumedVisit = visitId
                positioned = true
            }
            focusedIndex >= 0 && openedTarget != focusRequest -> {
                restorePending = false
                followEnd = false
                // Complete the layout before the read observer can see this request as handled.
                automaticLinkPosition = threadParentId != null && focusRequest != null
                placement.request(focusedIndex, requestedFocusOffset)
                placement.complete(focusedIndex, requestedFocusOffset, requireVisible = !focusEnd)
                if (focusEnd) {
                    followEnd = !historicalWindow
                    consumedVisit = visitId
                } else jumpRequest = focusRequest
                openedTarget = focusRequest
                positioned = true
                onUnreadPositioned?.invoke()
                return@LaunchedEffect
            }
            shouldPositionUnread -> {
                restorePending = false
                followEnd = false
                placement.complete(unreadIndex, -with(density) { headerOverlayHeight.roundToPx() })
                consumedVisit = visitId
                followEnd = !historicalWindow && scroll.reachedEnd(allowThreads)
                positioned = true
            }
            seekUnread && unreadPositionPending && savedViewport?.followTail != false -> Unit
            restoredIndex >= 0 -> {
                scroll.requestScrollToItem(restoredIndex, restoredOffset)
                restorePending = false
                if (!allowUnreadReposition) {
                    consumedVisit = visitId
                    positioned = true
                }
            }
            restorePending && !followEnd && historyReady -> {
                restorePending = false
                if (!allowUnreadReposition) consumedVisit = visitId
                followEnd = allowThreads && !historicalWindow
                positioned = true
                scroll.requestScrollToItem(if (allowThreads) endIndex else 0)
            }
            focusMessage == null && (allowThreads || savedViewport?.followTail == true) &&
                !positioned && (!unreadPositionPending || savedViewport?.followTail == false) -> {
                placement.complete(endIndex)
                if (!allowUnreadReposition || savedViewport?.followTail == false) consumedVisit = visitId
                followEnd = !historicalWindow
                positioned = true
            }
        }
        if (!unreadPositionPending && !focusPending) onUnreadPositioned?.invoke()
    }
    val latestEntry by rememberUpdatedState(entries.lastOrNull())
    val reportReadThrough by rememberUpdatedState(onReadThrough)
    val currentUnreadDividerVisible by rememberUpdatedState(unreadDividerVisible)
    val currentHeaderHeight by rememberUpdatedState(headerHeightPx)
    val reachedUnreadDivider = unreadKey == null || seenUnreadKey == unreadKey
    val canReportRead = onReadThrough != null && historyReady && !unreadPositionPending && !seekUnread &&
        reachedUnreadDivider
    LaunchedEffect(scroll, canReportRead, focusRequest) {
        if (!canReportRead) return@LaunchedEffect
        val report = reportReadThrough ?: return@LaunchedEffect
        try {
            snapshotFlow {
                val entry = latestEntry
                val layout = scroll.layoutInfo
                val latestItem = layout.visibleItemsInfo.lastOrNull { it.key != ConversationEndKey }
                    ?.takeIf { it.key == entry?.entryKey }
                val unreadFitsInViewport = currentUnreadDividerVisible && latestItem != null &&
                    latestItem.offset >= layout.viewportStartOffset + currentHeaderHeight &&
                    latestItem.offset + latestItem.size <= layout.viewportEndOffset
                entry?.id?.takeIf { positioned && !restorePending && latestItem != null &&
                    (scroll.reachedEnd(allowThreads) || unreadFitsInViewport) && !scroll.isScrollInProgress &&
                    (focusRequest == null || openedTarget == focusRequest) }
            }.collect { report(it) }
        } finally {
            report(null)
        }
    }
    val liveWindow by rememberUpdatedState(!historicalWindow)
    val viewportEntries by rememberUpdatedState(remember(entries) { entries.associateBy(TimelineItem::entryKey) })
    val reportViewport by rememberUpdatedState(onViewport)
    val viewportScroll = remember(visitId) {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && consumed.y != 0f) automaticLinkPosition = false
                return Offset.Zero
            }
        }
    }
    LaunchedEffect(scroll, active, onViewport != null, focusRequest, visitId) {
        if (!active || onViewport == null) return@LaunchedEffect
        snapshotFlow {
            // The automatic link jump can leave the parent as the first visible row in a short thread.
            if (automaticLinkPosition && !(liveWindow && followEnd)) {
                return@snapshotFlow null
            }
            if (scroll.isScrollInProgress || restorePending ||
                (allowThreads && !positioned) || (focusRequest != null && openedTarget != focusRequest)
            ) return@snapshotFlow null
            val layout = scroll.layoutInfo
            if (layout.viewportSize.height <= 0 || layout.totalItemsCount == 0) return@snapshotFlow null
            val item = layout.visibleItemsInfo.firstNotNullOfOrNull { visible ->
                val entry = viewportEntries[visible.key] ?: return@firstNotNullOfOrNull null
                if (entry.delivery == null) entry.id to -visible.offset else null
            } ?: return@snapshotFlow null
            val following = liveWindow && followEnd && scroll.reachedEnd(allowThreads)
            ConversationViewport(if (following) null else item.first, if (following) 0 else item.second, following)
        }.collect { if (it != null) reportViewport?.invoke(it) }
    }
    val currentVisit by rememberUpdatedState(visitId)
    val cancelPendingJump by rememberUpdatedState(cancelUnreadJump)
    val waitingWithCachedHistory by rememberUpdatedState(unreadPositionPending && showPendingHistory)
    val requestedFocus by rememberUpdatedState(focusRequest)
    FollowHistoryDuringIme(scroll, entries, imeInsets, followEnd && liveWindow, focusRequest,
        focusRequest != null && openedTarget != focusRequest)

    // Viewport, row height and item count can all change without user scrolling.
    // Only follow those changes while the reader is at the end or has just sent a message.
    LaunchedEffect(scroll, awaitingViewport) {
        if (awaitingViewport) return@LaunchedEffect
        var wasScrolling = false
        snapshotFlow { Triple(scroll.isScrollInProgress, scroll.layoutInfo, followEnd && liveWindow) }
            .collect { (scrolling, layout, _) ->
                if (requestedFocus?.let { it != openedTarget } == true) return@collect
                if (scrolling) {
                    wasScrolling = true
                    consumedVisit = currentVisit
                    cancelPendingJump?.invoke()
                    restorePending = false
                    if (waitingWithCachedHistory) positioned = true
                } else {
                    if (wasScrolling) {
                        followEnd = liveWindow && scroll.reachedEnd(allowThreads)
                        wasScrolling = false
                    }
                    if (layout.viewportSize.height > 0 && layout.totalItemsCount > 0) {
                        if (followEnd && liveWindow && !scroll.reachedEnd(allowThreads)) {
                            val lastIndex = layout.totalItemsCount - 1
                            val offset = layout.visibleItemsInfo.lastOrNull()?.takeIf { it.index == lastIndex }?.size ?: 0
                            scroll.requestScrollToItem(lastIndex, offset)
                        } else if (!restorePending || followEnd) {
                            anchor = layout.visibleItemsInfo.firstOrNull { it.index == scroll.firstVisibleItemIndex }?.key as? String
                        }
                    }
                }
            }
    }

    Layout(modifier = Modifier.weight(1f).fillMaxWidth(), content = {
        BoxWithConstraints {
            if (maxHeight > 0.dp && waitingForPosition) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    ChannelLoadingIndicator(colors, loadingDetail)
                }
            } else if (maxHeight > 0.dp && entries.isNotEmpty()) {
                // 既読位置を待つ間も、保存済みの末尾を追っていればカードの伸縮に合わせる。
                // 未読への移動が決まったときは、その配置を優先する。
                val follow = active && allowThreads && followEnd && liveWindow && !focusPending &&
                    !restorePending && !seekUnread && !shouldPositionUnread
                CompositionLocalProvider(LocalFollowingEnd provides endIndex.takeIf { follow }) {
                    Timeline(entries, colors, Modifier.fillMaxSize().testTag("conversation-timeline")
                        .then(if (threadParentId != null) Modifier.nestedScroll(viewportScroll) else Modifier)
                        .onGloballyPositioned {
                            val top = it.positionInRoot().y
                            viewport = top to (top + it.size.height)
                        }, dispatch, posts = posts,
                        swipeReply = swipeReply, allowThreads = allowThreads, scroll = scroll, topContentPadding = topContentPadding,
                        conversationPreviews = conversationPreviews,
                        // A thread without a jump starts at its parent without a positioning request.
                        noticeReads = noticeReads.takeIf { historyReady && !focusPending && (positioned || !allowThreads) && !restorePending &&
                            !unreadPositionPending && !seekUnread },
                        bottomContentPadding = if (returnToLatest != null) latestButtonHeight else 0.dp,
                        headerOverlayHeight = headerOverlayHeight, endAnchor = allowThreads,
                        focusMessage = focusMessage.takeIf { jumpRequest == focusRequest },
                        focusIntensity = { jumpIntensity },
                        unreadDividerModifier = Modifier.onGloballyPositioned {
                            val top = it.positionInRoot().y
                            unreadBounds = top to (top + it.size.height)
                        })
                }
                val canJumpToLoadedUnread = !unreadPositionPending && unreadIndex >= 0 && !unreadDividerVisible
                val showUnreadAction = jumpToUnread != null || canJumpToLoadedUnread || unreadJumpOffline
                if (allowThreads && showUnreadAction) {
                    Box(Modifier.align(Alignment.TopCenter).padding(top = headerOverlayHeight)) {
                        val label = if (cancelUnreadJump != null) androidLabel("common.loading", "読み込み中")
                            else androidLabel("threads.jumpToUnread", "未読へ移動")
                        ConversationJumpButton(label, colors, enabled = !unreadJumpOffline && cancelUnreadJump == null) {
                            if (jumpToUnread != null) jumpToUnread()
                            else scrollScope.launch {
                                consumedVisit = visitId
                                followEnd = false
                                scroll.scrollToItem(unreadIndex, -with(density) { headerOverlayHeight.roundToPx() })
                            }
                        }
                    }
                }
            }
            // 未読履歴では、末尾や空の状態からも入力欄のある通常の会話へ戻れる。
            val showLatest = !historicalWindow && !waitingForPosition && entries.isNotEmpty() && farFromLatest
            if (returnToLatest != null || showLatest) {
                Box(Modifier.align(Alignment.BottomCenter)
                    .onSizeChanged { latestButtonHeight = with(density) { it.height.toDp() } }
                    .padding(bottom = AndroidControlSize.postActionInset)) {
                    ConversationJumpButton(androidLabel("messages.returnToLatest", "最新のメッセージへ"), colors) {
                        if (returnToLatest != null) {
                            followEnd = true
                            returnToLatest()
                        } else scrollScope.launch {
                            followEnd = true
                            scroll.scrollToItem(endIndex)
                            automaticLinkPosition = false
                        }
                    }
                }
            }
        }
        if (hideComposer) Spacer(Modifier.height(0.dp))
        else ConversationInput(input, colors, { dispatch(AndroidUiAction.TextChanged(it)) },
                { tool ->
                    if (posts && tool == InputTool.Photos) dispatch(AndroidUiAction.SystemPhotos)
                    else dispatch(AndroidUiAction.UseInputTool(tool))
                },
                onSelection = { dispatch(AndroidUiAction.SelectInput(it)) },
                onRetryFile = { dispatch(AndroidUiAction.RetryFile(it)) },
                onRemoveFile = { dispatch(AndroidUiAction.RemoveFile(it)) },
                onToggleFileSensitive = { dispatch(AndroidUiAction.ToggleFileSensitive(it)) },
                channelComposer = channelComposer, composerHint = composerHint, postReply = posts, reducedMotion = reducedMotion)
    }) { children, constraints ->
        val editor = children[1].measure(
            constraints.copy(minHeight = 0, maxHeight = (constraints.maxHeight - headerOverlayHeight.roundToPx()).coerceAtLeast(0)),
        )
        val list = children[0].measure(Constraints.fixed(constraints.maxWidth, (constraints.maxHeight - editor.height).coerceAtLeast(0)))
        layout(constraints.maxWidth, constraints.maxHeight) {
            list.placeRelative(0, 0)
            editor.placeRelative(0, constraints.maxHeight - editor.height)
        }
    }
}

private data class ImeHistoryAnchor(val itemKey: String, val index: Int, val offset: Int, val inset: Int)

private val ImeHistoryAnchorSaver = listSaver<ImeHistoryAnchor?, Any>(
    save = { anchor -> anchor?.let { listOf(it.itemKey, it.index, it.offset, it.inset) }.orEmpty() },
    restore = { fields -> ImeHistoryAnchor(fields[0] as String, fields[1] as Int, fields[2] as Int, fields[3] as Int) },
)

@Composable
private fun FollowHistoryDuringIme(
    scroll: LazyListState,
    entries: List<TimelineItem>,
    imeInsets: WindowInsets,
    followEnd: Boolean,
    focusRequest: String?,
    focusPending: Boolean,
) {
    val density = LocalDensity.current
    val insets by rememberUpdatedState(imeInsets)
    val currentEntries by rememberUpdatedState(entries)
    val followingEnd by rememberUpdatedState(followEnd)
    var anchor by rememberSaveable(focusRequest, stateSaver = ImeHistoryAnchorSaver) {
        mutableStateOf<ImeHistoryAnchor?>(null)
    }
    LaunchedEffect(scroll, density, focusRequest, focusPending) {
        if (focusPending) {
            anchor = null
            return@LaunchedEffect
        }
        var previousInset = insets.getBottom(density)
        snapshotFlow {
            Triple(insets.getBottom(density), scroll.isScrollInProgress, scroll.layoutInfo.viewportSize.height)
        }.collect { (inset, scrolling, viewportHeight) ->
            val opening = inset > previousInset
            val originalInset = previousInset
            previousInset = inset
            if (scrolling || followingEnd) {
                anchor = null
                return@collect
            }
            if (anchor == null && opening && viewportHeight > 0) {
                val index = scroll.firstVisibleItemIndex
                val key = scroll.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index }?.key as? String
                if (key != null) {
                    anchor = ImeHistoryAnchor(key, index, scroll.firstVisibleItemScrollOffset, originalInset)
                }
            }
            if (viewportHeight <= 0) return@collect
            val current = anchor ?: return@collect
            val index = if (currentEntries.getOrNull(current.index)?.entryKey == current.itemKey) current.index
                else currentEntries.indexOfFirst { it.entryKey == current.itemKey }
            if (index >= 0) {
                // Use an absolute position so LazyColumn's own end clamp cannot be counted twice.
                scroll.requestScrollToItem(index, current.offset + (inset - current.inset).coerceAtLeast(0))
            }
            if (index < 0 || inset <= current.inset) anchor = null
        }
    }
}

private fun Modifier.replyConnector(colors: AndroidColors) = drawBehind {
    val avatar = AndroidControlSize.timelineAvatar.toPx()
    val x = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) avatar / 2 else size.width - avatar / 2
    drawLine(colors.inputBoundary, Offset(x, avatar), Offset(x, size.height), ReplyDesign.connectorWidth.toPx())
}.padding(bottom = ReplyDesign.postBottom + ReplyDesign.postTop)

// リンクのタップ先は保持したまま、埋め込みの親本文と引用からの購読だけを止める。
internal val LocalResolveChannelLinks = staticCompositionLocalOf { true }

private enum class TimelinePosition { Single, Parent, Reply }

private data class TimelineMenuTarget(val itemKey: String, val parentId: String? = null)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TimelineGroup(
    item: TimelineItem, colors: AndroidColors, showReplyContext: Boolean,
    inheritedBringIntoView: BringIntoViewSpec,
    post: @Composable (TimelineItem, Boolean, @Composable () -> Unit) -> Unit,
    row: @Composable (TimelineItem, TimelinePosition) -> Unit,
) = CompositionLocalProvider(
    LocalBringIntoViewSpec provides inheritedBringIntoView,
) {
    val reply = item.replyTo.takeIf { showReplyContext }
    if (reply != null) {
        item.repostedBy?.let {
            Box(Modifier.padding(horizontal = ReplyDesign.postInset, vertical = ReplyDesign.postBottom)) {
                post(item, true) { RepostAttribution(it, item.reposterAvatar, colors) }
            }
        }
        if (reply.post != null) {
            key(reply.post.id) {
                CompositionLocalProvider(LocalResolveChannelLinks provides false) {
                    post(reply.post, false) { row(reply.post, TimelinePosition.Parent) }
                }
            }
        } else {
            Row(Modifier.fillMaxWidth().padding(horizontal = ReplyDesign.postInset).padding(top = ReplyDesign.postTop)
                .replyConnector(colors), horizontalArrangement = Arrangement.spacedBy(ReplyDesign.postTop)) {
                Box(Modifier.size(AndroidControlSize.timelineAvatar).background(colors.inputSurface, CircleShape),
                    contentAlignment = Alignment.Center) {
                    UiGlyph(UiIcon.Reply, colors.secondary, AndroidControlSize.inlineIcon)
                }
                Box(Modifier.heightIn(min = AndroidControlSize.timelineAvatar), contentAlignment = Alignment.CenterStart) {
                    Text(androidLabel("home.postUnavailable", "投稿を表示できません"),
                        color = colors.secondary, fontSize = metadataTextSize)
                }
            }
        }
    }
    post(item, false) { row(item, if (reply == null) TimelinePosition.Single else TimelinePosition.Reply) }
}

@Composable
private fun NoticeTimer(entry: TimelineItem, reads: MessageNoticeReads, parent: Boolean = false) {
    for (id in reads.byMessage[entry.id].orEmpty()) {
        if (parent) when (reads.postKinds[id]) {
            "like" -> if (entry.reactionCount == null && entry.reactions.isEmpty()) continue
            "repost" -> if (entry.repostCount == null) continue
            "reply" -> Unit
            else -> continue
        }
        key(entry.id, id) {
            LaunchedEffect(reads.viewed, id) {
                delay(400)
                reads.viewed(listOf(id))
            }
        }
    }
}

// 親と返信は同じ LazyColumn 項目。項目全体の高さではなく、各行が見えた時間を測る。
@Composable
private fun postNoticeModifier(
    entry: TimelineItem, reads: MessageNoticeReads?, scroll: LazyListState, inset: Dp, menuOpen: Boolean, parent: Boolean,
    viewport: Rect?,
): Modifier {
    if (reads == null || reads.byMessage[entry.id].isNullOrEmpty() || entry.notice != null || entry.delivery != null) return Modifier
    var bounds by remember(entry.id) { mutableStateOf<Rect?>(null) }
    val layout = scroll.layoutInfo
    val origin = viewport?.top ?: 0f
    val top = origin + with(LocalDensity.current) { inset.toPx() }
    val bottom = origin + layout.viewportSize.height - layout.afterContentPadding
    val row = bounds
    if (!menuOpen && !scroll.isScrollInProgress && row != null && row.height > 0 && bottom > top &&
        minOf(bottom, row.bottom) - maxOf(top, row.top) >= minOf(row.height, bottom - top) - 0.5f) {
        NoticeTimer(entry, reads, parent)
    }
    return Modifier.onGloballyPositioned {
        val position = if (viewport == null) it.positionInParent() else it.positionInRoot()
        bounds = Rect(position, Size(it.size.width.toFloat(), it.size.height.toFloat()))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Timeline(
    entries: List<TimelineItem>, colors: AndroidColors, modifier: Modifier,
    dispatch: (AndroidUiAction) -> Unit, posts: Boolean = false, showReplyContext: Boolean = false,
    swipeReply: Boolean = false,
    allowThreads: Boolean = false,
    loadOlder: (() -> Unit)? = null,
    header: (@Composable () -> Unit)? = null,
    scroll: LazyListState = rememberLazyListState(),
    topContentPadding: Dp = 0.dp,
    bottomContentPadding: Dp = 0.dp,
    noticeTopInset: Dp = 0.dp,
    headerOverlayHeight: Dp = 0.dp,
    focusMessage: String? = null,
    focusIntensity: () -> Float = { 0f },
    endAnchor: Boolean = false,
    noticeReads: MessageNoticeReads? = null,
    unreadDividerModifier: Modifier = Modifier,
    footer: (@Composable () -> Unit)? = null,
    onViewport: ((List<String>, Boolean) -> Unit)? = null,
    conversationPreviews: Boolean = false,
    homeForeground: Boolean? = null,
    onVisibleHomePosts: ((List<TimelineItem>) -> Unit)? = null,
) {
    if (entries.isEmpty() && header == null) return
    var menuTarget by remember { mutableStateOf<TimelineMenuTarget?>(null) }
    // 行の破棄と独立して、利用者が翻訳した行だけを保持する。
    val translations = remember { androidx.compose.runtime.mutableStateMapOf<String, TranslationDisplay>() }
    fun translateAction(entry: TimelineItem): (() -> Unit)? {
        if (posts || entry.delivery != null || entry.translation == null) return null
        return { translations.getOrPut(entry.entryKey) { TranslationDisplay() }.show() }
    }
    if (translations.isNotEmpty()) {
        val byKey = remember(entries) { entries.associateBy(TimelineItem::entryKey) }
        for ((entryKey, display) in translations) key(entryKey) {
            val entry = byKey[entryKey]
            if (entry?.translation == null || entry.delivery != null || posts) {
                LaunchedEffect(Unit) { translations.remove(entryKey) }
            } else {
                display.Load(entry.translation, entry.body)
            }
        }
    }
    menuTarget?.let { selected ->
        val item = entries.firstOrNull { it.entryKey == selected.itemKey }
        val entry = if (selected.parentId == null) item else item?.replyTo?.post?.takeIf { it.id == selected.parentId }
        if (entry == null) {
            LaunchedEffect(selected) { menuTarget = null }
            return@let
        }
        val translate = translateAction(entry)
        EntryActionSheet(
            entry = entry,
            colors = colors,
            translate = translate?.let { request -> { menuTarget = null; request() } },
            dismiss = { menuTarget = null },
            action = { operation, value ->
                menuTarget = null
                dispatch(AndroidUiAction.ActOnEntry(entry, operation, value))
            },
            openThread = if (allowThreads) ({
                menuTarget = null
                dispatch(AndroidUiAction.OpenThread(entry.id))
            }) else null,
        )
    }
    val coveredTop = with(LocalDensity.current) { (headerOverlayHeight + noticeTopInset).roundToPx() }
    var homeViewport by remember(scroll) { mutableStateOf<Rect?>(null) }
    val visibleHomePosts = remember(scroll) { androidx.compose.runtime.mutableStateMapOf<Any, TimelineItem>() }
    val visibleHomeCallback by rememberUpdatedState(onVisibleHomePosts)
    LaunchedEffect(visibleHomePosts, onVisibleHomePosts != null, homeForeground) {
        if (homeForeground == true && onVisibleHomePosts != null) {
            snapshotFlow { visibleHomePosts.values.distinct() }.collect { visibleHomeCallback?.invoke(it) }
        }
    }
    if (!showReplyContext && noticeReads != null && menuTarget == null && !scroll.isScrollInProgress) {
        val layout = scroll.layoutInfo
        val top = layout.viewportStartOffset + with(LocalDensity.current) { (headerOverlayHeight + noticeTopInset).roundToPx() }
        // The return-to-latest button overlays the bottom of unread history.
        val bottom = layout.viewportEndOffset - layout.afterContentPadding
        for (item in layout.visibleItemsInfo) {
            val entry = entries.getOrNull(item.index - (if (header == null) 0 else 1)) ?: continue
            if (entry.entryKey != item.key || entry.notice != null || entry.delivery != null || item.size <= 0 ||
                bottom <= top || minOf(bottom, item.offset + item.size) - maxOf(top, item.offset) < minOf(item.size, bottom - top)) continue
            NoticeTimer(entry, noticeReads)
        }
    }
    val lastEntry = entries.lastOrNull()?.entryKey
    val tailVisible by remember(scroll, lastEntry) {
        derivedStateOf { lastEntry != null && scroll.layoutInfo.visibleItemsInfo.lastOrNull()?.key == lastEntry }
    }
    val requestOlder by rememberUpdatedState(loadOlder)
    LaunchedEffect(tailVisible, lastEntry, loadOlder != null) {
        if (tailVisible) requestOlder?.invoke()
    }
    if (onViewport != null) {
        val entryKeys = remember(entries) { entries.mapTo(HashSet(), TimelineItem::entryKey) }
        val visibleIds by remember(scroll, entryKeys) {
            derivedStateOf(structuralEqualityPolicy()) {
                scroll.layoutInfo.visibleItemsInfo.mapNotNull { (it.key as? String)?.takeIf(entryKeys::contains) }
            }
        }
        val atTop = !scroll.canScrollBackward
        val callback by rememberUpdatedState(onViewport)
        LaunchedEffect(visibleIds, atTop) {
            if (visibleIds.isNotEmpty()) {
                delay(250)
                callback(visibleIds, atTop)
            }
        }
    }
    // 会話の既読判定は上の NoticeTimer が担当する。前面に出入りするたびに行を作り直さない。
    val postNoticeReads = noticeReads.takeIf { showReplyContext }
    WithHeaderBringIntoView(headerOverlayHeight) { inheritedBringIntoView ->
        val viewportModifier = if (homeForeground == null) modifier else modifier.onGloballyPositioned { coordinates ->
            val origin = coordinates.positionInRoot()
            homeViewport = Rect(origin, Size(coordinates.size.width.toFloat(), coordinates.size.height.toFloat()))
        }
        LazyColumn(viewportModifier, state = scroll, contentPadding = PaddingValues(top = topContentPadding, bottom = bottomContentPadding)) {
            if (header != null) item(key = "timeline-header") { header() }
            itemsIndexed(entries, key = { _, item -> item.entryKey }) { index, item ->
                if (showReplyContext && index > 0) {
                    HorizontalDivider(Modifier.padding(horizontal = ReplyDesign.postInset), color = colors.inputBoundary)
                }
                TimelineGroup(item, colors, showReplyContext, inheritedBringIntoView,
                    post = { entry, repost, content ->
                        if (homeForeground == null) {
                            content()
                        } else {
                            val key = Triple(item.entryKey, entry.id, repost)
                            var bounds by remember(key) { mutableStateOf<Rect?>(null) }
                            val visible by remember(scroll, key, coveredTop, homeForeground) {
                                derivedStateOf {
                                    val viewport = homeViewport
                                    homeForeground && viewport != null && bounds?.let { row ->
                                        row.bottom > viewport.top + coveredTop &&
                                            row.top < viewport.bottom - scroll.layoutInfo.afterContentPadding
                                    } == true
                                }
                            }
                            if (visible && onVisibleHomePosts != null) {
                                DisposableEffect(key, entry) {
                                    visibleHomePosts[key] = entry
                                    onDispose { visibleHomePosts.remove(key) }
                                }
                            }
                            Box(Modifier.fillMaxWidth().onGloballyPositioned { coordinates ->
                                bounds = Rect(coordinates.positionInRoot(),
                                    Size(coordinates.size.width.toFloat(), coordinates.size.height.toFloat()))
                            }) {
                                CompositionLocalProvider(LocalHomeRowVisible provides visible) { content() }
                            }
                        }
                    }) { entry, position ->
                    val parent = position == TimelinePosition.Parent
                    val connected = position == TimelinePosition.Reply
                    val replyLabel = if (connected) {
                        val author = item.replyTo?.post?.author
                        if (author == null) androidLabel("home.reply", "返信")
                        else androidLabel("home.replyTo", "${author}さんに返信", "name" to author)
                    } else null
                    val openMenu = { menuTarget = TimelineMenuTarget(item.entryKey, entry.id.takeIf { parent }) }
                    val continuesGroup = allowThreads && entry.continuesGroup
                    val edited = allowThreads && entry.edited
                    val confirmed = entry.delivery == null
                    val translation = entry.translation.takeIf { confirmed && !posts }
                    val translate = translateAction(entry)
                    val sending = entry.delivery == EntryDelivery.Sending
                    val awaitingSync = entry.delivery == EntryDelivery.AwaitingSync
                    val sentLabel = if (awaitingSync) androidLabel("android.message.sent", "送信済み") else null
                    val deliveryLabel = if (sending) androidLabel("android.message.sending", "送信中") else sentLabel
                    val showAddReaction = confirmed && !posts && entry.canReact && entry.reactions.isNotEmpty()
                    entry.dateDivider?.let { ConversationDivider(it, colors) }
                    entry.unreadDivider?.let { ConversationDivider(it, colors, unread = true, labelModifier = unreadDividerModifier) }
                    Column(
                        Modifier.fillMaxWidth().testTag("timeline-entry-${entry.id}")
                            .then(if (showReplyContext) postNoticeModifier(entry, postNoticeReads, scroll,
                                headerOverlayHeight + noticeTopInset, menuTarget != null, parent, homeViewport) else Modifier)
                            .then(if (replyLabel != null) Modifier.semantics { stateDescription = replyLabel } else Modifier)
                            .then(if (deliveryLabel != null) Modifier.semantics { stateDescription = deliveryLabel } else Modifier)
                            .then(if (entry.mentionsCurrentUser || entry.id == focusMessage) Modifier.drawBehind {
                                val accentWidth = 3.dp.toPx()
                                val start = if (layoutDirection == androidx.compose.ui.unit.LayoutDirection.Ltr) 0f
                                    else size.width - accentWidth
                                val focus = if (entry.id == focusMessage) focusIntensity() else 0f
                                if (entry.mentionsCurrentUser) drawRoundRect(colors.messageMentionBackground,
                                    cornerRadius = CornerRadius(8.dp.toPx()))
                                if (focus > 0f) drawRoundRect(colors.messageTarget.copy(alpha = .16f * focus),
                                    cornerRadius = CornerRadius(8.dp.toPx()))
                                val stripe = if (entry.mentionsCurrentUser) colors.messageMention else colors.messageTarget.copy(alpha = focus)
                                drawRect(stripe, topLeft = Offset(start, 0f), size = Size(accentWidth, size.height))
                            } else Modifier)
                            .then(if (!confirmed) Modifier else if (posts) Modifier.combinedClickable(
                                onClick = { dispatch(AndroidUiAction.OpenPost(entry.id)) },
                                onLongClick = openMenu,
                            ) else conversationGestures(
                                open = if (allowThreads) ({ dispatch(AndroidUiAction.OpenThread(entry.id)) }) else null,
                                menu = openMenu,
                                swipeReply = swipeReply, translate = translate,
                                keyboardFocusColor = colors.foreground,
                            ))
                            .padding(horizontal = ReplyDesign.postInset)
                            .padding(top = if (connected) 0.dp else if (continuesGroup) ReplyDesign.postBottom else ReplyDesign.postTop,
                                bottom = if (parent) 0.dp else if (posts || continuesGroup) ReplyDesign.postBottom else ReplyDesign.postTop),
                    ) {
                        entry.divider?.let { EncryptionDivider(it, colors) }
                        if (!connected) entry.repostedBy?.let { RepostAttribution(it, entry.reposterAvatar, colors) }
                        val openProfile = entry.postAuthor.takeIf { posts }?.let { author ->
                            { dispatch(AndroidUiAction.OpenProfile(author)) }
                        }
                        Row(
                            modifier = if (parent) Modifier.replyConnector(colors) else if (confirmed || awaitingSync) Modifier else Modifier.drawWithCache {
                                val paint = Paint().apply {
                                    alpha = .62f
                                    colorFilter = ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(0f) })
                                }
                                val bounds = Rect(Offset.Zero, size)
                                onDrawWithContent {
                                    drawIntoCanvas { canvas -> canvas.withSaveLayer(bounds, paint) { drawContent() } }
                                }
                            },
                            horizontalArrangement = Arrangement.spacedBy(if (entry.postAuthor != null && posts) 0.dp else 12.dp),
                        ) {
                            if (continuesGroup) Spacer(Modifier.width(AndroidControlSize.timelineAvatar))
                            else TimelineAvatar(entry.author, entry.avatar, colors, openProfile = openProfile)
                            MessageContent(Modifier.weight(1f), allowThreads) {
                                if (posts && entry.postHeader != null) {
                                    PostHeader(entry.author, entry.postHeader, colors, openProfile)
                                } else if (!continuesGroup || edited) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (!continuesGroup) {
                                        Text(entry.author, color = colors.foreground, fontWeight = AndroidWeights.entryAuthor, fontSize = entryTextSize)
                                    }
                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(entry.time, color = colors.secondary, fontSize = metadataTextSize)
                                        if (edited) {
                                            val label = androidLabel("messages.edited", "編集済み")
                                            Box(Modifier.semantics { contentDescription = label }) {
                                                UiGlyph(UiIcon.Create, colors.secondary, AndroidControlSize.metadataIcon)
                                            }
                                        }
                                    }
                                }
                                if (entry.marks.isNotEmpty()) {
                                    EntryMarks(entry.marks, colors)
                                }
                                entry.notice?.let {
                                    Text(it, Modifier.testTag("entry-notice-${entry.id}"), color = colors.secondary,
                                        fontSize = entryTextSize, fontStyle = androidx.compose.ui.text.font.FontStyle.Italic)
                                }
                                if (!entry.richContent.hidesBody && entry.body.isNotBlank()) {
                                    EntryBody(entry.body, colors.foreground, entryTextSize, entry.emoji,
                                        mentionColors = colors, allowedMentions = entry.allowedMentions,
                                        remoteHost = entry.remoteHost)
                                }
                                if (translation != null && translate != null) {
                                    TranslationBelowBody(entry, translation, translations[entry.entryKey], translate, colors)
                                }
                                entry.mcpAppName?.let { app ->
                                    Text(
                                        androidLabel("messages.mcpPostedBy", "${app}から投稿されました", "app" to app),
                                        color = colors.secondary,
                                        fontSize = metadataTextSize,
                                    )
                                }
                                if (entry.hasEmbeddedContent()) {
                                    TimelineEmbeddedContent(entry, colors, posts, confirmed,
                                        scroll.takeIf { conversationPreviews }, openMenu, dispatch)
                                }
                                if (entry.reactions.isNotEmpty()) {
                                    TimelineReactions(entry, colors, showAdd = showAddReaction, dispatch = dispatch)
                                }
                                if (allowThreads && confirmed && entry.replyCount > 0) {
                                    ReplyCountButton(entry, colors, menu = openMenu) {
                                        dispatch(AndroidUiAction.OpenThread(entry.id))
                                    }
                                }
                                if (posts) PostActions(entry, colors, dispatch, onMore = openMenu)
                                entry.operationStatus.forEach { (operation, status) ->
                                    val name = when (operation) {
                                        EntryOperation.React -> androidLabel("home.react", "リアクション")
                                        EntryOperation.Delete -> androidLabel("messages.delete", "削除")
                                        else -> androidLabel("home.repost", "リノート")
                                    }
                                    val label = when (status) {
                                        EntryOperationStatus.Sending -> androidLabel("android.entry.operationSending", "${name}を反映中…", "name" to name)
                                        EntryOperationStatus.Offline -> androidLabel("android.entry.operationOffline", "${name}を変更するには接続してください", "name" to name)
                                        EntryOperationStatus.Denied -> androidLabel("android.entry.operationDenied", "${name}の権限がありません", "name" to name)
                                        EntryOperationStatus.Failed -> androidLabel("android.entry.operationFailed", "${name}に失敗しました", "name" to name)
                                    }
                                    Text(label, color = colors.secondary, fontSize = 13.sp,
                                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                                }
                            }
                        }
                        if (sentLabel != null) {
                            Text(sentLabel, color = colors.secondary, fontSize = metadataTextSize,
                                modifier = Modifier.semantics { hideFromAccessibility() })
                        } else if (sending && entry.retryDelivery != null) {
                            Text(androidLabel("android.message.deliveryUnknown", "届いたかを確認できませんでした"), color = colors.secondary, fontSize = metadataTextSize,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                            TextAction(androidLabel("android.message.recheckDelivery", "確認し直す"), colors, icon = UiIcon.Refresh, click = entry.retryDelivery)
                        } else if (entry.delivery == EntryDelivery.Failed) {
                            Text(androidLabel("android.message.unconfirmed", "送信を確認できませんでした"), color = colors.secondary, fontSize = metadataTextSize,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                            entry.recoverDraft?.let { restore ->
                                TextAction(androidLabel("android.message.restoreDraft", "下書きに戻す"), colors, icon = UiIcon.Create, click = restore)
                            }
                        }
                    }
                }
            }
            if (footer != null) item { footer() }
            // Anchor below the last row so even a row taller than the viewport starts at the end.
            if (endAnchor) item(ConversationEndKey) {}
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun WithHeaderBringIntoView(headerOverlayHeight: Dp, content: @Composable (BringIntoViewSpec) -> Unit) {
    val inheritedBringIntoView = LocalBringIntoViewSpec.current
    val overlayPixels = with(LocalDensity.current) { headerOverlayHeight.toPx() }
    val bringIntoView = remember(inheritedBringIntoView, overlayPixels) {
        object : BringIntoViewSpec by inheritedBringIntoView {
            override fun calculateScrollDistance(offset: Float, size: Float, containerSize: Float): Float {
                val covered = overlayPixels.coerceAtMost(containerSize)
                if (offset >= 0 && offset < covered && size >= containerSize - covered) {
                    return offset - covered
                }
                return inheritedBringIntoView.calculateScrollDistance(offset - covered, size, containerSize - covered)
            }
        }
    }
    CompositionLocalProvider(LocalBringIntoViewSpec provides bringIntoView) { content(inheritedBringIntoView) }
}

// 本文だけの行では、添付や転送の操作、リンクの監視に使う構成を作らない。
private fun TimelineItem.hasEmbeddedContent() = richContent.blocks.isNotEmpty() || attachments.isNotEmpty() ||
    media.isNotEmpty() || quote != null || forwardedIds.isNotEmpty() || channelLinks.isNotEmpty() ||
    postLinks.isNotEmpty() || link != null || linkCard != null

@Composable
private fun TimelineEmbeddedContent(
    entry: TimelineItem, colors: AndroidColors, posts: Boolean, confirmed: Boolean,
    conversationScroll: LazyListState?, openMenu: () -> Unit, dispatch: (AndroidUiAction) -> Unit,
) {
    EntryBlocks(entry.richContent.blocks, colors, entryTextSize, entry.emoji)
    entry.attachments.forEach { (id, name) ->
        TimelineAttachmentRow(
            name, colors, confirmed,
            size = entry.attachmentSizes[id]?.takeIf { it.toLongOrNull() != null }?.let(::attachmentSize),
            sensitive = id in entry.sensitiveAttachments,
            preview = { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.AttachmentPreview, id)) },
            download = { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Attachment, id)) },
        )
    }
    TimelineMediaGroup(entry.media, colors, apub = posts) { media ->
        if (confirmed) dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Media, media.key))
    }
    entry.quote?.let { quote ->
        TimelineQuoteCard(quote, colors,
            open = { if (confirmed) dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Quote)) },
            openMedia = {
                if (confirmed) dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Media, it.key, quotedMedia = true))
            })
    }
    val forwardedMessage = if (entry.forwardedIds.isEmpty()) null else LocalForwardedMessage.current
    entry.forwardedIds.forEach { id ->
        key(id) {
            if (forwardedMessage == null) {
                ForwardNotice(androidLabel("channelLink.loadFailed", "リンク先を読み込めませんでした"), colors)
            } else {
                forwardedMessage(id, colors, if (confirmed) { openMenu } else null)
            }
        }
    }
    entry.channelLinks.forEach { url ->
        ChannelLinkCard(url, colors, menu = { if (confirmed) openMenu() })
    }
    entry.postLinks.forEach { (url, id) ->
        PostLinkCard(url, id, colors) { dispatch(AndroidUiAction.OpenPost(id)) }
    }
    EntryLinkPreview(entry, colors, conversationScroll) { url ->
        dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Link, url))
    }
}

private enum class MessagePart { Card, Replies }

internal fun Modifier.entryCardSpacing() =
    layoutId(MessagePart.Card).padding(vertical = AndroidControlSize.entryCardVerticalInset)

// カードが実際に表示されたときだけ、末尾の余白を返信ボタンのタップ領域に含める。
// 読み込み中や非表示のリンクをデータだけで判定しない。
@Composable
private fun MessageContent(modifier: Modifier, allowThreads: Boolean, content: @Composable () -> Unit) {
    if (!allowThreads) {
        Column(modifier) { content() }
        return
    }
    Layout(content = content, modifier = modifier) { children, constraints ->
        val inset = AndroidControlSize.entryCardVerticalInset.roundToPx()
        val childConstraints = constraints.copy(minWidth = 0, minHeight = 0)
        var height = 0
        var previousCard = false
        val tops = IntArray(children.size)
        val items = children.mapIndexed { index, child ->
            val item = child.measure(childConstraints)
            if (previousCard && child.layoutId == MessagePart.Replies) height -= inset
            tops[index] = height
            height += item.height
            if (item.height > 0) previousCard = child.layoutId == MessagePart.Card
            item
        }
        layout(constraints.maxWidth, height) {
            items.forEachIndexed { index, item -> item.placeRelative(0, tops[index]) }
        }
    }
}

@Composable
internal fun TimelineAttachmentRow(
    name: String,
    colors: AndroidColors,
    enabled: Boolean,
    preview: () -> Unit,
    download: () -> Unit,
    /** 「1.5 MB」のような大きさ。分からないときは出さない。 */
    size: String? = null,
    /** センシティブ指定の添付。名前を隠し、最初のタップで覆いを外すまで開かない。 */
    sensitive: Boolean = false,
) {
    var revealed by remember(name, sensitive) { mutableStateOf(false) }
    val hidden = sensitive && !revealed
    val showLabel = androidLabel("attachments.showSensitiveFile", "センシティブな添付を表示")
    Row(
        Modifier.fillMaxWidth().entryCardSpacing().entryCardSurface(colors),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.weight(1f).heightIn(min = AndroidControlSize.target)
                .clickable(enabled = enabled, role = Role.Button,
                    onClickLabel = if (hidden) showLabel else androidLabel("attachments.preview", "$name をプレビュー", "name" to name),
                    onClick = { if (hidden) revealed = true else preview() })
                .padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            UiGlyph(UiIcon.Attach, colors.secondary, AndroidControlSize.inlineIcon)
            Column(Modifier.weight(1f)) {
                Text(if (hidden) showLabel else name, color = colors.foreground, fontSize = entryTextSize,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                size?.takeUnless { hidden }?.let {
                    Text(it, Modifier.testTag("timeline-attachment-size"), color = colors.secondary, fontSize = metadataTextSize,
                        maxLines = 1)
                }
            }
        }
        UiIconButton(UiIcon.Download,
            if (hidden) androidLabel("attachments.downloadShort", "ダウンロード")
            else androidLabel("attachments.download", "$name をダウンロード", "name" to name),
            colors.secondary, download, enabled = enabled && !hidden)
    }
}

@Composable
private fun ReplyCountButton(entry: TimelineItem, colors: AndroidColors, menu: () -> Unit, open: () -> Unit) {
    val count = entry.replyCount.toString()
    val label = androidLabel("threads.openWithCount", "$count 件の返信（スレッドを開く）", "count" to count)
    val interactions = remember { MutableInteractionSource() }
    Row(
        Modifier.fillMaxWidth().layoutId(MessagePart.Replies)
            .semantics { contentDescription = label }
            // 余白もタップできるようにし、波紋だけを内側の角丸に収める。
            .combinedClickable(
                interactionSource = interactions, indication = null, role = Role.Button,
                onLongClickLabel = androidLabel("android.message.actions", "メッセージの操作"),
                onLongClick = menu, onClick = open,
            )
            .padding(vertical = ReplyDesign.gap)
            .heightIn(min = ReplyDesign.countMinHeight)
            .clip(ReplyDesign.countShape)
            .indication(interactions, LocalIndication.current)
            .padding(horizontal = AndroidControlSize.compactTextInset, vertical = AndroidControlSize.compactTextVerticalInset),
        horizontalArrangement = Arrangement.spacedBy(ReplyDesign.gap),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (entry.replyParticipants.isNotEmpty()) {
            val cached = LocalCachedTimelineImage.current
            val initialSize = with(LocalDensity.current) { ReplyDesign.participantInitial.toSp() }
            Row(horizontalArrangement = Arrangement.spacedBy(ReplyDesign.participantGap)) {
                entry.replyParticipants.take(minOf(entry.replyCount, ReplyDesign.maxParticipants)).forEach { person ->
                    // 返信件数のために画像を取得しない。キャッシュにないときは頭文字を使う。
                    val image = person.avatar?.let { cached(TimelineMedia(it, "", TimelineMediaKind.Image, url = it)) }
                    UserAvatar(person.name, image, Modifier.size(ReplyDesign.participantSize),
                        colors.quietSurface, colors.foreground, initialSize, AndroidWeights.emphasis)
                }
            }
        }
        Text(
            androidLabel("threads.replyCount", "$count 件の返信", "count" to count),
            modifier = Modifier.weight(1f),
            color = colors.link, fontSize = ReplyDesign.countTextSize, fontWeight = AndroidWeights.emphasis,
        )
        UiGlyph(UiIcon.Next, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
    }
}

@Composable
private fun PostActions(
    entry: TimelineItem,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    onMore: () -> Unit,
) {
    var choosingRenote by remember(entry.id, entry.canQuoteRenote) { mutableStateOf(false) }
    if (choosingRenote) {
        RenoteSheet(entry, colors, dismiss = { choosingRenote = false }) { operation ->
            choosingRenote = false
            dispatch(AndroidUiAction.ActOnEntry(entry, operation))
        }
    }
    Layout(
        modifier = Modifier.fillMaxWidth().height(AndroidControlSize.postToolbarHeight),
        content = {
            val canReply = !entry.readOnlyPost && entry.delivery == null && entry.postHeader?.audience != null
            UiIconButton(UiIcon.Reply, androidLabel("home.reply", "返信"), colors.secondary.copy(alpha = if (canReply) 1f else .38f),
                { dispatch(AndroidUiAction.ReplyToPost(entry.id)) }, enabled = canReply,
                iconSize = AndroidControlSize.postToolbarIcon)
            UiIconButton(UiIcon.Repost, if (entry.reposted == true) androidLabel("home.undoRepost", "リノートを取り消す") else androidLabel("home.repost", "リノート"),
                if (entry.reposted == true) colors.renote else colors.secondary.copy(alpha = if (entry.canRepost) 1f else .38f),
                { if (entry.canQuoteRenote) choosingRenote = true else dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.Repost)) },
                enabled = entry.canRepost && entry.operationStatus[EntryOperation.Repost] != EntryOperationStatus.Sending,
                iconSize = AndroidControlSize.postToolbarIcon,
                count = entry.repostCount)
            UiIconButton(UiIcon.AddReaction, androidLabel("reactions.add", "リアクションを追加"),
                colors.secondary.copy(alpha = if (entry.canReact) 1f else .38f),
                { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.React)) },
                enabled = entry.canReact && entry.operationStatus[EntryOperation.React] != EntryOperationStatus.Sending,
                iconSize = AndroidControlSize.postToolbarIcon,
                count = entry.reactionCount)
            UiIconButton(UiIcon.More, androidLabel("android.post.moreActions", "その他の投稿操作"), colors.secondary, onMore, enabled = entry.delivery == null,
                iconSize = AndroidControlSize.postToolbarIcon)
        },
    ) { buttons, constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val edgeWidth = AndroidControlSize.postToolbarHeight.roundToPx().coerceAtMost(width / 4)
        val spacing = (width - edgeWidth).toFloat() / buttons.lastIndex
        val placeables = buttons.mapIndexed { index, button ->
            val hasCount = when (index) {
                1 -> entry.repostCount != null
                2 -> entry.reactionCount != null
                else -> false
            }
            val buttonWidth = if (hasCount) spacing.toInt() else edgeWidth
            button.measure(Constraints.fixed(buttonWidth, height))
        }
        layout(width, height) {
            placeables.forEachIndexed { index, button ->
                val center = edgeWidth / 2f + spacing * index
                button.placeRelative((center - button.width / 2f).roundToInt(), 0)
            }
        }
    }
}

@Composable
internal fun swipeReplyGesture(open: (() -> Unit)?): Modifier {
    if (open == null) return Modifier
    val currentOpen by rememberUpdatedState(open)
    val haptics = LocalHapticFeedback.current
    var drag by remember { mutableFloatStateOf(0f) }
    return Modifier.offset { IntOffset(drag.roundToInt(), 0) }.pointerInput(haptics) {
        val threshold = 64.dp.toPx()
        val maxDrag = 96.dp.toPx()
        val edge = 8.dp.toPx()
        var reached = false
        var allowed = false
        detectHorizontalDragGestures(
            onDragStart = { start ->
                drag = 0f
                reached = false
                allowed = start.x in edge..(size.width - edge)
            },
            onDragCancel = { drag = 0f },
            onDragEnd = {
                val openThread = drag <= -threshold
                drag = 0f
                if (openThread) currentOpen()
            },
        ) { change, dx ->
            if (allowed) {
                change.consume()
                drag = (drag + dx).coerceIn(-maxDrag, 0f)
                if (!reached && drag <= -threshold) {
                    reached = true
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                }
            }
        }
    }
}

/** スクロール開始時は押下を出さず、短いタップは実際に開ける行だけ解放時に表示する。 */
internal suspend fun MutableInteractionSource.conversationPress(
    position: Offset, tapEnabled: Boolean, delayMillis: Long, awaitRelease: suspend () -> Boolean,
) = coroutineScope {
    val press = PressInteraction.Press(position)
    var shown = false
    val pending = launch {
        delay(delayMillis)
        shown = tryEmit(press)
    }
    var released = false
    try {
        released = awaitRelease()
    } finally {
        pending.cancel()
        if (!shown && released && tapEnabled) shown = tryEmit(press)
        if (shown) tryEmit(if (released) PressInteraction.Release(press) else PressInteraction.Cancel(press))
    }
}

@Composable
private fun conversationGestures(
    open: (() -> Unit)?, menu: () -> Unit, swipeReply: Boolean, keyboardFocusColor: Color?, translate: (() -> Unit)? = null,
): Modifier {
    val interactions = remember { MutableInteractionSource() }
    val currentOpen by rememberUpdatedState(open)
    val currentMenu by rememberUpdatedState(menu)
    val haptics = LocalHapticFeedback.current
    val openThreadLabel = if (open != null) androidLabel("threads.open", "スレッドを開く") else null
    val translateLabel = if (translate != null) androidLabel("translation.translateMessage", "翻訳") else null
    val messageActionsLabel = androidLabel("android.message.actions", "メッセージの操作")
    var keyboardFocused by remember { mutableStateOf(false) }
    return swipeReplyGesture(if (swipeReply) open else null)
        .then(if (keyboardFocusColor == null) Modifier else Modifier
            .then(if (keyboardFocused) Modifier.border(2.dp, keyboardFocusColor, RoundedCornerShape(8.dp)) else Modifier)
            .onFocusChanged { keyboardFocused = it.isFocused }
            .onKeyEvent { event ->
                val activatesMenu = when (event.key) {
                    Key.Enter, Key.NumPadEnter, Key.Spacebar, Key.DirectionCenter -> true
                    else -> false
                }
                if (!keyboardFocused || !activatesMenu) return@onKeyEvent false
                if (event.type == KeyEventType.KeyUp) currentMenu()
                true
            }
            .focusable())
        // 本文リンクの読み上げと既存のキー操作を保ち、子が消費しなかったタッチだけを扱う。
        .indication(interactions, LocalIndication.current)
        .pointerInput(Unit) {
            // スクロールやスワイプ返信の判定後も残った移動で、内側のタップと波紋を取り消す。
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                while (true) {
                    val change = awaitPointerEvent(PointerEventPass.Final).changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) break
                    if ((change.position - down.position).getDistance() > viewConfiguration.touchSlop) {
                        change.consume()
                        break
                    }
                }
            }
        }
        .pointerInput(haptics) {
            detectTapGestures(
                onPress = { position ->
                    val tapEnabled = currentOpen != null
                    val timeout = if (tapEnabled) android.view.ViewConfiguration.getTapTimeout().toLong()
                        else viewConfiguration.longPressTimeoutMillis
                    interactions.conversationPress(position, tapEnabled, timeout) { tryAwaitRelease() }
                },
                onTap = { currentOpen?.invoke() },
                onLongPress = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    currentMenu()
                },
            )
        }
        .semantics {
            customActions = buildList {
                if (openThreadLabel != null) add(CustomAccessibilityAction(openThreadLabel) {
                    currentOpen?.invoke()
                    true
                })
                if (translateLabel != null && translate != null) add(CustomAccessibilityAction(translateLabel) { translate(); true })
                add(CustomAccessibilityAction(messageActionsLabel) {
                    currentMenu()
                    true
                })
            }
        }
}

@Composable
private fun ConversationDivider(
    label: String,
    colors: AndroidColors,
    unread: Boolean = false,
    labelModifier: Modifier = Modifier,
) {
    val line = if (unread) colors.unread else colors.inputBoundary
    Row(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HorizontalDivider(Modifier.weight(1f), color = line)
        Text(label, labelModifier, color = if (unread) colors.unread else colors.secondary,
            fontSize = 12.sp, fontWeight = AndroidWeights.emphasis)
        HorizontalDivider(if (unread) Modifier.width(24.dp) else Modifier.weight(1f), color = line)
    }
}

/** 暗号化に切り替えた境目（Web の `MessageList` の区切り）。上は平文、下は暗号化したメッセージ。 */
@Composable
private fun EncryptionDivider(label: String, colors: AndroidColors) {
    Row(
        Modifier.fillMaxWidth().padding(bottom = 8.dp).semantics(mergeDescendants = true) { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(colors.inputBoundary))
        UiGlyph(UiIcon.Lock, colors.secondary, iconSize = 12.dp)
        Text(label, color = colors.secondary, fontSize = 12.sp, fontWeight = AndroidWeights.label)
        Box(Modifier.width(24.dp).height(1.dp).background(colors.inputBoundary))
    }
}

/** 送信者の確かさや版の警告、暗号化されていない行の印（Web の `MessageRow` のバッジ）。 */
@Composable
private fun EntryMarks(marks: List<String>, colors: AndroidColors) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        marks.forEach { mark ->
            Row(
                Modifier.background(colors.quietSurface, CircleShape).padding(horizontal = 8.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                UiGlyph(UiIcon.Lock, colors.secondary, iconSize = 12.dp)
                Text(mark, color = colors.secondary, fontSize = 12.sp)
            }
        }
    }
}


/** バーをヘッダーの計測から外し、読み込み中も直下の表示位置を保つ。 */
@Composable
internal fun LoadingHeader(
    loading: Boolean,
    color: Color,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(modifier) {
        Column(content = content)
        if (loading) {
            Box(Modifier.matchParentSize(), contentAlignment = Alignment.BottomCenter) {
                LoadingBar(color)
            }
        }
    }
}

@Composable
private fun LoadingBar(color: Color, modifier: Modifier = Modifier) {
    val label = androidLabel("common.loading", "読み込み中")
    LinearProgressIndicator(modifier.fillMaxWidth().semantics { contentDescription = label }, color = color)
}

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
