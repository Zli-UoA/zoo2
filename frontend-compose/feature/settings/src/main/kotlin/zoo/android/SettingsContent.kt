package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import zoo.*
import zoo.android.ui.*

interface SettingsContent : SettingsWindow {
    // 戻る操作のプレビューには、直前に読み取った端末設定を使う。
    var deviceNotificationOptions: List<SettingsEntry.Destination>
    val app: Session
    val platform: ScreenPlatform
    val interaction: InteractionSettingsBinding
    fun callSettings(fullScreenAllowed: Boolean?): AndroidScreen.SettingsDetail
    /** 本人のステータスの編集シートを開く（設定の画面は移らない）。 */
    fun openStatusEditor()
    /** 先の保存の応答を待っている、編集シートを開く待機を取り消す（アカウント設定から離れたとき）。 */
    fun cancelStatusEditorOpening()

    /**
     * 「ログイン状態を離席中に変更」（[away]）「アクティブに変更」。押した行が示していた操作をする（ほかの端末の変更で
     * 行が描き変わっても、押した行と違う操作に置き換えない）。
     */
    /** [baseRev] は行を描いたときの本人の設定の版（保存の `base_rev`）。 */
    fun setManualAway(away: Boolean, baseRev: Long?)
    /** 通知の一時停止のシートを開く。 */
    fun openNotificationPause()
    /**
     * タイムゾーンの「自動で設定する」。オンにすると端末の今の値をすぐに送り、オフにすると自動のあいだに示していた値
     * （端末の値、なければ保存されている値、なければ UTC）を手動の値として保存してから、その値を選択中にした一覧を開く
     * （docs/android-design.md）。
     */
    fun setZoneAutomatic(automatic: Boolean)
    /** 手動のタイムゾーンを選ぶ一覧を開く。 */
    fun openZonePicker()

    /**
     * タイムゾーンの設定。全員に公開され地域を推測できることを常に示す（Web の設定と同じ文）。自動のあいだは端末が
     * 検出した IANA 名、手動のあいだは選んだ値を示す。本人のプロフィールを読めるまでは読み込み中、読めなければ失敗と
     * 再試行を示す（アカウントを開いたときにも読み直す）。読めても値のない旧サーバーでは出さない。
     */
    private fun zoneGroup(): SettingsGroup? {
        val zone = app.presence.zone.value ?: run {
            val own = app.presence.own.value
            if (own.loaded) return null
            val entries = if (own.loadFailed) listOf(
                SettingsEntry.Information(TIME_ZONE_STATE, app.t("userStatus.zone"), app.t("userStatus.zoneLoadFailed")),
                SettingsEntry.Command(TIME_ZONE_RETRY, app.t("userStatus.retry")),
            ) else listOf(SettingsEntry.Information(TIME_ZONE_STATE, app.t("userStatus.zone"), app.t("common.loading")))
            return SettingsGroup(app.t("userStatus.zone"), entries, description = app.t("userStatus.public"))
        }
        val unset = app.t("userStatus.unset")
        val entries = if (zone.automatic) listOf(SettingsEntry.Toggle(TIME_ZONE_AUTOMATIC, app.t("userStatus.auto"), true,
            app.repo.platform.deviceTimeZone() ?: zone.name ?: unset))
        else listOf(SettingsEntry.Toggle(TIME_ZONE_AUTOMATIC, app.t("userStatus.auto"), false),
            SettingsEntry.Destination(TIME_ZONE_CHOICE, app.t("userStatus.zone"), zone.name ?: unset))
        return SettingsGroup(app.t("userStatus.zone"), entries, description = app.t("userStatus.public"))
    }

    /** 本人のメニューの見出し（アイコン・名前・ランプ）。名簿に本人の行が届くまでは名前を出さない。 */
    private fun ownHeader(): OwnAccountSummary? {
        val me = app.config.userId
        val row = app.repo.users.displayRows.value.firstOrNull { it.text("id") == me } ?: return null
        val name = row.dmUserName() ?: row.text("user_name")
        val handle = row.text("user_name").removePrefix("@").takeIf { it.isNotEmpty() }?.let { "@$it" }
        return OwnAccountSummary(name, handle, timelineAvatarUrl(app.config.apiBaseUrl, row), me)
    }

