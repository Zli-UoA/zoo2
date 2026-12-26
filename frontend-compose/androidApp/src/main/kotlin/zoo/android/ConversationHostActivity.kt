package zoo.android

import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** File pickers and their results belong to the window that launched them. */
abstract class ConversationHostActivity : ComponentActivity() {
    private val recentPhotos by lazy { RecentPhotos(this) }
    private var photoPermissionResult: CompletableDeferred<Unit>? = null
    private val photoPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        photoPermissionResult?.complete(Unit)
        photoPermissionResult = null
    }

    protected suspend fun requestRecentPhotos() {
        if (photoPermissionResult != null || recentPhotos.permissions().isEmpty()) return
        val result = CompletableDeferred<Unit>()
        photoPermissionResult = result
        try {
            photoPermissions.launch(recentPhotos.permissions())
            result.await()
        } finally {
            if (photoPermissionResult === result) photoPermissionResult = null
        }
    }

    private var saveResult: CompletableDeferred<Uri?>? = null
    private val savePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        saveResult?.complete(it.data?.data.takeIf { _ -> it.resultCode == RESULT_OK })
        saveResult = null
    }
    protected suspend fun saveFile(bytes: ByteArray, name: String, type: String) {
        check(saveResult == null)
        val answer = CompletableDeferred<Uri?>()
        saveResult = answer
        val destination = try {
            savePicker.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(type.ifBlank { "application/octet-stream" }).putExtra(Intent.EXTRA_TITLE, name))
            answer.await()
        } finally { if (saveResult === answer) saveResult = null }
        if (destination != null) withContext(Dispatchers.IO) {
            checkNotNull(contentResolver.openOutputStream(destination, "wt")).use { it.write(bytes) }
        }
    }

    private var fileResult: CompletableDeferred<List<Uri>>? = null
    private val picker =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) {
            fileResult?.complete(it)
            fileResult = null
        }

    private val photoPicker =
        registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10)) {
            fileResult?.complete(it)
            fileResult = null
        }

    protected suspend fun chooseFiles(photos: Boolean): List<Uri> {
        check(fileResult == null) { "ファイル選択中です" }
        val result = CompletableDeferred<List<Uri>>()
        fileResult = result
        return try {
            if (photos) photoPicker.launch(
                androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
            ) else picker.launch(arrayOf("*/*"))
            result.await()
        } finally {
            if (fileResult === result) fileResult = null
        }
    }

    protected fun cancelFileRequests() {
        photoPermissionResult?.cancel()
        saveResult?.cancel()
        fileResult?.cancel()
    }
}
