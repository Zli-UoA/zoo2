package zoo.android

import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Android can deliver a result after its caller has been cancelled. Keep that slot until delivery. */
internal class WindowRequest<T> {
    private var pending: CompletableDeferred<T>? = null
    val busy get() = pending != null

    suspend fun await(launch: () -> Unit): T {
        check(!busy) { "ファイル選択中です" }
        val answer = CompletableDeferred<T>()
        pending = answer
        try {
            launch()
        } catch (failure: Throwable) {
            if (pending === answer) pending = null
            throw failure
        }
        return try { answer.await() } finally { answer.cancel() }
    }

    fun complete(value: T) {
        val answer = pending
        pending = null
        answer?.complete(value)
    }

    fun cancel() { pending?.cancel() }
}

/** File pickers and their results belong to the window that launched them. */
abstract class ConversationHostActivity : ComponentActivity() {
    /** タップ・キー・スクロールの始まり。在席の最終操作に数える（ほかのアプリでの操作や通知の受信は数えない）。 */
    override fun onUserInteraction() {
        super.onUserInteraction()
        (application as ZooApplication).sessions.userInteraction()
    }

    private val recentPhotos by lazy { RecentPhotos(this) }
    private val photoPermissionResult = WindowRequest<Unit>()
    private val photoPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        photoPermissionResult.complete(Unit)
    }

    protected suspend fun requestRecentPhotos() = withContext(Dispatchers.Main.immediate) {
        if (photoPermissionResult.busy) return@withContext
        val permissions = recentPhotos.permissions()
        if (permissions.isNotEmpty()) photoPermissionResult.await { photoPermissions.launch(permissions) }
    }

    private val saveResult = WindowRequest<Uri?>()
    private val savePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        saveResult.complete(it.data?.data.takeIf { _ -> it.resultCode == RESULT_OK })
    }

    protected suspend fun saveFile(bytes: ByteArray, name: String, type: String) {
        val destination = withContext(Dispatchers.Main.immediate) {
            saveResult.await {
                savePicker.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(type.ifBlank { "application/octet-stream" }).putExtra(Intent.EXTRA_TITLE, name))
            }
        }
        if (destination != null) withContext(Dispatchers.IO) {
            checkNotNull(contentResolver.openOutputStream(destination, "wt")).use { it.write(bytes) }
        }
    }

    private val fileResult = WindowRequest<List<Uri>>()
    private val picker = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments(), fileResult::complete)
    private val photoPicker =
        registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10), fileResult::complete)

    protected suspend fun chooseFiles(photos: Boolean): List<Uri> = withContext(Dispatchers.Main.immediate) {
        fileResult.await {
            if (photos) photoPicker.launch(
                androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
            ) else picker.launch(arrayOf("*/*"))
        }
    }

    protected fun cancelFileRequests() {
        photoPermissionResult.cancel()
        saveResult.cancel()
        fileResult.cancel()
    }
}
