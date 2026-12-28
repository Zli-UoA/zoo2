package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import zoo.*

class UnreadVisit(latest: MutableState<String?> = mutableStateOf(null)) {
    var id by mutableStateOf<String?>(null)
    var pending by mutableStateOf(false)

    var latestRequest by latest
        private set

    // 「最新のメッセージへ」を押した後も URL には元の投稿 ID が残っている。
    fun liveFocus(path: String, linkedMessage: String?): Pair<String?, String?> {
        latestRequest?.let { return null to it }
        return linkedMessage to linkedMessage?.let { path.substringAfter('?') }
    }

    fun returnToLatest() {
        latestRequest = "latest:$id"
        id = null
    }

    fun showSharedDraft(zap: ZapPresentation) {
        zap.close()
        id = null
        pending = false
    }
}
