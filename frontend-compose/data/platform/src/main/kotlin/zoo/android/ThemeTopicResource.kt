package zoo.android

import android.content.Context
import kotlinx.serialization.json.*
import zoo.android.ui.ThemeTopicFolderState
import zoo.android.ui.themeTopicFolderPreferenceKey

/** アカウントを画面へ公開する前に IO 上で開き、接続後もこのまま引き継ぐ。 */
class AccountFolders(context: Context, override val account: ShareAccount) : FolderState {
    override var startupList: StartupChannelRows? = null
    override val store = AccountReadStore.process.open(context, account)
    override val registry = store.entry(ThemeTopics, Unit)
    fun beginLogout() = store.beginLogout()
    fun stopWrites() = store.stopWrites()
    fun expire() = AccountReadStore.process.logout(store, erase = false)
    fun logout() = AccountReadStore.process.logout(store)
    override val topics get() = registry.value?.topics.orEmpty()
    override val expansion = ThemeTopicFolderState(
        context.getSharedPreferences("preferences", 0),
        themeTopicFolderPreferenceKey(account.server, account.userId),
    )
}
