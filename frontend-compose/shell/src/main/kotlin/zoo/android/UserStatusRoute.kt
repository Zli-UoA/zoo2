package zoo.android

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*

/**
 * 名簿（users Shape）のステータスと、絵文字の画像の解決。カスタム絵文字は共有の一覧、
 * アカウント絵文字は共有のアカウント一覧から引き、ステータスのために別の取得はしない。
 */
@Composable
internal fun rememberUserStatusDisplay(session: Session, emojiIndex: Map<String, String>): UserStatusDisplay {
    val statuses by session.userStatuses.collectAsState()
    // アカウント絵文字は、選択画面と同じ共有のアカウント一覧（/api/emoji-accounts）の画像だけを使う。一覧に画像が
    // ない（未登録・削除済み）ときは、元の文字列を示す。
    val profiles = session.mentionProfiles
    val image = remember(profiles, emojiIndex) {
        { code: String ->
            emojiIndex[code] ?: accountEmojiName(code)?.let { name -> profiles[name]?.text("avatar_url")?.ifBlank { null } }
        }
    }
    return remember(statuses, image) { UserStatusDisplay(statuses, image) }
}

/**
 * 名簿の外から持つステータス（競合時のカード、名簿にいない相手の詳細）の今の値。期限を判定し、過ぎたら（前面のままでも）
 * null にする。期限を過ぎた値は「未設定」と示すので、その絵文字のために一覧を取得しない。
 */
@Composable
internal fun rememberActiveStatus(
    status: UserStatus?, visible: Boolean, now: () -> Long = System::currentTimeMillis,
): UserStatus? = produceState(status?.activeAt(now())?.takeUnless { it.isEmpty }, status, visible) {
    while (true) {
        val at = now()
        value = status?.activeAt(at)?.takeUnless { it.isEmpty }
        val until = value?.expiresAt ?: break
        if (!visible) break
        kotlinx.coroutines.delay((until - at).coerceAtLeast(1))
    }
}.value

/**
 * 表示中の画面でステータスの絵文字を出す行（会話・スレッドの発言者、DM 一覧の相手、メンバー一覧、メンバーの詳細）と
 * 編集シート（下書きと競合時のカード）の絵文字。名簿全体ではなく画面に出す分だけを見る。DM 一覧は [channelSections]
 * で絞り込みと開閉を反映した、一覧に今出ている行だけを見る。
 */
internal fun shownStatusEmoji(
    screens: List<AndroidScreen?>, detailEmoji: String?, editorEmoji: List<String>, statuses: UserStatuses,
    channelSections: (AndroidScreen.Channels) -> List<ChannelSection> = { it.sections },
): List<String> = buildList {
    addAll(editorEmoji.filter { it.isNotEmpty() })
    // メンバーの詳細に示す絵文字（名簿の値か、名簿にいない相手を個別に読んだ値。期限は判定済み）。
    detailEmoji?.takeIf { it.isNotEmpty() }?.let(::add)
    fun shown(userId: String?) { userId?.let { statuses[it] }?.emoji?.takeIf { it.isNotEmpty() }?.let(::add) }
    for (screen in screens) when (screen) {
        is AndroidScreen.Conversation -> screen.entries.forEach { shown(it.authorId) }
        is AndroidScreen.Thread -> { shown(screen.root.authorId); screen.replies.forEach { shown(it.authorId) } }
        is AndroidScreen.Bubble -> screen.entries.forEach { shown(it.authorId) }
        is AndroidScreen.Channels -> channelSections(screen).forEach { section -> section.channels.forEach { shown(it.peerId) } }
        is AndroidScreen.Directory -> screen.results.forEach { if (it.isUserName) shown(it.id) }
        else -> Unit
    }
}

/**
 * ステータスの絵文字を数える画面。会話の横の一覧（[sidebar]）は、[pane] が実際に描いている間だけ数える
 * （レールの展開や横幅の不足で隠れても、sidebar には最後の行が残る）。
 */
internal fun statusEmojiScreens(screen: AndroidScreen, sidebar: AndroidScreen.Channels?, pane: ChannelListPane): List<AndroidScreen?> =
    listOf(screen, sidebar?.takeIf { pane.visible })

/** 出しているステータスの絵文字に、一覧で引けていないカスタム絵文字があるか。ないときは一覧を取得しない。 */
internal fun needsStatusEmojiCatalog(shown: List<String>, emojiIndex: Map<String, String>): Boolean =
    unknownStatusEmoji(shown, emojiIndex).isNotEmpty()

/** 出しているステータスの絵文字のうち、取得済みの一覧で引けないカスタム絵文字（`:name:`）。 */
internal fun unknownStatusEmoji(shown: List<String>, emojiIndex: Map<String, String>): List<String> =
    shown.filter { isWorkspaceEmojiCandidate(it) && it !in emojiIndex }.distinct()

