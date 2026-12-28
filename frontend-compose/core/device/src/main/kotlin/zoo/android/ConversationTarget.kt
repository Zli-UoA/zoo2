package zoo.android

data class ConversationTarget(val binding: String, val channel: String) {
    val id = "conversation:$binding:$channel"
    fun navigation() = NavigationHistory("/channels/$channel", conversation = channel)
    companion object
}

interface DirectShareAccess {
    fun identity(): PushIdentity
    fun canShare(target: ConversationTarget): Boolean
}
