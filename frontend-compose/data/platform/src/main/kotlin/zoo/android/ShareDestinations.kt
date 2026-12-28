package zoo.android

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.ChannelSection

fun Context.cachedShareDestinations(
    account: ShareAccount, locale: String, saved: CachedChannelList = AndroidChannelCache(this, account).channels(),
): List<ChannelSection> {
    // Without a live session we cannot assume administrator privileges.
    return channelSections(saved.channels, saved.users, saved.memberships, account.userId, locale, account.server,
        pins = saved.pins?.ids.orEmpty(), translate = localeText(locale), encryptedIds = saved.encryptedIds,
        eligible = { it.allowsPosting(account.userId, isAdmin = false) })
}
