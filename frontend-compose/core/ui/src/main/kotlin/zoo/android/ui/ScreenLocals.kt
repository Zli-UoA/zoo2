package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.getValue
import androidx.compose.ui.MotionDurationScale

// 本画面の保存状態を消費せず、直前の会話の表示位置だけを戻るプレビューに渡す。
data class ConversationPosition(val route: String, val anchor: String, val offset: Int)
fun AndroidScreen.previewPositionKey(): String = when (this) {
    is AndroidScreen.Thread -> "${routeKey()}:$visitId"
    else -> routeKey()
}

class ConversationPreview {
    var position: ConversationPosition? = null
    var header: ConversationHeaderPosition? = null
}
data class ConversationHeaderPosition(val route: String, val height: Int, val visible: Boolean)
val LocalConversationPreview = staticCompositionLocalOf<ConversationPreview?> { null }
val LocalPreviewPosition = staticCompositionLocalOf<ConversationPosition?> { null }
val LocalPreviewHeader = staticCompositionLocalOf<ConversationHeaderPosition?> { null }

// 遷移の開始と終了で変わる。入力や既読判定など、状態を読む箇所だけを再構成する。
val LocalPageInteractive = compositionLocalOf { true }
val LocalPageActive = compositionLocalOf { true }

// 復元中や Dialog 内でも端末の設定に従う。予測型の戻る操作・ドラッグ自体は無効にしない。
val LocalReducedMotion = staticCompositionLocalOf { false }

// 最初の描画には端末の値を使い、表示中の変更は Compose が監視する同じ倍率から受け取る。
@Composable
fun windowReducedMotion(): Boolean {
    val reduced by produceState(!android.animation.ValueAnimator.areAnimatorsEnabled()) {
        val scale = coroutineContext[MotionDurationScale] ?: return@produceState
        // 初回の読み出しで Compose は内部状態を初期化する。読み取り専用の snapshotFlow の外で行う。
        value = scale.scaleFactor == 0f
        snapshotFlow { scale.scaleFactor == 0f }.collect { value = it }
    }
    return reduced
}

val LocalConversationWindow = staticCompositionLocalOf { false }
val LocalChannelListState = staticCompositionLocalOf<LazyListState?> { null }
val LocalCollapsedChannelSections = staticCompositionLocalOf<MutableState<ArrayList<String>>?> { null }
val LocalCollapsedThreadChannelSections = staticCompositionLocalOf<MutableState<ArrayList<String>>?> { null }
val LocalThemeTopicFolderState = staticCompositionLocalOf<ThemeTopicFolderState?> { null }
/** 一覧を単独で表示するときと、会話の横に並べるときで共有する。 */
val LocalChannelListFilter = staticCompositionLocalOf<MutableState<ChannelListFilter>?> { null }
