package zoo.android

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import androidx.lifecycle.Lifecycle
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/** カメラの状態（Web の `e2ee.qr.camera.*` と同じ区別）。 */
internal enum class CameraState { STARTING, RUNNING, DENIED, NO_CAMERA, FAILED }

/**
 * 相手の画面の検証の QR をカメラで読み取る（#567）。読み取れたバイト列を `onCode` に渡す。`onCode` が `false` を
 * 返したら（今の検証の QR でない）、読み取りを続ける。画面を離れたらカメラを止める。
 */
@Composable
internal fun QrScanner(
    label: String,
    onCode: suspend (ByteArray) -> Boolean,
    onState: (CameraState) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current
    val life by lifecycle.lifecycle.currentStateAsState()
    val latestOnState by rememberUpdatedState(onState)
    var granted by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        granted = allowed
        if (!allowed) latestOnState(CameraState.DENIED)
    }
    var requested by remember { mutableStateOf(false) }
    val resumed = life.isAtLeast(Lifecycle.State.RESUMED)
    val hasPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    rememberScreenStore<Boolean, Nothing, Unit>(lifecycle, resumed && !requested && !granted,
        { if (it) setOf(Unit) else emptySet() }, {
            requested = true
            permission.launch(Manifest.permission.CAMERA)
        }) { _, _ -> }
    if (!resumed || !granted) return
    if (!hasPermission) {
        SideEffect { latestOnState(CameraState.DENIED) }
        return
    }
    val latestOnCode by rememberUpdatedState(onCode)
    val scope = rememberCoroutineScope()
    val executor = remember { Executors.newSingleThreadExecutor() }
    // 1 つずつ確かめる（確かめているあいだの映像は捨てる）。
    val checking = remember { AtomicBoolean(false) }
    // 画面から外したか（初期化が終わる前に外したら、あとから届いた初期化の通知でカメラを bind しない）と、bind した
    // provider（外すときに、初期化を待たずに unbind する）。どちらも main thread だけで読み書きする。
    val released = remember { AtomicBoolean(false) }
    var unbind by remember { mutableStateOf<(() -> Unit)?>(null) }
    DisposableEffect(Unit) { onDispose { executor.shutdown() } }
    AndroidView(
        factory = { viewContext ->
            val preview = PreviewView(viewContext)
            val future = ProcessCameraProvider.getInstance(viewContext)
            future.addListener({
                if (released.get()) return@addListener
                val provider = try { future.get() } catch (_: Exception) { latestOnState(CameraState.FAILED); return@addListener }
                if (!provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) && !provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)) {
                    latestOnState(CameraState.NO_CAMERA)
                    return@addListener
                }
                val selector = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA
                    else CameraSelector.DEFAULT_FRONT_CAMERA
                val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
                analysis.setAnalyzer(executor) { image ->
                    try {
                        if (released.get() || checking.get()) return@setAnalyzer
                        val plane = image.planes[0]
                        val buffer = plane.buffer
                        val bytes = ByteArray(buffer.remaining()).also { buffer.get(it) }
                        val code = decodeQr(bytes, image.width, image.height, plane.rowStride) ?: return@setAnalyzer
                        checking.set(true)
                        scope.launch {
                            var accepted = false
                            try { if (!released.get()) accepted = latestOnCode(code) }
                            finally {
                                code.fill(0)
                                if (!accepted) checking.set(false)
                            }
                        }
                    } catch (_: Exception) {
                        // 読み取れない映像は捨てて、次の映像を待つ。
                    } finally {
                        image.close()
                    }
                }
                val previewUse = Preview.Builder().build().also { it.surfaceProvider = preview.surfaceProvider }
                try {
                    provider.bindToLifecycle(lifecycle, selector, previewUse, analysis)
                    unbind = { analysis.clearAnalyzer(); provider.unbind(previewUse, analysis) }
                    latestOnState(CameraState.RUNNING)
                } catch (_: Exception) {
                    latestOnState(CameraState.FAILED)
                }
            }, ContextCompat.getMainExecutor(viewContext))
            preview
        },
        onRelease = {
            released.set(true)
            // 初期化の完了を待たない（UI thread を止めないため）。bind 済みのときだけ外す。
            try { unbind?.invoke() } catch (_: Exception) { }
            unbind = null
        },
        modifier = modifier.fillMaxWidth().aspectRatio(1f).semantics { contentDescription = label },
    )
}
