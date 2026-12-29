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
internal fun rememberUserStatusDisplay(session: Session, users: List<Row>, emojiIndex: Map<String, String>): UserStatusDisplay {
    val statuses by session.userStatuses.collectAsState()
    val base = session.config.apiBaseUrl
    val byName = remember(users) { users.associateBy { it.text("user_name").removePrefix("@") } }
    val image = remember(byName, emojiIndex, base) {
        { code: String ->
            emojiIndex[code] ?: accountEmojiName(code)?.let { name -> byName[name]?.let { timelineAvatarUrl(base, it) } }
        }
    }
    return remember(statuses, image) { UserStatusDisplay(statuses, image) }
}

/** 設定から開く本人の編集シートと、メンバー一覧から開く詳細のシート。 */
@Composable
internal fun UserStatusSheets(
    session: Session, state: ConnectedScreenState, env: Environment, usersById: Map<String, Row>,
    display: UserStatusDisplay, loadImage: suspend (TimelineMedia) -> ImageBitmap?, kitchenImage: suspend (String) -> String?,
) {
    val editor = state.statusEditor
    val detail = state.channelWindow.userDetail
    if (editor == null && detail == null) return
    val colors = AndroidColors(env.dark)
    CompositionLocalProvider(
        LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
        LocalUserStatusDisplay provides display,
        LocalTimelineImage provides loadImage,
        LocalCachedTimelineImage provides remember(session) { { media -> cachedTimelineImage(session, media) } },
        LocalKitchenReactionImage provides kitchenImage,
        LocalTimelineImageOnline provides env.online,
    ) {
        if (editor != null) UserStatusEditorSheet(editor, colors, env.online,
            pickEmoji = { state.pickingStatusEmoji = true },
            dismiss = {
                state.pickingStatusEmoji = false
                if (state.statusEditor === editor) state.statusEditor = null
            },
        ) { status ->
            if (editor.saving) return@UserStatusEditorSheet
            editor.saving = true
            editor.failed = false
            session.scope.launch {
                try {
                    session.saveUserStatus(status)
                    if (state.statusEditor === editor) state.statusEditor = null
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // 入力を残したまま、もう一度保存できるようにする。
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
            )
        }
    }
}
