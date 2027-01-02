package zoo.android

import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*

private sealed interface SettingsRead {
    data class Profile(val attempt: Int, val online: Boolean, val connection: Int) : SettingsRead
    data class Notifications(val version: Int, val locale: String) : SettingsRead
    data class Keywords(val attempt: Int, val connection: Int) : SettingsRead
    data object SearchEngine : SettingsRead
}

private data class SettingsView(
    val visit: SettingsVisit,
    val visible: Boolean,
    val online: Boolean,
    val connection: Int,
    val screen: AndroidScreen,
    val settingsVersion: Int,
    val locale: String,
    val profileAttempt: Int?,
    val keywordAttempt: Int?,
) {
    fun requests(): Set<SettingsRead> = when {
        !visible -> emptySet()
        visit.page == "notifications" -> setOf(SettingsRead.Notifications(settingsVersion, locale))
        profileAttempt != null -> setOf(SettingsRead.Profile(profileAttempt, online, connection))
        !online -> emptySet()
        keywordAttempt != null -> setOf(SettingsRead.Keywords(keywordAttempt, connection))
        visit.page == "search-engine" -> setOf(SettingsRead.SearchEngine)
        else -> emptySet()
    }

    fun entry(id: String): SettingsEntry? {
        val groups = when (screen) {
            is AndroidScreen.Settings -> screen.groups
            is AndroidScreen.SettingsDetail -> screen.groups
            else -> return null
        }
        return groups.firstNotNullOfOrNull { group -> group.entries.find { it.id == id } }
    }
}

class SettingsBinding(
    val screen: AndroidScreen, private val perform: (AndroidUiAction) -> Unit,
) {
    fun dispatch(action: AndroidUiAction, displayed: AndroidScreen): Boolean {
        // 通話、投稿詳細などが上に重なる場合は、その画面の操作を受け取らない。
        if (displayed !== screen) return false
        when (action) {
            AndroidUiAction.Back, is AndroidUiAction.Navigate, is AndroidUiAction.OpenSetting,
            is AndroidUiAction.Toggle, is AndroidUiAction.SaveTabs, is AndroidUiAction.EditKeywords,
            is AndroidUiAction.ChannelNameChanged,
            is AndroidUiAction.ChannelDescriptionChanged, AndroidUiAction.SubmitChannel, AndroidUiAction.RetryPublicProfile ->
                perform(action)
            else -> return false
        }
        return true
    }
}

internal class SessionProfile(private val app: Session) : PublicProfileAccess {
    override suspend fun read(online: Boolean, restore: Boolean, denied: () -> Unit, publish: (PublicProfile, DisplayOrigin) -> Unit) =
        app.readPublicProfile(online, restore, denied, publish)
    override suspend fun save(name: String, summary: String) = app.savePublicProfile(name, summary)
}

private fun ProfileEditor.screen(app: Session, online: Boolean) = AndroidScreen.EditChannel(
    app.t("activitypubSettings.editProfile"), name, summary, app.t("common.save"), online && canSave,
    nameLabel = app.t("activitypubSettings.displayName"),
    descriptionLabel = app.t("activitypubSettings.bio"),
    nameHint = profile?.hint,
    description2 = app.t("settings.scopeAccount") + " · " + app.t("settings.audience") + "\n" +
        app.t("activitypubSettings.description") + "\n" + app.t("activitypubSettings.nameHint"),
    offline = profile == null && !online,
    loading = profile == null && !failed && online,
    loadFailed = failed && !verified && online,
    hasCachedValues = profile != null,
    notice = when {
        saved -> app.t("activitypubSettings.saved")
        failed && verified -> app.t("common.writeError")
        else -> null
    },
    parent = TopPage.Settings,
)

private fun notificationOptions(context: Context, app: Session): List<SettingsEntry.Destination> {
    val manager = context.getSystemService(NotificationManager::class.java)
    return buildList {
        add(SettingsEntry.Destination("os-notifications", app.t("android.settings.appNotifications"),
            app.t(if (manager.areNotificationsEnabled()) "android.settings.allowed" else "android.settings.stopped")))
        for (channel in manager.notificationChannels) {
            if (channel.id == "sample") continue
            add(SettingsEntry.Destination("os-channel/" + channel.id,
                notificationChannelLabelKey(channel.id)?.let { app.t(it) } ?: channel.name.toString(),
                app.t(if (channel.importance == NotificationManager.IMPORTANCE_NONE)
                    "android.settings.stopped" else "android.settings.enabled")))
        }
    }
}

private val settingsDetails = setOf("theme", "language", "navigation-tabs", "notifications", "search-engine",
    "navigation-cache", "attachment-cache")

