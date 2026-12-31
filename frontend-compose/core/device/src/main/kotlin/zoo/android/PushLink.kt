package zoo.android

const val pushOpenAction = "zoo.push.OPEN"
fun pushDestination(path: String?): String? {
    if (path == null) return null
    val uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
    return path.takeIf { Regex("/channels/$uuid\\?message=$uuid").matches(it) }
}