/**
 * 出しているステータスに取得済みの一覧にない絵文字があれば、本文と同じ再検証（`noteUnknownEmojis`。同じ ETag の同じ名前は
 * 繰り返さず、全体で最短 5 分間隔）に渡す。一覧が 24 時間以内でも、サーバーで追加された絵文字を画像にできる。
 * 一覧の取得中や未取得の間は再検証しないので、取得が終わったら（[Session.workspaceEmojiLoading]）調べ直す。端末の控えから
 * 復元した一覧が新しければ取得は通信せず（取得中にもならず）に終わるので、復元したとき（[Session.workspaceEmojiRestored]）も調べ直す。
 */
@Composable
internal fun RevalidateStatusEmoji(session: Session, shown: List<String>, emojiIndex: Map<String, String>, active: Boolean) {
    val unknown = remember(shown, emojiIndex) { unknownStatusEmoji(shown, emojiIndex) }
    val loading = session.workspaceEmojiLoading
    val online = session.env.online
    val restored = session.workspaceEmojiRestored
    LaunchedEffect(unknown, active, loading, online, restored) {
        if (active && !loading && unknown.isNotEmpty()) session.noteUnknownEmojis(unknown)
    }
}

/** 出しているステータスの絵文字にアカウント絵文字（`:@username:`）があり、共有のアカウント一覧が要るか。 */
internal fun needsStatusAccountProfiles(shown: List<String>): Boolean = shown.any { accountEmojiName(it) != null }

/** メンバーの詳細のステータスをどこから読むか。 */
internal enum class MemberStatusSource {
    /** 名簿（users Shape）の行。 */
    Roster,
    /** 追いついた名簿にいない（ゲストから見た、共通のチャンネルがない相手など）。プロフィールを 1 回読む。 */
    Profile,
    /** 名簿が今の接続で追いつくのを待っている。 */
    Waiting,
    /** 名簿の同期に失敗した。 */
    RosterFailed,
}

internal fun memberStatusSource(listed: Boolean, synced: Boolean, failed: Boolean): MemberStatusSource = when {
    listed -> MemberStatusSource.Roster
    synced -> MemberStatusSource.Profile
    failed -> MemberStatusSource.RosterFailed
    else -> MemberStatusSource.Waiting
}

/**
 * メンバーの詳細に示すステータス（期限を判定した値）、その状態、再読み込みの操作と、相手のタイムゾーン
 * （分からない・未設定なら null で、現地時刻の行を出さない）。[zoneLoad] は名簿のステータスを先に示し、タイムゾーンだけを
 * 読んでいる間の状態（読み込み中・失敗なら現地時刻の行にそう示し、失敗は [retry] で読み直す）。
 */
internal class MemberStatusView(
    val status: UserStatus?, val load: MemberStatusLoad, val timeZone: String? = null,
    val zoneLoad: MemberStatusLoad = MemberStatusLoad.Known, val retry: () -> Unit,
)

/**
 * メンバーの詳細のプロフィールを読むか。本人は読まず、自分のプロフィールの値を使う。名簿にいる相手はタイムゾーンのために
 * すぐ読む（名簿に列がない）。名簿にいない相手は、名簿が今の接続で追いついてから読み（行が届いていないだけの相手を
 * ステータスごと読まない）、一度読み始めたら名簿の状態が変わっても結果を保つ。
 */
internal fun memberProfileWanted(self: Boolean, listed: Boolean, source: MemberStatusSource, started: Boolean): Boolean =
    !self && (listed || source == MemberStatusSource.Profile || started)

/**
 * メンバーの詳細のステータスとタイムゾーン。名簿（users Shape）に行があればステータスは名簿の値を使い、
 * GET /api/users/{id}/profile を開いたときに 1 回読んでタイムゾーンだけを使う。名簿が今の接続で追いつくまでは待ち、
 * 追いついた名簿にいないと初めて分かったときに同じ要求を 1 回読み、ステータスとタイムゾーンを使う。追いついたかと、いるかは
 * 同じ `connectionRows` で決める（[usersById] は別に非同期で作るので、追いついた直後は古いことがある）。結果（成功・失敗）は
 * 詳細の対象ごとに保ち、名簿が再接続して追いつき直しても読み直さない。読み直すのは「再読み込み」を押したときと、
 * 相手が名簿に入った後にまた外れたとき（名簿に入る前の値は古いかもしれない）、名簿から外れたとき（名簿にいる間に読んだ
 * タイムゾーンだけの結果では、ステータスを示せない）だけ。開いている間の再取得とポーリングはしない。本人は読まず、本人の
 * プロフィールの設定（[PresenceHub.zone]）を使う。
 */
