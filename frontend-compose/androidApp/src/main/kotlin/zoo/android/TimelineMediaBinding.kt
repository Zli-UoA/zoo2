package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import zoo.*
import zoo.android.ui.*

private data class MediaFrame(
    val selection: TimelineMediaSelection, val visible: Boolean, val keep: Boolean, val denied: Boolean,
) {
    fun requests() = setOfNotNull(selection.searchTarget?.takeIf { keep && visible && it.messageId != null })
}

private sealed interface MediaIntent {
    data object Dismiss : MediaIntent
    class Original(val item: TimelineMedia) : MediaIntent
    class Export(val item: TimelineMedia, val action: ImageExport) : MediaIntent
}

@Composable
internal fun MediaPreviewRoute(
    session: Session, state: ConnectedScreenState, env: Environment, channelDenied: Boolean,
    showFullCall: Boolean, channels: List<Row>, memberships: List<Row>, users: List<Row>,
) {
    state.mediaPreview?.let { selection ->
        val canKeep = remember(selection, channels, memberships, users, channelDenied) {
            !channelDenied && state.canKeepMediaPreview(selection)
        }
        val media = selection.selected
        val video = media.kind == TimelineMediaKind.Video
        val denied = video && media.attachmentId?.let { id ->
            val version = remember(session, selection) { session.attachmentLinks.accessVersion(id) }
            version != session.attachmentLinks.accessVersion(id)
        } == true
        val frame = MediaFrame(selection, env.visible, (env.visible || video) && !showFullCall && canKeep && !denied, denied)
        key(state, selection) {
            val store = rememberScreenStore<MediaFrame, MediaIntent, ChannelLinkTarget>(state, frame, MediaFrame::requests,
                { target ->
                    session.repo.linkedMessages.observe(target.channelId, requireNotNull(target.messageId)).collect {
                        currentCoroutineContext().ensureActive()
                        if (state.mediaPreview === selection) state.dismissUnavailableSearchPreview(selection, it)
                    }
                }) { current, intent ->
                if (state.mediaPreview !== current.selection) return@rememberScreenStore
                if (intent == MediaIntent.Dismiss || !current.keep || !state.canKeepMediaPreview(selection)) {
                    if (current.denied) state.dismissDeniedVideo(selection) else state.mediaPreview = null
                    return@rememberScreenStore
                }
                if (!current.visible) return@rememberScreenStore
                val item = when (intent) {
                    is MediaIntent.Original -> intent.item
                    is MediaIntent.Export -> intent.item
                    MediaIntent.Dismiss -> return@rememberScreenStore
                }
                if (item !in selection.items) return@rememberScreenStore
                fun permitted() = state.mediaPreview === selection && state.canKeepMediaPreview(selection) &&
                    item.attachmentId?.let(session.attachmentLinks::isDenied) != true
                if (!permitted()) return@rememberScreenStore
                if (intent is MediaIntent.Export) {
                    requestTimelineImageExport(session, state.attachments, item, intent.action, ::permitted)
                } else {
                    val id = item.attachmentId
                    if (id != null) session.attachmentLinks.download(
                        obj("id" to id, "file_name" to item.name), force = selection.searchTarget != null,
                        save = { url, name -> if (permitted()) state.attachments.downloadAttachment(url, name) },
                    ) else item.url?.let { url -> session.run { if (permitted()) state.attachments.open(url) } }
                }
            }
            if (!frame.keep) {
                SideEffect { store.dispatch(MediaIntent.Dismiss) }
            } else {
                val dismiss = { store.dispatch(MediaIntent.Dismiss) }
                val open = { item: TimelineMedia -> store.dispatch(MediaIntent.Original(item)) }
                if (video) {
                    TimelineVideoPreview(session, media, AndroidColors(env.dark), dismiss, visible = env.visible) { open(media) }
                } else {
                    CompositionLocalProvider(
                        LocalTimelineImage provides remember(session) { { image -> timelineImage(session, image) } },
                        LocalTimelineImageWithPreview provides remember(session) {
                            { image, onCached -> timelineImage(session, image, onCached = onCached) }
                        },
                        LocalTimelineImageRetry provides remember(session) { { image -> timelineImage(session, image, retry = true) } },
                        LocalAttachmentImageDenied provides remember(session) { session.attachmentLinks::isDenied },
                        LocalCachedTimelineImage provides remember(session) { { image -> cachedTimelineImage(session, image) } },
                        LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
                    ) {
                        TimelineImageViewer(selection, dismiss, open) { item, action -> store.dispatch(MediaIntent.Export(item, action)) }
                    }
                }
            }
        }
    }
    state.documentPreview?.let { source ->
        val id = (source as? DocumentSource.Signed)?.attachmentId
        val version = remember(state, source) { id?.let(session.attachmentLinks::accessVersion) }
        val revoked = channelDenied || id != null && version != session.attachmentLinks.accessVersion(id)
        if (revoked) {
            SideEffect { if (state.documentPreview === source) state.documentPreview = null }
            return
        }
        val active = env.visible && !showFullCall
        key(state, source) {
            if (source is DocumentSource.Decrypting) {
                DisposableEffect(source, active) {
                    if (!active) source.job?.cancel()
                    else if (source.job?.isCancelled == true && source.retry == null &&
                        state.documentPreview === source) source.restart?.invoke()
                    onDispose { if (state.documentPreview === source) source.job?.cancel() }
                }
            }
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }) {
                DocumentPreview(session, state.attachments, source, env.dark, active = active,
                    openExternally = { if (state.documentPreview === it) state.openPdfExternally(it) }) {
                    if (state.documentPreview === source) state.documentPreview = null
                }
            }
        }
    }
}
