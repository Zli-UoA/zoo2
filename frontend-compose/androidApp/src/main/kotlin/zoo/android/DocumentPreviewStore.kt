package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import zoo.mvi.ScreenStore
import zoo.mvi.Store

internal enum class PreviewAction { Retry, RetryDecryption, RenderFailed, Save, Share, OpenOriginal, Dismiss }
internal data class PreviewIntent(val attempt: Long, val action: PreviewAction)
internal data class PreviewFrame<T>(
    val visible: Boolean = false, val attempt: Long = 0, val content: T? = null, val failed: Boolean = false,
)

/**
 * 一つの文書・動画の表示期間。閉じた要求の結果を新しい訪問に渡さない。
 * PDF・HTML の読み終えた内容は隠れても保ち、動画だけは復帰ごとにアクセスを確認する。
 */
internal class DocumentPreviewStore<T : Any>(
    owner: CoroutineScope,
    private val revalidate: Boolean = false,
    private val load: suspend () -> T?,
    private val release: (T) -> Unit = {},
    private val perform: (PreviewAction) -> Unit,
) : Store<PreviewFrame<T>, PreviewIntent> {
    private val store = ScreenStore<PreviewFrame<T>, PreviewIntent, Long>(
        owner, PreviewFrame(),
        requests = { if (it.visible && it.content == null && !it.failed) setOf(it.attempt) else emptySet() },
        observe = ::read, act = ::act,
    )
    override val state = store.state
    private var closed = false

    fun visible(show: Boolean) {
        val old = state.value
        if (closed || show == old.visible) return
        val next = if (!show && revalidate) PreviewFrame<T>() else old
        store.display(next.copy(visible = show, attempt = old.attempt + 1))
        if (!show && revalidate) old.content?.let(release)
    }

    private suspend fun read(attempt: Long) {
        val content = try { load() }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { null }
        val before = state.value
        var adopted = false
        try {
            currentCoroutineContext().ensureActive()
            if (before.visible && before.attempt == attempt) {
                store.display(before.copy(content = content, failed = content == null))
                adopted = true
            }
        } finally {
            if (!adopted && content != null) release(content)
        }
    }

    private fun act(frame: PreviewFrame<T>, intent: PreviewIntent) {
        if (!frame.visible || frame.attempt != intent.attempt) return
        when (intent.action) {
            PreviewAction.Retry -> {
                frame.content?.let(release)
                store.display(PreviewFrame(true, frame.attempt + 1))
            }
            PreviewAction.RenderFailed -> store.display(frame.copy(failed = true))
            else -> perform(intent.action)
        }
    }

    override fun dispatch(intent: PreviewIntent) = store.dispatch(intent)
    override fun close() {
        if (closed) return
        closed = true
        store.close()
        state.value.content?.let(release)
    }
}

@Composable
internal fun <T : Any> rememberDocumentPreview(
    key: Any, active: Boolean, revalidate: Boolean = false, load: suspend () -> T?,
    release: (T) -> Unit = {}, perform: (PreviewAction) -> Unit,
): DocumentPreviewStore<T> {
    val owner = rememberCoroutineScope()
    val read by rememberUpdatedState(load)
    val act by rememberUpdatedState(perform)
    val visible by rememberUpdatedState(active)
    val store = remember(key) {
        DocumentPreviewStore<T>(owner, revalidate, { read() }, release) { if (visible) act(it) }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    SideEffect { store.visible(active) }
    return store
}
