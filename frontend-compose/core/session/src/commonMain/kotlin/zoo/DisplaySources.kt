package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * 継続して更新される読み取りの一時点。未着は null、確認済みの空は値として扱う。
 * 所有者は同じアカウントと宛先でだけインスタンスを共有し、接続を替えた時点で current を外す。
 */
class DisplaySources<T : Any>(
    val saved: T? = null,
    val current: T? = null,
    val denied: Boolean = false,
    /** 一時的な取得失敗。未着とも、明示的な空や失効とも区別する。 */
    val failed: Boolean = false,
    val valid: () -> Boolean = { true },
) {
    fun <U : Any, V : Any> and(other: DisplaySources<U>, join: (T, U) -> V): DisplaySources<V> =
        DisplaySources(
            if (saved != null && other.saved != null) join(saved, other.saved) else null,
            if (current != null && other.current != null) join(current, other.current) else null,
            denied || other.denied,
            failed || other.failed,
            { valid() && other.valid() },
        )

    fun <U : Any> map(project: (T) -> U): DisplaySources<U> =
        DisplaySources(saved?.let(project), current?.let(project), denied, failed, valid)

    /** 取得済みの画面を一部だけ差し替えない。取り直しや一時障害でも前の確定結果を保つ。 */
    fun select(previous: DisplayFrame<T>?): DisplayFrame<T>? = when {
        !valid() -> previous
        denied -> null
        current != null -> DisplayFrame(current, DisplayOrigin.Current)
        previous?.origin == DisplayOrigin.Current -> previous
        saved != null -> DisplayFrame(saved, DisplayOrigin.Saved)
        else -> previous
    }
}

class DisplayFrame<T : Any>(val value: T, val origin: DisplayOrigin)

/**
 * 先に更新が終わった読み取りでも、同じ画面のほかの必須項目が揃うまで前回値を渡せるようにする。
 * 一つ前の接続の確定値を次の接続では控えとして扱う。削除は両方に反映する。
 */
class DisplayHistory<T : Any>(initial: T?) {
    private var state by mutableStateOf(DisplaySources(initial))
    private var confirmedAt by mutableStateOf<Int?>(null)
    val value get() = state.current ?: state.saved

    fun sources(connection: Int, failed: Boolean = false): DisplaySources<T> {
        val snapshot = state
        val active = confirmedAt == null || confirmedAt == connection
        return DisplaySources(
            saved = if (active) snapshot.saved else value,
            current = snapshot.current.takeIf { active },
            denied = snapshot.denied,
            failed = failed,
            valid = { state === snapshot },
        )
    }

    fun restore(saved: T) {
        if (value == null && !state.denied) state = DisplaySources(saved)
    }

    fun confirm(display: T, connection: Int) {
        val previous = if (connection == confirmedAt) state.saved else value
        state = DisplaySources(previous, display)
        confirmedAt = connection
    }

    fun remove(filter: (T) -> T) {
        state = state.map(filter)
    }

    fun clear() {
        state = DisplaySources(denied = true)
        confirmedAt = null
    }
}
