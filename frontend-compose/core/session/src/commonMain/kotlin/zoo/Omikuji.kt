package zoo

import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlinx.datetime.toLocalDateTime

enum class OmikujiRank(val key: String, val label: String, val message: String) {
    Daikichi("daikichi", "大吉", "今年は何をはじめてもいい流れ。思いついたことを気軽に投稿してみよう。"),
    Chukichi("chukichi", "中吉", "積み重ねが形になりやすい年。いつもの会話がいい縁を連れてくるよ。"),
    Shokichi("shokichi", "小吉", "小さな一歩がうれしい結果に。気になるチャンネルをのぞいてみて。"),
    Kichi("kichi", "吉", "落ち着いて進める年。だれかの一言が新しいヒントになるかも。"),
    Suekichi("suekichi", "末吉", "これから運気が上がっていく年。あわてず自分のペースで。"),
    Kyo("kyo", "凶", "休むのも大事な力。無理せず、ゆっくりいこう。"),
    Daikyo("daikyo", "大凶", "ここからは上がるだけ。今年も笑っていこう。"),
}

/** 元旦のおみくじ。ユーザー ID と年から結果を決め、Web・iOS・TUI と同じ計算式としきい値を使う。 */
object Omikuji {
    /** そのアカウントでおみくじを自動で開いた最後の年。表示のためだけの端末の記録。 */
    const val seenKey = "zoo:omikuji:v1"

    /** FNV-1a の 32 ビットハッシュ。 */
    fun hash(input: String): UInt {
        var hash = 0x811c9dc5u
        for (byte in input.encodeToByteArray()) {
            hash = hash xor (byte.toInt() and 0xff).toUInt()
            hash *= 0x01000193u
        }
        return hash
    }

    /** 同じユーザーと年では、いつ・どの端末で開いても同じ結果を返す。 */
    fun rank(userId: String, year: Int): OmikujiRank =
        when ((hash("$userId:$year") % 100u).toInt()) {
            in 0..19 -> OmikujiRank.Daikichi
            in 20..39 -> OmikujiRank.Chukichi
            in 40..54 -> OmikujiRank.Shokichi
            in 55..69 -> OmikujiRank.Kichi
            in 70..79 -> OmikujiRank.Suekichi
            in 80..94 -> OmikujiRank.Kyo
            else -> OmikujiRank.Daikyo
        }

    /** 端末の暦で元日ならその年。 */
    fun newYear(year: Int, month: Int, dayOfMonth: Int): Int? =
        year.takeIf { month == 1 && dayOfMonth == 1 }

    fun newYear(date: LocalDate): Int? = newYear(date.year, date.monthNumber, date.dayOfMonth)

    fun currentNewYear(
        clock: kotlinx.datetime.Clock = kotlinx.datetime.Clock.System,
        zone: TimeZone = TimeZone.currentSystemDefault(),
    ): Int? = newYear(clock.now().toLocalDateTime(zone).date)

    /** まだその年に自動で開いていなければ true。 */
    fun shouldAutoOpen(year: Int?, seenYear: String?): Boolean =
        year != null && seenYear != year.toString()

    private val zodiacEmojis = listOf("🐭", "🐮", "🐯", "🐰", "🐲", "🐍", "🐴", "🐑", "🐵", "🐔", "🐶", "🐷")

    /** その年の干支の絵文字。飾りとして使う。 */
    fun zodiacEmoji(year: Int): String = zodiacEmojis[((year - 4) % 12 + 12) % 12]
}
