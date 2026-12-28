package zoo

/**
 * 継続して更新される読み取りの一時点。未着は null、確認済みの空は値として扱う。
 * 所有者は同じアカウントと宛先でだけインスタンスを共有し、接続を替えた時点で current を外す。
 */
class DisplaySources<T : Any>(
    val saved: T? = null,
    val current: T? = null,
    val denied: Boolean = false,
    val valid: () -> Boolean = { true },
) {
    fun <U : Any, V : Any> and(other: DisplaySources<U>, join: (T, U) -> V): DisplaySources<V> =
        DisplaySources(
            if (saved != null && other.saved != null) join(saved, other.saved) else null,
            if (current != null && other.current != null) join(current, other.current) else null,
            denied || other.denied,
            { valid() && other.valid() },
        )

    /** 取得済みの画面を一部だけ差し替えない。取り直しや一時障害でも前の確定結果を保つ。 */
    fun select(previous: DisplayFrame<T>?): DisplayFrame<T>? = when {
        denied -> null
        current != null -> DisplayFrame(current, DisplayOrigin.Current)
        previous?.origin == DisplayOrigin.Current -> previous
        saved != null -> DisplayFrame(saved, DisplayOrigin.Saved)
        else -> previous
    }
}

class DisplayFrame<T : Any>(val value: T, val origin: DisplayOrigin)
