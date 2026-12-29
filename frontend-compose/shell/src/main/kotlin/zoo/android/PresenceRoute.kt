package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

/**
 * 表示中の相手と本人の在席。照会は Session の [PresenceHub] が 1 経路にまとめ、ランプは表示している間だけ対象に加える。
 * Bot には在席がないので、ランプを出さず照会もしない。
 */
@Composable
internal fun rememberPresenceDisplay(session: Session, usersById: Map<String, Row>): PresenceDisplay {
    val hub = session.presence
    val others by hub.others.collectAsState()
    val own by hub.own.collectAsState()
    val bots = remember(usersById) { usersById.filterValues { it.flag("is_bot") }.keys }
    val currentBots by rememberUpdatedState(bots)
    // 名簿が変わるたびに関数を作り直すと、表示中のランプが外れて付け直され、照会をやり直してしまう。
    val retain = remember(hub) {
        { userId: String, channelId: String? -> if (userId in currentBots) ({}) else hub.retain(userId, channelId) }
    }
    val shown = remember(hub) { { userId: String, lamp: Any, visible: Boolean -> hub.shown(userId, lamp, visible) } }
    return remember(others, own.presence, bots, retain, shown) {
        val presence = others.filterKeys { it !in bots }.toMutableMap()
        own.presence?.let { presence[session.config.userId] = it }
        PresenceDisplay(presence, retain, shown)
    }
}

/** 設定 → アカウントの「通知」から開く、通知の一時停止のシート。 */
@Composable
internal fun NotificationPauseRoute(session: Session, state: ConnectedScreenState, env: Environment, shown: Boolean) {
    // 選択中の状態は設定の外や全画面の通話中も残し、描くのは [shown]（設定のアカウントで、全画面の通話がない）間だけにする
    // （通知から移った先や通話の上に重ねない）。
    if (!state.pausingNotifications || !shown) return
    val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
    // 開いたときの項目のまま描く（開いている間のほかの端末の変更で「通知を再開」を出し入れしない）。
    val until = state.pauseMenuUntil
    // AndroidShell の外で描くため、表示言語（期限の表記と字形）をここで渡す。設定の行と同じ言語で期限を出す。
    CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
        ProvideAppTextStyle(env.locale) {
            NotificationPauseSheet(
                until?.let { statusUntilLabel(it, now) }, AndroidColors(env.dark), enabled = env.online && !state.savingPresence,
                choose = state::pauseNotifications,
                dismiss = { state.pausingNotifications = false },
            )
        }
    }
}

/** 設定 → アカウントとプロフィールの「タイムゾーン」から開く、手動のタイムゾーンの一覧。 */
@Composable
internal fun TimeZonePickerRoute(session: Session, state: ConnectedScreenState, env: Environment, shown: Boolean) {
    // 開いている状態は設定の外や全画面の通話中も残し、描くのは [shown] の間だけにする（通知の一時停止のシートと同じ）。
    val current = state.zonePicker ?: return
    if (!shown) return
    CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
        ProvideAppTextStyle(env.locale) {
            TimeZonePickerSheet(current, AndroidColors(env.dark), enabled = env.online && !state.savingZone,
                choose = state::chooseZone, dismiss = { if (state.zonePicker == current) state.zonePicker = null })
        }
    }
}
