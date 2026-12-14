package zoo.android.phone

import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView

/**
 * 通話エンジンの WebView を通話画面に埋め込む（docs/calls.md「ビデオと画面共有」）。映像タイルは WebView の中で描く。
 * WebView は通話の間ずっと同じもので（音声もそこで動く）、画面を離れても閉じない。別の画面へ移すときは
 * 前の親から外してから付ける。
 */
@Composable
internal fun CallVideoSurface(view: View, modifier: Modifier = Modifier.fillMaxSize()) {
    AndroidView(
        factory = { context -> FrameLayout(context) },
        modifier = modifier,
        update = { frame -> attach(frame, view) },
        onReset = { frame -> frame.removeAllViews() },
        onRelease = { frame -> frame.removeAllViews() },
    )
}

private fun attach(frame: FrameLayout, view: View) {
    if (view.parent === frame) return
    (view.parent as? ViewGroup)?.removeView(view)
    frame.removeAllViews()
    frame.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
}
