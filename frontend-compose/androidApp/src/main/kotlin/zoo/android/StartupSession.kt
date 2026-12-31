package zoo.android

import io.ktor.client.HttpClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.*

/** サーバー確認済みの行とは区別したまま、最初の Shape の表示にも同じ一覧を渡す。 */
internal fun StartupChannels.repository(config: Config, platform: Platform, http: HttpClient, scope: CoroutineScope): SessionRepository {
    require(folders.account == ShareAccount(config.apiBaseUrl, config.userId))
    return Repository(config, platform, http, scope, initialChannels = saved.channels,
        initialUsers = saved.users.values.toList(), initialMembers = saved.memberships,
        restoreChannelAccess = { granted, rooms, users ->
            withContext(Dispatchers.IO) { cache.confirm(granted, rooms, users) }
        })
}