    /**
     * 本人のメニューの在席と通知の行（Web の左下のメニューと同じ順）。設定を読めるまでは、在席の切り替えを出さず、通知を
     * 「オン」と示さずに「確認中…」とする（押せない。アカウントを開いたとき・オンラインに戻ったとき・名簿の版が進んだときに
     * 読み直す）。
     */
    private fun presenceEntries(): List<SettingsEntry> {
        val own = app.presence.own.value
        if (!own.loaded) {
            return listOf(SettingsEntry.Information("notification-pause", app.t("notifications.title"), app.t("userStatus.unknown")))
        }
        // 切り替えは実効の在席でなく手動設定に従う（不明のランプでも離席にできる）。
        val toggle = app.t(if (own.manualAway) "userStatus.setActive" else "userStatus.setAway")
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        val until = own.dndUntil?.takeIf { own.notificationsPaused(now) }
        // シートと同じ表記（日をまたげば日付も、ロケールの12/24時間表記）にする。
        val notifications = if (until == null) app.t("userStatus.on") else app.t("userStatus.off") + " · " +
            app.t("userStatus.until", "time" to statusUntilTime(until, now, java.util.Locale.forLanguageTag(app.env.locale)))
        return listOf(
            SettingsEntry.Command(presenceRowId(own.manualAway, app.presence.settingsRev), toggle.replace("<strong>", "").replace("</strong>", ""), strongMarkup(toggle)),
            SettingsEntry.Destination("notification-pause", app.t("notifications.title"), notifications),
        )
    }

    /** 「ステータスを更新する」の現在値。カスタム・アカウント絵文字は本文があれば本文だけを示す。 */
    private fun statusSummary(): String {
        val status = app.userStatuses.value[app.config.userId] ?: return app.t("userStatus.unset")
        val emoji = status.emoji.takeUnless { status.text.isNotEmpty() && isStatusEmojiCode(it) }.orEmpty()
        return listOf(emoji, status.text).filter { it.isNotEmpty() }.joinToString(" ")
    }

    fun settingsIndex() = settingsIndex(app.canAdminister, platform.encryptionAvailable,
        platform.tabs.hiddenGroup { app.t(it) }) { app.t(it) }

