package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

interface ChannelRows : ListProjection<List<ChannelSection>> {
    fun stillAccessible(repo: SessionRepository): Boolean
}

/** 復元時にすでに描いた一覧を、その窓の最初の変換が終わるまで引き継ぐ。 */
class StartupChannelRows(
    saved: CachedChannelList, private val locale: String, private val sections: List<ChannelSection>,
) : ChannelRows {
    private val channels = saved.channels
    private val members = saved.memberships
    override fun stillAccessible(repo: SessionRepository) = channels === repo.channels.displayRows.value &&
        members === repo.members.displayRows.value && repo.channelsWithoutAccess.value.isEmpty()
    override fun prepare() = sections
    fun initial(currentLocale: String, repo: SessionRepository) = if (locale == currentLocale && stillAccessible(repo)) PreparedList(this, sections) else null
}
