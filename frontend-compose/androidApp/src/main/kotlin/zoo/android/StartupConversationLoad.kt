package zoo.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import zoo.android.ui.AndroidScreen
import zoo.text

/** One in-flight restore, owned by the selected navigation visit and account snapshot. */
internal class StartupConversationLoad(
    private val visit: String,
    private val startup: StartupChannels,
    private val language: String,
    scope: CoroutineScope,
    channel: String,
    thread: String?,
    focus: String?,
    linkedThread: String?,
    translate: (String) -> String,
) {
    private val result = MutableStateFlow<AndroidScreen?>(null)
    private val job: Job = scope.launch(Dispatchers.IO) {
        val selected = startup.saved.selectedChannel(startup.folders.account, channel, language, translate)
            ?: return@launch
        val row = startup.saved.channels.firstOrNull { it.text("id") == channel } ?: return@launch
        val loaded = startup.cache.openConversation(
            row, selected.title, startup.saved.users, language, thread, focus, linkedThread, scope, translate,
        )
        ensureActive()
        result.value = loaded
    }

    fun forVisit(visit: String, startup: StartupChannels?, language: String): StateFlow<AndroidScreen?>? =
        result.takeIf { this.visit == visit && this.startup === startup && this.language == language }

    fun cancel() = job.cancel()
}
