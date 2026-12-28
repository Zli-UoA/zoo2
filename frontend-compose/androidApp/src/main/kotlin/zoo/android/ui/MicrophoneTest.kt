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
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import zoo.android.phone.MicrophoneIntent
import zoo.android.phone.MicrophoneStore

private fun microphonePeaks(context: android.content.Context) = flow {
    check(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
    val rate = 48_000
    val channel = AudioFormat.CHANNEL_IN_MONO
    val pcm = AudioFormat.ENCODING_PCM_16BIT
    val buffer = ShortArray(rate / 10)
    val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate, channel, pcm,
        maxOf(buffer.size * 2, AudioRecord.getMinBufferSize(rate, channel, pcm)))
    try {
        recorder.startRecording()
        while (currentCoroutineContext().isActive) {
            val count = recorder.read(buffer, 0, buffer.size)
            check(count > 0)
            var peak = 0
            for (index in 0 until count) peak = maxOf(peak, abs(buffer[index].toInt()))
            emit(peak / 32768f)
        }
    } finally { recorder.release() }
}.flowOn(Dispatchers.IO)

@Composable
internal fun MicrophoneTest(colors: AndroidColors, prepare: suspend () -> Unit) =
    MicrophoneTest(colors, prepare, visible = true)

@Composable
internal fun MicrophoneTest(colors: AndroidColors, prepare: suspend () -> Unit, visible: Boolean) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val request by rememberUpdatedState(prepare)
    val store = remember(owner, context) {
        MicrophoneStore(scope, {
            check(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
            request()
            check(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
        }) { microphonePeaks(context) }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    DisposableEffect(store, visible) {
        val observer = LifecycleEventObserver { _, _ ->
            store.dispatch(MicrophoneIntent.Visible(visible && owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)))
        }
        owner.lifecycle.addObserver(observer)
        store.dispatch(MicrophoneIntent.Visible(visible && owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)))
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    val state by key(store) { store.state.collectAsState() }
    val revision = state.revision
    val testing = state.testing
    val failed = state.failed
    val title = if (testing) androidLabel("call.stopMic", "テストを終了") else androidLabel("call.checkMic", "マイクをテスト")
    val detail = if (failed) androidLabel("call.micTestError", "マイクの権限と端末の設定を確認してください")
        else androidLabel("call.micLevel", "マイクの入力レベル")
    Box(Modifier.fillMaxWidth().settingsSegment(colors)) {
        LabeledRow(title, detail, colors, Modifier.heightIn(min = SettingsDesign.rowHeight).clickable(role = Role.Button) {
            store.dispatch(MicrophoneIntent.Toggle(revision))
        })
        if (testing) LinearProgressIndicator(progress = { state.level }, modifier = Modifier.align(Alignment.BottomCenter))
    }
}
