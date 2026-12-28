package zoo.android

import java.lang.Character.UnicodeScript
import java.nio.charset.Charset
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.withContext

/** Web の translationDetect.ts と同じ規則。表示中の行だけを端末内で調べる。 */
internal class TranslationDetector(private val scope: CoroutineScope) {
    // アカウント、表示言語、設定、閲覧権限の境界で作り直す。本文や判定結果は端末に書かない。
    data class Source(val id: String, val version: String, val text: String, val target: String)
    private val memo = linkedMapOf<Source, Boolean>()
    private val pending = mutableMapOf<Source, Deferred<Boolean>>()

    fun cached(source: Source): Boolean? = memo[source]

    suspend fun suggest(source: Source): Boolean {
        memo[source]?.let { return it }
        pending[source]?.let { return it.await() }
        val request = scope.async(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            try {
                val script = withContext(Dispatchers.Default) { detectScript(source.text) }
                val result = script != null && script != "other" && script != source.target.substringBefore('-')
                memo[source] = result
                if (memo.size > 1000) memo.remove(memo.keys.first())
                result
            } finally {
                pending.remove(source)
            }
        }
        pending[source] = request
        return request.await()
    }
}

private val codeOrPlain = Regex("""```[\s\S]*?```|`[^`\n]+`|<plain>([\s\S]*?)</plain>""")
private const val tagChar = """[^\s\u3000.,!?'"#:/\[\]【】()「」（）<>]"""
private val tag = Regex("""(?<![A-Za-z0-9])#(?:$tagChar|\($tagChar*\)|\[$tagChar*]|「$tagChar*」|（$tagChar*）)++""")
private val digits = Regex("""#[0-9]+""")
private val markup = listOf(
    """\$\[unixtime(?:\.[^\s\]]*)? *-?\d+ *]""",
    """\$\[[^\s\]]+ ?""",
    """</?(?:center|small|b|i|s)>""",
    """:@[A-Za-z0-9._-]+(?:@[A-Za-z0-9.-]+)?:""",
    """\]\(https?://[^\s)]*\)""",
    """https?://[A-Za-z0-9._,/:%#@$&?!~=+\-()\[\]]+""",
).map(::Regex)
private val mention = Regex("""(^|[\s(\[{<（「『"'。、*>])@[A-Za-z0-9._-]+(?:@[A-Za-z0-9.-]+)?""")
private val emoji = Regex(""":[A-Za-z0-9_+-]+(?:@[A-Za-z0-9.-]+)?:""")

private fun stripMarkup(text: String): String =
    markup.fold(text) { body, pattern -> pattern.replace(body, " ") }
        .replace(tag) { if (digits.matches(it.value)) it.value else " " }
        .replace(mention, "$1 ").replace(emoji, " ")

internal fun detectableText(text: String) = buildString {
    var start = 0
    for (match in codeOrPlain.findAll(text)) {
        append(stripMarkup(text.substring(start, match.range.first)))
        append(' ').append(match.groupValues[1]).append(' ')
        start = match.range.last + 1
    }
    append(stripMarkup(text.substring(start)))
}

private const val arm = """(?:[ヽヾノシっゞヘ]{1,2}|[\uFF66-\uFF9F]{1,4})"""
private val face = Regex("""(?:(?<![\p{L}\p{N}])$arm)?[(（]([^()（）\n]{1,12})[)）](?:$arm(?![\p{L}\p{N}]))?""")
private val part = Regex("""(?![~〜～\-+=<>|/$%&＋＝＜＞｜])[\p{S}ωДﾟﾞ゜゛｡_]""")
private val unit = Regex("""\s*[-+−]?[\d.,~〜～\-–\s]*(?:[°º]\s*[A-Za-z]?|[℃℉])\s*""")
private val word = Regex("""[\p{L}\p{N}]{2}""")

private fun stripFaces(text: String) = face.replace(text) {
    val inner = it.groupValues[1]
    if (part.containsMatchIn(inner) && !unit.matches(inner) && inner.none { c -> UnicodeScript.of(c.code) == UnicodeScript.HANGUL } &&
        !word.containsMatchIn(inner.replace(part, " "))) " " else it.value
}

