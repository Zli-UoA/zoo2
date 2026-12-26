package zoo.android

import androidx.compose.runtime.MutableState
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import zoo.ZooApi

/** 再接続はセッションごとに一度だけ処理する。no-store の一覧は応答時の画面だけに渡す。 */
internal class ThemeTopicRegistry(
    private val scope: CoroutineScope,
    private val api: ZooApi,
    private val folders: AccountFolders,
    private val reconnects: StateFlow<Long>,
) {
    private val windows = mutableSetOf<MutableState<TopicRegistry?>>()
    private var refresh: Job? = null

    suspend fun observe(transient: MutableState<TopicRegistry?>) {
        windows.add(transient)
        if (windows.size == 1) {
            refresh = scope.launch {
                reconnects.collectLatest {
                    folders.registry.refresh(api) { display ->
                        windows.forEach { it.value = display }
                    }
                }
            }
        }
        try {
            awaitCancellation()
        } finally {
            windows.remove(transient)
            if (windows.isEmpty()) {
                refresh?.cancel()
                refresh = null
            }
        }
    }
}
