package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.ui.AdminPage
import zoo.mvi.*

/** AndroidPlatform と同じログインセッションで共有し、Activity や表示中の下書きは保持しない。 */
class SlackUpload : UploadState {
    override var running by mutableStateOf(false)
        private set
    override var completed by mutableIntStateOf(0)
        private set
    // 画面からの操作と ZIP 送信でエラーを共有し、次の操作の開始時にまとめて消す。
    override val error = mutableStateOf<String?>(null)
    private var failure by error

    override var current by mutableStateOf<Row?>(null)
        private set
    override var cancelling by mutableStateOf(false)
        private set
    private var transfer: Job? = null

    override fun cancel(app: Session, id: String) {
        val job = transfer ?: return
        if (current?.text("id") != id || cancelling || !app.canAdminister) return
        failure = null
        cancelling = true
        app.scope.launch {
            try {
                app.api.request("$slackImports/${id.encodeURLParameter()}", "DELETE")
                job.cancel()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, AdminPage.Slack)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
                completed++
            } finally {
                cancelling = false
            }
        }
    }

    override fun start(app: Session, send: suspend ((Row) -> Unit) -> Unit) {
        if (running || cancelling || !app.canAdminister) return
        running = true
        failure = null
        app.scope.launch {
            try {
                transfer = coroutineContext.job
                send { current = it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, AdminPage.Slack)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
            } finally {
                current = null
                transfer = null
                running = false
                completed++
            }
        }
    }
}