// JIS 第1・第2水準、GB2312、Big5 の常用・次常用の範囲だけを一度復号する。
private fun table(name: String, leads: List<Int>, trails: List<Int>, end: Int = 0xffff): Set<Char> {
    val bytes = ByteArray(leads.size * trails.size * 3)
    var i = 0
    for (hi in leads) for (lo in trails) {
        if (hi * 256 + lo > end || hi == 0xc6 && lo > 0x7e && name == "Big5") continue
        bytes[i++] = hi.toByte()
        bytes[i++] = lo.toByte()
        bytes[i++] = 10
    }
    return String(bytes, 0, i, Charset.forName(name)).lineSequence()
        .mapNotNull { it.singleOrNull() }.filterNot { it in "々〆仝〇德" }.toSet()
}

private val tables by lazy {
    runCatching {
        val jis = table("Shift_JIS", (0x88..0x9f) + (0xe0..0xea), (0x40..0x7e) + (0x80..0xfc))
        val gb = table("GBK", (0xb0..0xf7).toList(), (0xa1..0xfe).toList())
        val big5 = table("Big5", (0xa4..0xc6) + (0xc9..0xf9), (0x40..0x7e) + (0xa1..0xfe), 0xf9d5)
        jis to (gb + big5)
    }.getOrNull()
}
private val chineseWords = listOf("今天", "明天", "昨天", "已經", "已经", "下午", "上午", "時候", "时候", "沒有", "没有",
    "可以", "知道", "一下", "一起", "開會", "开会", "請假", "请假", "謝謝", "谢谢", "麻煩", "麻烦")

internal fun detectScript(text: String): String? {
    val body = stripFaces(detectableText(text))
    var count = 0
    var korean = 0
    var kana = 0
    var latin = 0
    var han = 0
    val chars = mutableSetOf<Char>()
    var index = 0
    while (index < body.length) {
        val cp = body.codePointAt(index)
        index += Character.charCount(cp)
        if (!Character.isLetter(cp)) continue
        count++
        when (UnicodeScript.of(cp)) {
            UnicodeScript.HANGUL -> korean++
            UnicodeScript.HIRAGANA, UnicodeScript.KATAKANA -> kana++
            UnicodeScript.LATIN -> latin++
            UnicodeScript.HAN -> {
                han++
                if (cp <= 0xffff) chars.add(cp.toChar())
            }
            else -> if (cp == 'ー'.code || cp == 'ｰ'.code) kana++
        }
    }
    if (count == 0) return null
    if (korean >= 2 && korean >= count * 0.3) return "ko"
    if (count >= 8 && count - korean - kana - latin - han >= count * 0.5) return "other"
    if (kana >= 2 && kana >= count * 0.05) return "ja"
    val mostlyLatin = latin >= count * 0.7
    val latinResult = "en".takeIf { count >= 8 && mostlyLatin }
    if (kana >= 2 || han == 0 && kana == 0) return latinResult
    if (kana == 1 && mostlyLatin) return null
    val signs = if (han > 0) tables else null
    val ja = signs != null && chars.any { it in signs.first && it !in signs.second }
    val zh = signs != null && chars.any { it !in signs.first && it in signs.second }
    val punctuation = if (body.any { it in "，；“”" }) 1 else 0
    val strong = chineseWords.count { it in body } + chars.count { it in "你她們们這这嗎吗呢吧啊很沒麼么怎讓让" }
    if (kana == 1 && !zh && strong + punctuation < 2) return "ja"
    if (han * 2 < count) return latinResult
    if (han < 4) return null
    val score = punctuation + strong + 0.5 * chars.count { it in "的了是我他那哪不在有也都就要個对對謝谢還给給过過什没" }
    val traditional = chars.any { it in "會經說點氣來對覺聯們這從寫處號聽讀錢歲樣體傳發變圖團斷擔據裡舊單收" }
    val chinese = zh || strong > 0 && score >= 2 || traditional && score > 0
    return when {
        ja && !chinese -> "ja"
        chinese && !ja -> "zh"
        else -> null
    }
}
