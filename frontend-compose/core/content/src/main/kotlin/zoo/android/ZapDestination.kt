package zoo.android

import androidx.compose.runtime.*
import zoo.*

fun zapDestination(
    channel: Row, joined: Boolean, user: String, admin: Boolean, encrypted: Boolean,
): Boolean = !channel.isDmChannel() && channel.channelPolicy(user, admin, encrypted).run {
    allowsForwarding && canPost(joined)
}