    fun category(id: String?, env: Environment, fullScreenAllowed: Boolean?): AndroidScreen.SettingsDetail? {
        val device = app.t("settings.scopeDevice")
        val account = app.t("settings.scopeAccount")
        fun page(title: String, vararg groups: SettingsGroup, scopeNote: String? = null) =
            AndroidScreen.SettingsDetail(app.t(title), groups.filter { it.entries.isNotEmpty() }, settingsId = id, scopeNote = scopeNote)
        return when (id) {
            "notifications" -> notificationSettings(deviceNotificationOptions) { app.t(it) }
            "account" -> page("settings.account",
                SettingsGroup(account, buildList {
                    // 本人の現在値が分かるまでは、空の値で編集を開かないよう押せなくする。保存の応答を待つ間は、
                    // 押すと応答を待ってから開く。編集には版（profile_rev）付きの本人の値が要るので、端末のキャッシュの
                    // 値しかない間や、名簿にいない本人の値を API で読む間は同期中と示し、押すと届いてから開く。
                    // 読み込みに失敗したら示し、押すと読み直す。
                    val own = app.ownUserStatus.value
                    add(if (own.current != null) {
                        SettingsEntry.Destination("user-status", app.t("userStatus.update"), when {
                            own.saving -> app.t("userStatus.saving")
                            own.loadFailed -> app.t("userStatus.loadFailed")
                            !own.editable -> app.t("offline.syncing")
                            else -> statusSummary()
                        }, wrapValue = true)
                    } else SettingsEntry.Information("user-status", app.t("userStatus.update"), app.t("common.loading")))
                    addAll(presenceEntries())
                    if (platform.issuer != null) add(SettingsEntry.Destination("account-profile", app.t("android.settings.editNameIcon")))
                    add(SettingsEntry.Destination("public-profile", app.t("activitypubSettings.editProfile"), app.t("settings.audience")))
                    add(SettingsEntry.Destination("public-page", app.t("android.settings.viewPublicPage")))
                }),
                *listOfNotNull(zoneGroup()).toTypedArray(),
                SettingsGroup(device, listOf(SettingsEntry.Action("logout", app.t("auth.logout"), UiIcon.Logout))))
                .copy(header = ownHeader())
            "display" -> page("settings.display",
                SettingsGroup(device, listOf(
                    SettingsEntry.Destination("theme", app.t("theme.title"), themeChoices().firstOrNull { it.first == env.theme }?.second ?: env.theme),
                    SettingsEntry.Destination("language", app.t("language.title"),
                        if (platform.savedLocale == null) app.t("language.system") else appLanguageNames[env.locale] ?: env.locale),
                    SettingsEntry.Destination("navigation-tabs", app.t("androidTabs.title")),
                    SettingsEntry.Toggle("swipe", app.t("settings.swipeReply"), env.swipeReply),
                    SettingsEntry.Toggle("haptics", app.t("settings.operationHaptics"), env.operationHaptics))),
                SettingsGroup(account, listOf(SettingsEntry.Destination("search-engine", app.t("search.engine"), searchEngines[app.searchEngine]))))
            "call" -> callSettings(fullScreenAllowed)
            "device" -> page("settings.device", SettingsGroup("", listOf(
                SettingsEntry.Destination("navigation-cache", app.t("androidNavigationCache.title"), cacheLimitLabel(platform.navigationCacheLimit)),
                SettingsEntry.Destination("attachment-cache", app.t("androidAttachmentCache.title"), attachmentCacheSizeLabel(platform.attachmentCacheSizeMiB)),
                SettingsEntry.Destination("app-update", app.t("androidUpdate.title")))), scopeNote = device)
            "labs" -> page("labs.tab", SettingsGroup("", listOf(
                SettingsEntry.Toggle("messageTranslation", app.t("labs.features.messageTranslation.name"),
                    platform.messageTranslationEnabled, app.t("android.settings.messageTranslationDescription"))),
                description = app.t("labs.experimentalNote")), scopeNote = device)
            "admin" -> if (app.canAdminister) adminIndex { app.t(it) } else null
            else -> null
        }
    }

    /** テーマの値と表示名。設定トップの現在値とテーマの選択画面で同じ表記にする。 */
    private fun themeChoices() = listOf("system" to app.t("android.settings.themeSystem"), "light" to app.t("theme.light"), "dark" to app.t("theme.dark"))

    private fun cacheLimitLabel(limit: Int) = if (limit == 0) app.t("androidNavigationCache.off")
        else app.t("androidNavigationCache.entries", "count" to limit.toString())

    private fun attachmentCacheSizeLabel(sizeMiB: Int) =
        when {
            sizeMiB == 0 -> app.t("androidNavigationCache.off")
            sizeMiB >= 1024 -> "${sizeMiB / 1024} GiB"
            else -> "$sizeMiB MiB"
        }