@Composable
internal fun rememberMemberStatus(
    session: Session, detail: UserDetailRequest?, usersById: Map<String, Row>, display: UserStatusDisplay, visible: Boolean,
    read: suspend (String) -> MemberProfile = session::readMemberProfile,
): MemberStatusView {
    val users = session.repo.users
    val synced by users.connectionRows.collectAsState()
    val failure by users.error.collectAsState()
    val ownZone by session.presence.zone.collectAsState()
    val ownStatus by session.ownUserStatus.collectAsState()
    val self = detail != null && detail.userId == session.config.userId
    val id = detail?.userId
    val inSynced = remember(synced, id) { id != null && synced?.any { it.text("id") == id } == true }
    val listed = id != null && (inSynced || usersById[id] != null)
    val source = memberStatusSource(listed, synced != null, failure != null)
    // 読み込みの結果と状態は、詳細の対象と「名簿にいるか」ごとに持つ。名簿に入ったら（タイムゾーンのために）読み直し、
    // また外れたときは名簿に入る前の値を示さず読み直す（構成の中で切り替わるので、外れた最初の描画から読み込み中になる）。
    // 名簿の再接続では名簿にいるかが変わらないので保つ。
    var result by remember(detail, listed) { mutableStateOf<ProfileRead?>(null) }
    var requested by remember(detail, listed) { mutableIntStateOf(0) }
    var started by remember(detail, listed) { mutableIntStateOf(-1) }
    val wanted = detail != null && memberProfileWanted(self, listed, source, result != null)
    LaunchedEffect(detail, listed, requested, wanted) {
        if (detail == null || !wanted || started == requested) return@LaunchedEffect
        started = requested
        val loading = ProfileRead.Loading()
        result = loading
        result = try {
            ProfileRead.Done(read(detail.userId))
        } catch (cancelled: CancellationException) {
            // 読み終わる前に止めた（詳細を閉じた、名簿に入ったなど）。この読み込みのままなら、次に必要になったら読み直す。
            if (result === loading) {
                result = null
                started = -1
            }
            throw cancelled
        } catch (_: Exception) {
            ProfileRead.Failed
        }
    }
    val loaded = (result as? ProfileRead.Done)?.profile
    val profileStatus = rememberActiveStatus(loaded?.status?.takeIf { !listed }, visible)
    val kept = result.takeIf { !listed }
    return when {
        detail == null -> MemberStatusView(null, MemberStatusLoad.Known) {}
        listed && self -> MemberStatusView(display.statuses[detail.userId], MemberStatusLoad.Known, ownZone?.name) {}
        // 名簿にいる相手のステータスはすぐ示し、タイムゾーンの行は読めるまで読み込み中、失敗なら再読み込みを示す。
        listed -> MemberStatusView(display.statuses[detail.userId], MemberStatusLoad.Known, loaded?.timeZone, when (result) {
            is ProfileRead.Done -> MemberStatusLoad.Known
            ProfileRead.Failed -> MemberStatusLoad.Failed
            else -> MemberStatusLoad.Loading
        }) { requested += 1 }
        kept != null -> MemberStatusView(profileStatus, when (kept) {
            is ProfileRead.Loading -> MemberStatusLoad.Loading
            ProfileRead.Failed -> MemberStatusLoad.Failed
            is ProfileRead.Done -> MemberStatusLoad.Known
        }, loaded?.timeZone) { requested += 1 }
        // 名簿にいない本人も、本人のプロフィール（在席の処理が読む 1 本の読み込み）の値を使う。版の付いた値を読めるまでは
        // 読み込み中（名簿の同期後に置く版のない空の値を「未設定」と示さない）、失敗したら再読み込みを示す。
        self -> when {
            ownStatus.current?.rev != null ->
                MemberStatusView(display.statuses[detail.userId], MemberStatusLoad.Known, ownZone?.name) {}
            ownStatus.loadFailed -> MemberStatusView(null, MemberStatusLoad.Failed, ownZone?.name, retry = session::retryOwnUserStatus)
            source == MemberStatusSource.RosterFailed ->
                MemberStatusView(null, MemberStatusLoad.Failed, ownZone?.name) { users.refresh(reconnect = true) }
            else -> MemberStatusView(null, MemberStatusLoad.Loading, ownZone?.name) {}
        }
        source == MemberStatusSource.RosterFailed -> MemberStatusView(null, MemberStatusLoad.Failed) { users.refresh(reconnect = true) }
        else -> MemberStatusView(null, MemberStatusLoad.Loading) {}
    }
}

