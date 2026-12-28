package zoo.android.ui

/** 06 は利用者向けの項目ができるまで省く。親は一意なので予測中も履歴を変更せず復元できる。 */
enum class AdminPage(val id: String, val label: String) {
    Roles("admin-roles", "settings.roles"),
    Defaults("admin-defaults", "defaultChannels.title"),
    Topics("admin-topics", "themeTopics.title"),
    Timeline("admin-timeline", "home.channelRule"),
    Posting("admin-posting", "appPostingSettings.title"),
    Apps("admin-apps", "appConsole.install.approval"),
    SharedSip("admin-shared-sip", "settings.sharedSip"),
    Slack("admin-slack-import", "slackImport.tab"),
    Integrations("admin-integrations", "integrationStatus.title");

    fun title(t: (String) -> String) = if (this == Apps) "App · " + t(label) else t(label)

    companion object {
        fun find(id: String?) = entries.find { it.id == id }
    }
}

fun settingsParent(id: String?): String? = when (id) {
    "channel-info", "channel-notification-settings" -> "channel-settings"
    "public-profile" -> "account"
    "notification-keywords" -> "notifications"
    "theme", "language", "navigation-tabs", "search-engine" -> "display"
    "call-audio", "sip" -> "call"
    "navigation-cache", "attachment-cache", "app-update" -> "device"
    else -> AdminPage.find(id)?.let { "admin" }
}

fun settingsIndex(admin: Boolean, encryption: Boolean, hidden: SettingsGroup, t: (String) -> String): List<SettingsGroup> {
    fun link(id: String, key: String, icon: UiIcon, vararg summary: String) =
        SettingsEntry.Destination(id, t(key), summary.joinToString(" · ") { t(it) }, icon)
    return buildList {
        add(SettingsGroup(t("settings.personal"), buildList {
            add(link("account", "settings.account", UiIcon.Person, "activitypubSettings.editProfile", "auth.logout"))
            add(link("display", "settings.display", UiIcon.Display, "theme.title", "language.title", "androidTabs.title"))
            add(link("notifications", "notifications.title", UiIcon.Bell, "notifications.keywordsTitle", "android.settings.appNotifications"))
            add(link("call", "call.settingsTab", UiIcon.Phone, "call.audioProcessingTitle", "sip.title"))
            if (encryption) add(link("encryption", "settings.security", UiIcon.Lock, "e2ee.title"))
        }))
        add(SettingsGroup(t("settings.services"), listOf(
            link("device", "settings.device", UiIcon.Smartphone, "androidAttachmentCache.title", "androidUpdate.title"),
            link("labs", "labs.tab", UiIcon.Science, "labs.features.messageTranslation.name"),
        )))
        if (hidden.entries.isNotEmpty()) add(hidden)
        if (admin) add(SettingsGroup(t("settings.scopeWorkspace"), listOf(
            link("admin", "settings.administration", UiIcon.Groups, "settings.roles", "integrationStatus.title"),
        )))
    }
}

fun adminIndex(t: (String) -> String) = AndroidScreen.SettingsDetail(
    t("settings.administration"), listOf(SettingsGroup(t("settings.scopeWorkspace"), AdminPage.entries
        .map { SettingsEntry.Destination(it.id, it.title(t)) })), settingsId = "admin",
)

fun notificationSettings(options: List<SettingsEntry>, t: (String) -> String) = AndroidScreen.SettingsDetail(
    t("notifications.title"), listOf(
        SettingsGroup(t("settings.scopeAccount"), listOf(
            SettingsEntry.Destination("notification-keywords", t("notifications.keywordsTitle"), categoryIcon = UiIcon.Search),
        )),
        SettingsGroup(t("settings.scopeDevice"), options, t("notifications.settingsHint")),
    ), settingsId = "notifications",
)

fun notificationKeywordSettings(state: KeywordSettings, t: (String) -> String) = AndroidScreen.SettingsDetail(
    t("notifications.keywordsTitle"), emptyList(), settingsId = "notification-keywords", keywords = state,
)
