package zoo.android.ui

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlin.math.abs
import kotlinx.coroutines.*

/** Read only local peaks. The effect is removed on navigation, logout or receiving a call. */
@Composable
internal fun MicrophoneTest(colors: AndroidColors, prepare: suspend () -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    var testing by remember { mutableStateOf(false) }
    var level by remember { mutableFloatStateOf(0f) }
    var failed by remember { mutableStateOf(false) }
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) testing = false
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(testing) {
        if (!testing) return@LaunchedEffect
        try {
            prepare()
            check(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
            withTimeoutOrNull(30_000) {
                withContext(Dispatchers.IO) {
                    check(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
                    val rate = 48_000
                    val channel = AudioFormat.CHANNEL_IN_MONO
                    val pcm = AudioFormat.ENCODING_PCM_16BIT
                    val buffer = ShortArray(rate / 10)
                    val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate, channel, pcm,
                        maxOf(buffer.size * 2, AudioRecord.getMinBufferSize(rate, channel, pcm)))
                    try {
                        recorder.startRecording()
                        while (isActive) {
                            val count = recorder.read(buffer, 0, buffer.size)
                            check(count > 0)
                            var peak = 0
                            for (index in 0 until count) peak = maxOf(peak, abs(buffer[index].toInt()))
                            level = peak / 32768f
                        }
                    } finally { recorder.release() }
                }
            }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { failed = true }
        testing = false
    }
    val title = if (testing) androidLabel("call.stopMic", "テストを終了") else androidLabel("call.checkMic", "マイクをテスト")
    val detail = if (failed) androidLabel("call.micTestError", "マイクの権限と端末の設定を確認してください")
        else androidLabel("call.micLevel", "マイクの入力レベル")
    Box(Modifier.fillMaxWidth().settingsSegment(colors)) {
        LabeledRow(title, detail, colors, Modifier.heightIn(min = SettingsDesign.rowHeight).clickable(role = Role.Button) {
            level = 0f
            failed = false
            testing = !testing
        })
        if (testing) LinearProgressIndicator(progress = { level }, modifier = Modifier.align(Alignment.BottomCenter))
    }
}
