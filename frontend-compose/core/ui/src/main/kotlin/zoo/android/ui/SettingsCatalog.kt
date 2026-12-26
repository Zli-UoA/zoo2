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
    "public-profile" -> "account"
    "theme", "language", "navigation-tabs", "search-engine" -> "display"
    "call-audio", "sip" -> "call"
    "navigation-cache", "attachment-cache", "app-update" -> "device"
    else -> AdminPage.find(id)?.let { "admin" }
}

fun settingsIndex(admin: Boolean, encryption: Boolean, hidden: SettingsGroup, t: (String) -> String): List<SettingsGroup> {
    fun link(id: String, key: String) = SettingsEntry.Destination(id, t(key))
    return buildList {
        add(SettingsGroup(t("settings.personal"), buildList {
            add(link("account", "settings.account"))
            add(link("display", "settings.display"))
            add(link("notifications", "notifications.title"))
            add(link("call", "call.settingsTab"))
            if (encryption) add(link("encryption", "settings.security"))
        }))
        add(SettingsGroup(t("settings.services"), listOf(link("device", "settings.device"), link("labs", "labs.tab"))))
        if (hidden.entries.isNotEmpty()) add(hidden)
        if (admin) add(SettingsGroup(t("settings.scopeWorkspace"), listOf(link("admin", "settings.administration"))))
    }
}

fun adminIndex(homeVisible: Boolean, t: (String) -> String) = AndroidScreen.SettingsDetail(
    t("settings.administration"), listOf(SettingsGroup(t("settings.scopeWorkspace"), AdminPage.entries
        .filter { homeVisible || it != AdminPage.Timeline }
        .map { SettingsEntry.Destination(it.id, it.title(t)) })), settingsId = "admin",
)
