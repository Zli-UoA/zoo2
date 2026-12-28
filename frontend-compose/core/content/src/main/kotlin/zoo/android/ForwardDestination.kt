package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

fun forwardChannelAvailable(channel: Row, knownEncrypted: Boolean): Boolean =
    channel.channelPolicy(knownEncrypted = knownEncrypted).allowsForwarding

fun forwardDestination(channel: Row, encrypted: Set<String>, userId: String, isAdmin: Boolean): Boolean =
    channel.channelPolicy(userId, isAdmin, channel.text("id") in encrypted).run {
        allowsForwarding && !archived && allowsPosting
    }

fun Session.forwardDestination(channel: Row, encrypted: Set<String>) =
    forwardDestination(channel, encrypted, config.userId, canAdminister)
