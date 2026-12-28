package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

interface ChannelRows : ListProjection<List<ChannelSection>> {
    val topics: List<ThemeTopic>
    fun matchesDirectory(repo: SessionRepository): Boolean
}

/** 復元時にすでに描いた一覧を、その窓の最初の変換が終わるまで引き継ぐ。 */
class StartupChannelRows(
    private val account: ShareAccount, saved: CachedChannelList, private val locale: String, private val sections: List<ChannelSection>,
    override val topics: List<ThemeTopic>,
) : ChannelRows {
    private val channels = saved.channels
    private val members = saved.memberships
    override fun matchesDirectory(repo: SessionRepository) = channels === repo.directory.value.channels &&
        members === repo.directory.value.members && repo.channelsWithoutAccess.value.isEmpty()
    override fun prepare() = sections
    fun initial(currentLocale: String, current: ShareAccount) = if (locale == currentLocale && account == current) PreparedList(this, sections) else null
}