private sealed interface ProfileRead {
    /** 読み込みごとに別のインスタンスにし、止めた読み込みが後の読み込みの状態を消さないようにする。 */
    class Loading : ProfileRead
    data object Failed : ProfileRead
    data class Done(val profile: MemberProfile) : ProfileRead
}

/** 設定から開く本人の編集シートと、メンバー一覧から開く詳細のシート。 */
@Composable
internal fun UserStatusSheets(
    session: Session, state: ConnectedScreenState, env: Environment, usersById: Map<String, Row>,
    display: UserStatusDisplay, presence: PresenceDisplay, editorShown: Boolean,
    loadImage: suspend (TimelineMedia) -> ImageBitmap?, kitchenImage: suspend (String) -> String?,
    /** 全画面の通話などが前面にある。シートを描かず、状態（下書き・詳細の対象）は残す。 */
    covered: Boolean = false,
    memberStatus: MemberStatusView = rememberMemberStatus(session, state.channelWindow.userDetail, usersById, display, env.visible),
) {
    // 編集の状態は設定の外でも残し、描くのは [editorShown]（設定のアカウント）の間だけにする。
    val editor = state.statusEditor?.takeIf { editorShown && !covered }
    val detail = state.channelWindow.userDetail?.takeIf { !covered }
    if (editor == null && detail == null) return
    val colors = AndroidColors(env.dark)
    CompositionLocalProvider(
        LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
        LocalUserStatusDisplay provides display,
        LocalPresenceDisplay provides presence,
        LocalTimelineImage provides loadImage,
        LocalCachedTimelineImage provides remember(session) { { media -> cachedTimelineImage(session, media) } },
        LocalKitchenReactionImage provides kitchenImage,
        LocalTimelineImageOnline provides env.online,
    ) {
        // AndroidShell の外で描くため、表示言語（期限の表記と字形）をここで渡す。
        ProvideAppTextStyle(env.locale) {
            if (editor != null) UserStatusEditorSheet(editor, colors, env.online, visible = env.visible,
                pickEmoji = { state.pickingStatusEmoji = true },
                dismiss = {
                    state.pickingStatusEmoji = false
                    if (state.statusEditor === editor) state.statusEditor = null
                },
            ) { status ->
                if (editor.saving) return@UserStatusEditorSheet
                editor.saving = true
                editor.failed = false
                editor.conflict = false
                editor.alreadyCleared = false
                session.scope.launch {
                    try {
                        session.saveUserStatus(status, editor.baseRev)
                        if (state.statusEditor === editor) state.statusEditor = null
                    } catch (conflict: UserStatusConflict) {
                        // 保存されているプロフィールが、編集で読み込んだ版より新しかった（いつ・何で更新されたかは断定しない）。
                        // 入力を残したまま現在値と版を受け取り、確かめてから保存し直してもらう。
                        // 解除を送っていたときは解除前の入力を残さず、今の値も未設定なら解除済みと示す。
                        if (status.isEmpty) editor.adoptAfterClear(conflict.current.status, conflict.current.rev, System.currentTimeMillis())
                        else editor.adopt(conflict.current.status, conflict.current.rev)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // 応答がない（15 秒）場合も含め、入力を残したまま、もう一度保存できるようにする。
                        editor.failed = true
                    } finally {
                        editor.saving = false
                    }
                }
            }
            if (detail != null) {
                val row = usersById[detail.userId]
                val name = row?.dmUserName() ?: detail.item?.title ?: row?.text("user_name").orEmpty()
                val handle = (row?.text("user_name") ?: detail.item?.detail)?.removePrefix("@")?.takeIf { it.isNotEmpty() }?.let { "@$it" }
                // 名簿に行がなければ、開いた一覧の項目（スレッドの参加者など）のアバターを引き継ぐ。名簿に行があれば、
                // アバターが未設定でも名簿に従う（一覧の古い画像を出さない）。
                val avatar = if (row != null) timelineAvatarUrl(session.config.apiBaseUrl, row)
                    else detail.item?.takeIf { it.id == detail.userId }?.avatar
                UserDetailSheet(name, handle, avatar,
                    memberStatus.status, colors, load = memberStatus.load, retry = memberStatus.retry,
                    dismiss = { if (state.channelWindow.userDetail === detail) state.channelWindow.userDetail = null },
                    remove = detail.removal?.let { item ->
                        {
                            state.channelWindow.userDetail = null
                            state.channelWindow.memberToRemove = item
                        }
                    },
                    userId = detail.userId,
                    presenceChannelId = state.navigation.channelId,
                    timeZone = memberStatus.timeZone, visible = env.visible, zoneLoad = memberStatus.zoneLoad,
                )
            }
        }
    }
}
