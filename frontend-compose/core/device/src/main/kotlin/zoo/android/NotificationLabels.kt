package zoo.android

object DeliveryIds {
    const val Mentions = "mentions"
    const val Replies = "replies"
    const val Messages = "messages"
    const val ChannelMessages = "channel_messages"
    const val Reactions = "reactions"
}

fun notificationChannelLabelKey(id: String): String? = when (id) {
    "zoo.${DeliveryIds.Mentions}" -> "android.notificationChannel.mentions"
    "zoo.${DeliveryIds.Replies}" -> "android.notificationChannel.replies"
    "zoo.${DeliveryIds.Messages}" -> "android.notificationChannel.directMessages"
    "zoo.${DeliveryIds.ChannelMessages}" -> "android.notificationChannel.channelMessages"
    "zoo.${DeliveryIds.Reactions}" -> "android.notificationChannel.reactions"
    zoo.android.phone.INCOMING_CHANNEL -> "sip.status.incoming"
    zoo.android.phone.CALL_CHANNEL -> "androidPhone.nativeCalls"
    else -> null
}