@Composable
fun rememberSettingsBinding(
    session: Session, state: SettingsContent, platform: ScreenPlatform, env: Environment,
    route: String, settingsVersion: Int, fullScreenAllowed: Boolean?, back: () -> Unit, enableNotifications: () -> Unit,
): SettingsBinding? {
    if (route != "/settings" && state.overlay != "public-profile") return null
    val visit = SettingsVisit(state)
    return key(state, visit) {
        val context = LocalContext.current
        val editor = if (visit.page == "public-profile") {
            val scope = rememberCoroutineScope()
            remember { PublicProfileStore(scope, session.scope, SessionProfile(session)) }.also {
                DisposableEffect(it) { onDispose(it::close) }
            }
        } else null
        val profile = editor?.state?.collectAsState()?.value
        // アカウントの一覧では、本人のステータスが変わったり、名簿に届いたりしたら現在値を描き直す。
        if (visit.page == "account") {
            session.userStatuses.collectAsState().value
            session.ownUserStatus.collectAsState().value
            val own = session.presence.own.collectAsState().value
            session.presence.zone.collectAsState().value
            session.repo.users.displayRows.collectAsState().value
            // 起動時に本人の設定を読めなかったら（それまで在席の行は出さず、通知は「確認中…」）、または名簿で見た新しい版の
            // 読み込みに失敗していたら、また名簿に本人の行がなければ、アカウントを開いたときに読み直す。
            LaunchedEffect(own.loaded, env.online, env.visible) {
                if (env.online && env.visible) session.presence.retryOwn()
            }
            // ほかの端末でのタイムゾーンだけの変更は版を進めず、名簿からは分からないので、この訪問で初めてオンラインかつ
            // 表示中になったときに 1 回読む（オフラインで開いたら、つながったときに読む）。上の読み直しと同時なら、
            // どちらかが始めた 1 本の読み込みを使う。
            var zoneRead by remember { mutableStateOf(false) }
            LaunchedEffect(env.online, env.visible) {
                if (!zoneRead && env.online && env.visible) {
                    zoneRead = true
                    session.presence.openOwnSettings()
                }
            }
            // 保存の応答を待って編集を開く待機は、この訪問の間だけ続ける。
            DisposableEffect(Unit) { onDispose(state::cancelStatusEditorOpening) }
        }
        val keywords = if (visit.page == "notification-keywords") remember(session) { KeywordEditor(session) } else null
        if (keywords != null) DisposableEffect(keywords) { onDispose(keywords.enter()) }
        val screen = when {
            profile != null -> profile.screen(session, env.online)
            keywords != null -> notificationKeywordSettings(keywords.state.copy(online = env.online)) { session.t(it) }
            visit.page in settingsDetails -> state.settingsDetail(env, state.deviceNotificationOptions)
            else -> state.category(visit.page, env, fullScreenAllowed) ?: AndroidScreen.Settings(state.settingsIndex())
        }
        val view = SettingsView(visit, env.visible, env.online, session.networkRevision, screen, settingsVersion, env.locale,
            profile?.attempt, keywords?.attempt)
        val store = rememberScreenStore<SettingsView, AndroidUiAction, SettingsRead>(
            visit, view, SettingsView::requests, { read ->
                if (visit.current(state) && session.scope.isActive) when (read) {
                    is SettingsRead.Profile -> editor?.read(read.attempt, read.online)
                    is SettingsRead.Keywords -> if (read.attempt == keywords?.attempt) keywords.read()
                    is SettingsRead.Notifications -> state.deviceNotificationOptions = notificationOptions(context, session)
                    SettingsRead.SearchEngine -> {
                        // 起動時のアカウント共通の取得を利用する。失敗後は次の訪問・復帰でだけ再試行する。
                        val preferences = session.searchPreferences
                        if (preferences.error == "load") preferences.retry() else preferences.ensureLoaded()
                    }
                }
            },
        ) { current, action ->
            if (current.visible && current.visit.current(state) && platform.env.visible && session.scope.isActive) {
                if (action is AndroidUiAction.EditKeywords) {
                    if (current.online && platform.env.online) keywords?.dispatch(action.action)
                } else applySettingsAction(current, action, editor, session, state, platform, context, back, enableNotifications)
            }
        }
        val published by store.state.collectAsState()
        // 基本の入力欄には次のフレームで編集結果を返す。store からの再配信を待つと
        // 連続入力中のカーソルと未確定テキストが一つ前の状態に戻る。
        val displayed = if (keywords != null) screen else published.screen
        remember(store, displayed) { SettingsBinding(displayed, store::dispatch) }
    }
}

