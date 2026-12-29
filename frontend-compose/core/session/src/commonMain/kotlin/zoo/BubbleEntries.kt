package zoo

import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*

/** 共有中の入力は表示している窓にだけ配る。最後の窓を閉じたら一覧も再生用の控えも破棄する。 */
internal fun bubbleEntries(app: Session): SharedFlow<List<Row>> = channelFlow {
    var expiry: Job? = null
    suspend fun publish(rows: List<Row>) {
        expiry?.cancel()
        send(rows)
        if (rows.isNotEmpty()) expiry = launch {
            // 送信側が入力の共有を止める期限を越えて、切断中の入力を出し続けない。
            delay(15_000)
            send(emptyList())
        }
    }
    snapshotFlow { app.networkRevision to app.env.online }.collectLatest { (connection, online) ->
        if (!online) return@collectLatest
        while (isActive && app.env.online && connection == app.networkRevision) {
            try {
                DisplayRead {
                    val result = withTimeout(5_000) { app.readDisplay("/api/bubble") }
                    app.prepareDisplay { result.confirmedRows() }
                }.collect({ app.networkRevision == connection }, onDenied = { publish(emptyList()) }) { rows, _ ->
                    publish(rows)
                }
            } catch (_: TimeoutCancellationException) {
                // 有効な表示は期限まで保持する。
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // 次の取得にまとめる。
            }
            delay(1_000)
        }
    }
}.shareIn(app.scope, SharingStarted.WhileSubscribed(replayExpirationMillis = 0), replay = 1)
