package zoo.android

import androidx.compose.runtime.*
import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*

val navigationCacheLimits = listOf(0, 4, 8, 16)
val attachmentCacheSizesMiB = listOf(0, 128, 256, 512, 1024, 2048)
const val BytesPerMiB = 1024L * 1024
fun androidFormatTimestamp(timestamp: String, pattern: String, locale: String): String =
    try {
        val instant = Instant.ofEpochMilli(timestampMillis(timestamp) ?: throw IllegalArgumentException())
        androidDateTimeFormatter(pattern, locale).format(instant)
    } catch (_: Exception) {
        timestamp
    }

fun androidTimestampFormatter(
    pattern: String, locale: String, parse: (String) -> Long? = ::timestampMillis,
    zone: ZoneId = ZoneId.systemDefault(),
): (String) -> String {
    val formatter = androidDateTimeFormatter(pattern, locale, zone)
    return { timestamp ->
        parse(timestamp)?.let { formatter.format(Instant.ofEpochMilli(it)) } ?: timestamp
    }
}

private fun androidDateTimeFormatter(pattern: String, locale: String, zone: ZoneId = ZoneId.systemDefault()) =
    DateTimeFormatter.ofPattern(pattern, java.util.Locale.forLanguageTag(locale)).withZone(zone)

data class SavedHomeDisplay(
    val timeline: String,
    val home: SavedHome?,
    val instanceColors: Map<String, Int>,
) {
    // このウィンドウで実際に描いた投稿だけを、接続後の最初の変換まで引き継ぐ。
    var displayed: List<zoo.android.ui.TimelineItem>? = null
}

const val instanceColorsCacheKey = "activitypub-instance-colors"
/** ログアウトの確認で、終わっていない失効があることを知らせる（鍵の件数の代わりに渡す値）。 */
const val REVOCATION_PENDING_PROMPT = Int.MIN_VALUE