private fun applySettingsAction(
    view: SettingsView, action: AndroidUiAction, editor: PublicProfileStore?, app: Session, state: SettingsContent,
    platform: ScreenPlatform, context: Context, back: () -> Unit, enableNotifications: () -> Unit,
) {
    val online = view.online && platform.env.online
    when (action) {
        AndroidUiAction.Back -> back()
        is AndroidUiAction.Navigate -> state.navigateTab(action.page)
        is AndroidUiAction.ChannelNameChanged -> editor?.dispatch(ProfileEdit.Name(action.name))
        is AndroidUiAction.ChannelDescriptionChanged -> editor?.dispatch(ProfileEdit.Summary(action.description))
        AndroidUiAction.RetryPublicProfile -> if (online) editor?.dispatch(ProfileEdit.Retry)
        AndroidUiAction.SubmitChannel -> if (online) editor?.dispatch(ProfileEdit.Save)
        is AndroidUiAction.SaveTabs -> if (view.visit.page == "navigation-tabs") platform.saveTabs(action.tabs)
        is AndroidUiAction.Toggle -> if (view.entry(action.id) is SettingsEntry.Toggle) {
            if (action.id == TIME_ZONE_AUTOMATIC) { if (online) state.setZoneAutomatic(action.value) }
            else if (action.id == "messageTranslation") platform.enableMessageTranslation(action.value)
            else state.interaction.dispatch(action)
        }
        is AndroidUiAction.OpenSetting -> {
            val id = action.id
            // 在席の行は押した行が示していた操作をする。押した後にほかの端末の変更で行が描き変わっても（同じ場所に
            // 反対の操作の行がある）、その操作に置き換えず、行の消えた操作も捨てない。
            val presenceRow = parsePresenceRowId(id)
            if (presenceRow != null) {
                val shown = view.screen.let { it as? AndroidScreen.SettingsDetail }?.groups.orEmpty()
                    .any { group -> group.entries.any { parsePresenceRowId(it.id) != null } }
                if (online && shown) state.setManualAway(presenceRow.first, presenceRow.second)
                return
            }
            val entry = view.entry(id) ?: return
            when {
                entry is SettingsEntry.Information || entry is SettingsEntry.Toggle -> return
                id.startsWith("admin") && !app.canAdminister -> return
                id.startsWith("open-tab:") -> platform.tabs.shortcut(id)?.let(state::navigateTab)
                id == "account-profile" -> platform.issuer?.let(::accountProfileUrl)?.let { platform.action("open:$it") }
                id == "user-status" -> state.openStatusEditor()
                id == "notification-pause" -> state.openNotificationPause()
                id == TIME_ZONE_CHOICE -> state.openZonePicker()
                id == TIME_ZONE_RETRY -> if (online) app.presence.retryOwn()
                id == "public-page" -> platform.action("open:" +
                    endpoint(app.config.apiBaseUrl, "/public/users/${app.config.userId.encodeURLParameter()}"))
                id == "os-notifications" -> enableNotifications()
                id.startsWith("os-channel/") -> try {
                    context.startActivity(Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                        .putExtra(Settings.EXTRA_CHANNEL_ID, id.substringAfter('/')))
                } catch (_: ActivityNotFoundException) {
                    enableNotifications()
                }
                id == "logout" -> if (online) app.scope.launch {
                    try { platform.invoke("logout") }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { app.toast = app.t("common.errors.network") }
                }
                id.startsWith("theme:") || id.startsWith("locale:") -> platform.action(id)
                id == "clear-navigation-cache" -> {
                    app.clearNavigationCache()
                    app.toast = app.t("android.navigationCache.cleared")
                }
                id.startsWith("navigation-cache:") -> {
                    val limit = id.substringAfter(':').toIntOrNull()?.takeIf { it in navigationCacheLimits } ?: return
                    platform.saveNavigationCacheLimit(limit)
                    app.setNavigationCacheLimit(limit)
                }
                id.startsWith("attachment-cache:") -> {
                    val size = id.substringAfter(':').toIntOrNull()?.takeIf { it in attachmentCacheSizesMiB } ?: return
                    app.scope.launch {
                        if (!platform.saveAttachmentCacheSize(size)) app.toast = app.t("offline.deleteFailed")
                    }
                }
                id.startsWith("engine:") -> if (online) app.searchPreferences.save(id.substringAfter(':'))
                entry is SettingsEntry.Destination -> {
                    state.query = ""
                    state.overlay = id
                }
            }
        }
        else -> Unit
    }
}
