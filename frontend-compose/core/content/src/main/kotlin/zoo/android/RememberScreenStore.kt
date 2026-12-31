package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import zoo.mvi.ScreenStore

/** 取得は構成を確定してから開始する。画面の差し替えで購読を閉じ、送信中の処理はセッションに残す。 */
@Composable
fun <S, A, R : Any> rememberScreenStore(
    key: Any, state: S, requests: (S) -> Set<R>, observe: suspend (R) -> Unit, act: (S, A) -> Unit,
): ScreenStore<S, A, R> {
    val owner = rememberCoroutineScope()
    val read by rememberUpdatedState(observe)
    val dispatch by rememberUpdatedState(act)
    val store = remember(key) {
        ScreenStore<S, A, R>(owner, state, requests, { read(it) }) { current, intent -> dispatch(current, intent) }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    SideEffect { store.display(state) }
    return store
}
