package zoo.android

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*

/**
 * 名簿（users Shape）のステータスと、絵文字の画像の解決。カスタム絵文字は共有の一覧、
 * アカウント絵文字は名簿のアバターから引き、ステータスのために別の取得はしない。
 */
@Composable
internal fun rememberUserStatusDisplay(session: Session, usersById: Map<String, Row>, emojiIndex: Map<String, String>): UserStatusDisplay {
    val statuses by session.userStatuses.collectAsState()
    val base = session.config.apiBaseUrl
    val byName = remember(usersById) { usersById.values.associateBy { it.text("user_name").removePrefix("@") } }
    val image = remember(byName, emojiIndex, base) {
        { code: String ->
            emojiIndex[code] ?: accountEmojiName(code)?.let { name -> byName[name]?.let { timelineAvatarUrl(base, it) } }
        }
    }
    return remember(statuses, image) { UserStatusDisplay(statuses, image) }
}

/**
 * 競合時のカードに出している値。カードと同じく期限を判定し、過ぎたら（前面のままでも）null にする。
 * 期限を過ぎたカードは「未設定」と示すので、その絵文字のために一覧を取得しない。
 */
@Composable
internal fun rememberShownConflictStatus(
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
 * 編集中の下書きに、一覧で引けていないカスタム絵文字があるか。名簿全体ではなく画面に出す分だけを見て、ステータスを
 * 出さない画面ではカスタム絵文字の一覧を取得しない。
 */
internal fun needsStatusEmojiCatalog(
    screens: List<AndroidScreen?>, detailUserId: String?, editorEmoji: List<String>,
    statuses: UserStatuses, emojiIndex: Map<String, String>,
): Boolean {
    fun missing(emoji: String?) = emoji != null && isWorkspaceEmojiCandidate(emoji) && emoji !in emojiIndex
    // 編集シートの下書きと、競合時のカード（サーバーの今の値）の絵文字。
    if (editorEmoji.any(::missing)) return true
    fun shown(userId: String?) = userId != null && missing(statuses[userId]?.emoji)
    if (shown(detailUserId)) return true
    return screens.any { screen ->
        when (screen) {
            is AndroidScreen.Conversation -> screen.entries.any { shown(it.authorId) }
            is AndroidScreen.Thread -> shown(screen.root.authorId) || screen.replies.any { shown(it.authorId) }
            is AndroidScreen.Bubble -> screen.entries.any { shown(it.authorId) }
            is AndroidScreen.Channels -> screen.sections.any { section -> section.channels.any { shown(it.peerId) } }
            is AndroidScreen.Directory -> screen.results.any { it.isUserName && shown(it.id) }
            else -> false
        }
    }
}

/** 設定から開く本人の編集シートと、メンバー一覧から開く詳細のシート。 */
@Composable
internal fun UserStatusSheets(
    session: Session, state: ConnectedScreenState, env: Environment, usersById: Map<String, Row>,
    display: UserStatusDisplay, presence: PresenceDisplay, editorShown: Boolean,
    loadImage: suspend (TimelineMedia) -> ImageBitmap?, kitchenImage: suspend (String) -> String?,
) {
    // 編集の状態は設定の外でも残し、描くのは [editorShown]（設定のアカウント）の間だけにする。
    val editor = state.statusEditor?.takeIf { editorShown }
    val detail = state.channelWindow.userDetail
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
                session.scope.launch {
                    try {
                        session.saveUserStatus(status, editor.baseRev)
                        if (state.statusEditor === editor) state.statusEditor = null
                    } catch (conflict: UserStatusConflict) {
                        // 別の変更が先に保存されていた。入力を残したまま現在値と版を受け取り、確かめてから保存し直してもらう。
                        editor.adopt(conflict.current.status, conflict.current.rev)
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
                UserDetailSheet(name, handle, row?.let { timelineAvatarUrl(session.config.apiBaseUrl, it) },
                    display.statuses[detail.userId], colors,
                    dismiss = { if (state.channelWindow.userDetail === detail) state.channelWindow.userDetail = null },
                    remove = detail.removal?.let { item ->
                        {
                            state.channelWindow.userDetail = null
                            state.channelWindow.memberToRemove = item
                        }
                    },
                    userId = detail.userId,
                    presenceChannelId = state.navigation.channelId,
                )
            }
        }
    }
}
