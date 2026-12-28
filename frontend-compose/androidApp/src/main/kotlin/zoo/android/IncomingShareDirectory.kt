package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import zoo.*
import zoo.android.ui.ChannelSection
import zoo.mvi.ScreenStore

/** 外部共有、転送、ZAP の各画面で、同じ同期済みの行から用途に合う宛先を組み立てる。 */
internal enum class SharePurpose { Incoming, Forward, Zap }

internal class ShareTargets(
    val sections: List<ChannelSection> = emptyList(),
    val channels: List<Pair<String, String>> = emptyList(),
)

internal class ShareDirectoryRead(val prepare: suspend () -> ShareTargets)
internal class ShareDirectoryFrame(val read: ShareDirectoryRead? = null, val targets: ShareTargets? = null)

internal class ShareDirectory(owner: CoroutineScope) : AutoCloseable {
    private val store = ScreenStore<ShareDirectoryFrame, Nothing, ShareDirectoryRead>(
        owner, ShareDirectoryFrame(), { setOfNotNull(it.read) }, ::prepare, { _, _ -> },
    )
    val state = store.state

    fun display(read: ShareDirectoryRead?) {
        if (read !== state.value.read) store.display(ShareDirectoryFrame(read, state.value.targets))
    }

    private suspend fun prepare(read: ShareDirectoryRead) {
        val next = read.prepare()
        currentCoroutineContext().ensureActive()
        if (state.value.read === read) store.display(ShareDirectoryFrame(read, next))
    }

    override fun close() = store.close()
}

@Composable
internal fun rememberShareTargets(
    session: Session, purpose: SharePurpose, visible: Boolean, channels: List<Row>, members: List<Row>,
    encrypted: Set<String>, users: Map<String, Row> = emptyMap(), pins: List<String> = emptyList(),
): ShareTargets? {
    val config = session.config
    val me = config.userId
    val locale = session.env.locale
    val admin = session.canAdminister
    val denied = if (visible) session.repo.channelsWithoutAccess.collectChannelState().value else emptySet()
    val owner = rememberCoroutineScope()
    val directory = remember(session, purpose) { ShareDirectory(owner) }
    val request = remember(directory, channels, members, encrypted, users, pins, locale, admin, denied) {
        ShareDirectoryRead {
            withContext(Dispatchers.Default) {
                if (purpose == SharePurpose.Zap) {
                    val joined = members.filter { it.text("user_id") == me }.mapTo(mutableSetOf()) { it.text("channel_id") }
                    ShareTargets(channels = channels.filter {
                        val id = it.text("id")
                        id !in denied && zapDestination(it, id in joined, me, admin, id in encrypted)
                    }.map { it.text("id") to it.text("channel_name") }.sortedBy { it.second })
                } else {
                    ShareTargets(sections = channelSections(channels, users, members, me, locale, config.apiBaseUrl, pins,
                        translate = { session.t(it) }, encryptedIds = encrypted, eligible = {
                            it.text("id") !in denied && if (purpose == SharePurpose.Forward) {
                                forwardDestination(it, encrypted, me, admin)
                            } else it.allowsPosting(me, admin)
                        }))
                }
            }
        }
    }
    DisposableEffect(directory) { onDispose { directory.close() } }
    SideEffect { directory.display(request.takeIf { visible }) }
    val frame by directory.state.collectChannelState()
    return frame.targets.takeIf { visible }
}