    fun settingsDetail(env: Environment, notificationOptions: List<SettingsEntry>): AndroidScreen {
        if (overlay == "navigation-tabs") return AndroidScreen.SettingsDetail(
            app.t("androidTabs.title"), emptyList(), editTabs = true, settingsId = overlay, scopeNote = app.t("settings.scopeDevice"),
        )
        val (title, entries) = when (overlay) {
            "theme" -> app.t("theme.title") to themeChoices()
                .map { SettingsEntry.Choice("theme:${it.first}", it.second, env.theme == it.first) }
            // 先頭の「端末の言語に従う」は、言語を選んでいないときに選択中にし、端末の言語から決めた言語を添える。
            // 言語を選んだら、その言語だけを選択中にする（自動で決めた言語と、選んだ言語を区別する）。
            "language" -> app.t("language.title") to buildList<SettingsEntry> {
                val saved = platform.savedLocale
                add(SettingsEntry.Choice("locale:system", app.t("language.system"), saved == null,
                    appLanguageNames[platform.deviceLocale()]))
                appLanguageNames.forEach { (locale, name) -> add(SettingsEntry.Choice("locale:$locale", name, saved == locale)) }
            }
            "navigation-cache" -> app.t("androidNavigationCache.title") to buildList<SettingsEntry> {
                navigationCacheLimits.forEach { limit ->
                    add(SettingsEntry.Choice("navigation-cache:$limit", cacheLimitLabel(limit),
                        platform.navigationCacheLimit == limit))
                }
            }
            "attachment-cache" -> app.t("androidAttachmentCache.title") to buildList<SettingsEntry> {
                attachmentCacheSizesMiB.forEach { sizeMiB ->
                    add(SettingsEntry.Choice("attachment-cache:$sizeMiB", attachmentCacheSizeLabel(sizeMiB),
                        platform.attachmentCacheSizeMiB == sizeMiB))
                }
            }
            "search-engine" -> app.t("search.engine") to searchEngines.map {
                SettingsEntry.Choice("engine:${it.key}", it.value, app.searchEngine == it.key)
            }
            else -> return notificationSettings(notificationOptions) { app.t(it) }
        }
        val groupTitle = app.t(if (overlay == "search-engine") "settings.scopeAccount" else "settings.scopeDevice")
        val description = when (overlay) {
            "navigation-cache" -> app.t("androidNavigationCache.description") + " " + app.t("android.navigationCache.reloadHint")
            "attachment-cache" -> app.t("androidAttachmentCache.description")
            else -> null
        }
        return AndroidScreen.SettingsDetail(title, buildList {
            add(SettingsGroup("", entries, description))
            if (overlay == "navigation-cache") add(SettingsGroup(app.t("android.navigationCache.clearDetail"),
                listOf(SettingsEntry.Action("clear-navigation-cache", app.t("android.navigationCache.clear"), UiIcon.Delete))))
        }, settingsId = overlay, scopeNote = groupTitle)
    }
}

/** 認証サーバーのアカウント設定（Web の `accountProfileUrl`）。issuer のパスは使わず、同じオリジンの `/settings/profile` を開く。 */
internal fun accountProfileUrl(issuer: String): String? = runCatching {
    val uri = java.net.URI(issuer.trim())
    val scheme = uri.scheme?.lowercase()?.takeIf { it == "https" || it == "http" } ?: return null
    val authority = uri.rawAuthority?.takeIf { it.isNotBlank() } ?: return null
    "$scheme://$authority/settings/profile"
}.getOrNull()?.let(::publicUrl)?.toString()

/** 本人のメニューの在席の行。押した行の操作を id に持たせる。 */
const val PRESENCE_SET_AWAY = "presence:away"
const val PRESENCE_SET_ACTIVE = "presence:active"

/**
 * 在席の行の ID。押した行が示していた操作（離席／アクティブ）と、行を描いたときの本人の設定の版を持つ。版は保存の
 * `base_rev` に送り、描いた後のほかの端末の変更を 409 で知る。
 */
fun presenceRowId(manualAway: Boolean, rev: Long?): String =
    (if (manualAway) PRESENCE_SET_ACTIVE else PRESENCE_SET_AWAY) + (rev?.let { "@$it" } ?: "")

/** 在席の行の ID から、操作（離席にするか）と描いたときの版を読む。在席の行でなければ null。 */
fun parsePresenceRowId(id: String): Pair<Boolean, Long?>? {
    val action = id.substringBefore('@')
    if (action != PRESENCE_SET_AWAY && action != PRESENCE_SET_ACTIVE) return null
    return (action == PRESENCE_SET_AWAY) to id.substringAfter('@', "").toLongOrNull()
}

/** タイムゾーンの「自動で設定する」と、手動の値の行。 */
const val TIME_ZONE_AUTOMATIC = "time-zone:automatic"
const val TIME_ZONE_CHOICE = "time-zone"
/** 本人のプロフィールを読めるまでのタイムゾーンの行（読み込み中・失敗）。 */
const val TIME_ZONE_STATE = "time-zone:state"
/** 本人のプロフィールの読み込みに失敗したときの、タイムゾーンの再試行。 */
const val TIME_ZONE_RETRY = "time-zone:retry"
