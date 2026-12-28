package zoo.android

import androidx.compose.runtime.*
import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*

/**
 * 共有のために書くファイルの名前（UUID とハイフンの 37 バイトを足して、ファイル名の上限 255 バイトに収める）。
 * 短い名前はそのまま使い、長い名前は文字の途中で切らずに縮め、拡張子は残す。
 */
fun sharedFileName(name: String, maxBytes: Int = 255 - 37): String {
    fun bytes(value: String) = value.toByteArray(Charsets.UTF_8).size
    val clean = name.ifEmpty { "attachment" }
    if (bytes(clean) <= maxBytes) return clean
    val dot = clean.lastIndexOf('.')
    val extension = if (dot > 0 && bytes(clean.substring(dot)) <= 32) clean.substring(dot) else ""
    val budget = maxBytes - bytes(extension)
    val stem = StringBuilder()
    var used = 0
    var index = 0
    // 拡張子を残せないときは、縮めた末尾が新しい拡張子（`.exe` など）にならないよう、ドットを `_` にする。
    val base = clean.substring(0, clean.length - extension.length).let { if (extension.isEmpty()) it.replace('.', '_') else it }
    while (index < base.length) {
        val end = base.offsetByCodePoints(index, 1)
        val size = bytes(base.substring(index, end))
        if (used + size > budget) break
        stem.append(base, index, end)
        used += size
        index = end
    }
    return (stem.toString() + extension).ifEmpty { "attachment" }
}
