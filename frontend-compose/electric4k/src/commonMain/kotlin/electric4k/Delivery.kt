package electric4k

import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first

// Electric4k は購読先へ行を渡す直前に status を更新する。
// 独自に行を保持する購読先も、Shape.awaitValue と同じく 204 と配信完了の両方を扱う。
suspend fun ShapeStream.awaitDelivery() {
    val settled = combine(status, deliveryPending) { state, pending ->
        state.takeIf { it.error != null || it.isUpToDate && !pending }
    }.first { it != null }
    settled?.error?.let { throw it }
}
