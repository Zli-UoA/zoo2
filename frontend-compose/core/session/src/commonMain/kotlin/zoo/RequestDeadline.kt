package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeoutOrNull

/**
 * [block]（認証ヘッダーの取得・トークンの更新から、応答の本文を読み終えるまで）の結果を [millis] だけ待つ。期限を過ぎたら
 * null を返し、待つのをやめる。トークンの更新は取り消せない（`NonCancellable`）ので、[block] を [scope] の別の処理で動かし、
 * 呼び出し側はその完了を待たない。[cancelLate] なら期限後に [block] を取り消し（更新は終わるまで続く。終わった後の要求は
 * 送らない）、そうでなければ最後まで動かして結果を捨てる（保存は届いたかが分からないまま、次の保存の `base_rev` で競合を検知する）。
 * [block] の失敗はそのまま投げる。
 */
internal suspend fun <T : Any> awaitWithin(
    scope: CoroutineScope, millis: Long, cancelLate: Boolean = true, block: suspend () -> T,
): T? {
    // 失敗で scope（Session）を取り消さないよう、結果として受け取る。
    val job = scope.async { runCatching { block() } }
    val result = try {
        withTimeoutOrNull(millis) { job.await() }
    } catch (cancelled: CancellationException) {
        job.cancel()
        throw cancelled
    }
    if (result == null) {
        if (cancelLate) job.cancel()
        return null
    }
    return result.getOrThrow()
}
