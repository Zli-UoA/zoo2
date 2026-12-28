package zoo.android

import io.ktor.client.HttpClient
import kotlinx.coroutines.CoroutineScope
import zoo.*
import zoo.android.ui.translatedTimelineMediaName

val AndroidPlatform.writer get() = inputWriter as TestInputWriter

fun draftSession(
    platform: AndroidPlatform, config: Config, http: HttpClient, scope: CoroutineScope,
    headers: suspend () -> Map<String, String>,
): Session {
    platform.writer.context = kotlin.coroutines.EmptyCoroutineContext
    val history = mutableMapOf<String, String>()
    val transport = object : Platform by platform {
        override suspend fun headers() = headers()
        override suspend fun readEncryptionHistory(key: String): String? = history[key]
        override suspend fun writeEncryptionHistory(key: String, value: String) { history[key] = value }
    }
    return Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
}

fun testPendingEntries(session: Session, platform: ScreenPlatform): PendingEntryMapper {
    val mapper = TimelineEntryMapper(session.config.apiBaseUrl, session.config.userId, platform::time, platform::day,
        mediaName = { kind -> translatedTimelineMediaName(kind) { session.t(it) } })
    return PendingEntryMapper { row, users, files, allowPreview ->
        mapper.entry(row, users, files, allowPreview = allowPreview, unknownAuthor = session.t("sync.user"))
    }
}
