package zoo

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * 同じ宛先を開く窓に、準備を終えた結果をまとめて渡す。Session の状態を扱うスレッドから呼ぶ。
 * 次の取得が始まっただけでは先の成功を捨てない。後の要求を採用したら、遅い変換や復元を受け付けない。
 * 結果は保存しない。最後の読み書きが終わると宛先別の順序も捨てる。
 */
class DisplayUpdates<T : Any> {
    internal class Target {
        var readers = 0
        var published = 0L
        val disk = Mutex()
    }

    private val targets = mutableMapOf<String, Target>()
    private val observers = mutableSetOf<(String, T) -> Unit>()
    private var sequence = 0L

    fun observe(receive: (String, T) -> Unit): () -> Unit {
        observers += receive
        return { observers -= receive }
    }

    suspend fun read(key: String, block: suspend (Request) -> Unit) {
        val target = targets.getOrPut(key) { Target() }
        target.readers++
        try {
            block(Request(key, target, ++sequence))
        } finally {
            target.readers--
            if (target.readers == 0) targets.remove(key)
        }
    }

    fun invalidate(key: String) {
        targets[key]?.published = ++sequence
    }

    inner class Request internal constructor(
        private val key: String, private val target: Target, private val order: Long,
    ) {
        val current get() = order >= target.published
        val canRestore get() = target.published == 0L

        fun publish(value: T) {
            if (!current) return
            target.published = order
            observers.toList().forEach { it(key, value) }
        }

        /** 通信・変換や他の画面の表示は待たせず、一つの保存先への書き込みだけを順に行う。 */
        suspend fun save(write: suspend () -> Unit) {
            target.disk.withLock {
                if (target.published == order) write()
            }
        }
    }
}
