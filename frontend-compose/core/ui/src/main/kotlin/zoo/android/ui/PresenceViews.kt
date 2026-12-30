package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import zoo.Presence

/**
 * 表示中の相手の在席と、照会の対象への登録。[retain] は表示している間の相手を Session の共有の照会に加え、
 * 返した関数で外す（部品ごとには照会しない）。本人の在席も [presence] に含める。
 */
@Immutable
class PresenceDisplay(
    val presence: Map<String, Presence> = emptyMap(),
    val retain: (userId: String, channelId: String?) -> () -> Unit = { _, _ -> {} },
    /** 在席のない相手（Bot）。ランプを出さず、照会にも加えない。名簿で後から分かったら、その行だけ登録を外す。 */
    val bots: Set<String> = emptySet(),
    /** ランプ（[lamp] は表示箇所ごとの鍵）が画面に見えているか。上限を超えるときに見えている相手を先に照会する。 */
    val shown: (userId: String, lamp: Any, visible: Boolean) -> Unit = { _, _, _ -> },
)

val LocalPresenceDisplay = compositionLocalOf { PresenceDisplay() }

/**
 * いま表示しているチャンネル（会話・スレッド・メンバー一覧）。ランプに表示箇所のチャンネルが渡されなければ、これを照会の
 * 候補として登録する（ゲストの照会は、相手と今も共有している表示中のチャンネルを優先する）。
 */
val LocalPresenceChannel = compositionLocalOf<String?> { null }

/**
 * アバターの右下に重ねる在席のランプ。アクティブは緑の丸、離席は灰色の輪。未取得・通信失敗は何も出さない。
 * 文字は出さず、読み上げに状態名を渡す。[LocalHomeRowVisible] が false の行では出さず、照会の対象にも加えない。
 */
@Composable
fun PresenceLamp(userId: String, colors: AndroidColors, avatar: Dp, modifier: Modifier = Modifier, channelId: String? = null) {
    if (userId.isEmpty()) return
    // 表示箇所が渡さなければ、いま表示しているチャンネル（会話の発言者、メンバー一覧）を登録する。
    @Suppress("NAME_SHADOWING") val channelId = channelId ?: LocalPresenceChannel.current
    // 表示していない行（1ペインで会話の背後に残した DM 一覧、画面外に先読みした行）は照会の対象から外す。
    if (LocalHomeRowVisible.current == false) return
    val display = LocalPresenceDisplay.current
    val retain = display.retain
    val shown = display.shown
    val lamp = remember { Any() }
    // 画面に見えているか（スクロールの外に出た行は見えていない）。ランプが不明で描かない間も、同じ場所で確かめる。
    var visible by remember { mutableStateOf(false) }
    // Bot かどうかも鍵にする（名簿が届く前に登録した行も、Bot と分かったら照会から外す）。
    val bot = userId in display.bots
    DisposableEffect(userId, channelId, bot, retain, shown) {
        if (bot) return@DisposableEffect onDispose {}
        val release = retain(userId, channelId)
        if (visible) shown(userId, lamp, true)
        onDispose {
            shown(userId, lamp, false)
            release()
        }
    }
    val track = Modifier.onGloballyPositioned { coordinates ->
        val bounds = coordinates.boundsInWindow()
        val now = bounds.width > 0f && bounds.height > 0f
        if (now != visible) {
            visible = now
            shown(userId, lamp, now)
        }
    }
    val size = PresenceDesign.lamp(avatar)
    val presence = display.presence[userId] ?: return Box(modifier.size(size).then(track))
    val label = when (presence) {
        Presence.Active -> androidLabel("userStatus.active", "アクティブ")
        Presence.Away -> androidLabel("userStatus.away", "離席中")
    }
    Box(
        modifier.size(size).then(track).clip(CircleShape).background(colors.background).padding(PresenceDesign.lampEdge)
            .testTag("presence-lamp")
            .semantics { contentDescription = label },
    ) {
        when (presence) {
            Presence.Active -> Box(Modifier.matchParentSize().clip(CircleShape).background(colors.presenceActive))
            Presence.Away -> Box(Modifier.matchParentSize().border(PresenceDesign.awayRing, colors.secondary, CircleShape))
        }
    }
}

/** 翻訳の `<strong>…</strong>`（切り替え先の状態）を太字にする。 */
fun strongMarkup(text: String): AnnotatedString = buildAnnotatedString {
    var rest = text
    while (true) {
        val open = rest.indexOf("<strong>")
        val close = if (open < 0) -1 else rest.indexOf("</strong>", open)
        if (open < 0 || close < 0) {
            append(rest)
            break
        }
        append(rest.substring(0, open))
        withStyle(SpanStyle(fontWeight = AndroidWeights.emphasis)) { append(rest.substring(open + 8, close)) }
        rest = rest.substring(close + 9)
    }
}

/**
 * 本人のメニューの見出しの値。画面の値の比較で同じ見出しを同じとみなせるよう、描画の関数でなく値で持つ
 * （描くたびに関数を作ると、設定の画面の値が毎回変わり、再構成が止まらない）。
 */
@Immutable
data class OwnAccountSummary(val name: String, val handle: String?, val avatar: String?, val userId: String)

/** 本人のメニューの先頭（アイコン・表示名・@名・ランプ）。 */
@Composable
fun OwnAccountHeader(name: String, handle: String?, avatar: String?, userId: String, colors: AndroidColors, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(PopupDesign.gap)) {
        TimelineAvatar(name, avatar, colors, size = PresenceDesign.ownAvatar, presenceUserId = userId)
        Column(Modifier.weight(1f)) {
            Text(name, Modifier.semantics { heading() }, color = colors.foreground, fontSize = PresenceDesign.ownNameSize,
                fontWeight = AndroidWeights.emphasis, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (!handle.isNullOrEmpty()) Text(handle, color = colors.secondary, fontSize = 14.sp, maxLines = 1,
                overflow = TextOverflow.Ellipsis)
        }
    }
}

/** 通知の一時停止の選択肢（分）。 */
val NotificationPauseMinutes = listOf(30, 60, 120)

/**
 * 通知の一時停止（30分・1時間・2時間・再開）。停止中は期限と「通知を再開」を先頭に出す。期間は押した時刻から数える。
 * 在席とステータスは変えない。
 */
@Composable
fun NotificationPauseSheet(
    pausedUntilLabel: String?, colors: AndroidColors, enabled: Boolean,
    choose: (minutes: Int?) -> Unit, dismiss: () -> Unit,
) {
    ActionSheet(colors, dismiss, Modifier.testTag("notification-pause"), skipPartial = true) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = PopupDesign.inset).padding(bottom = PopupDesign.inset),
            verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap),
        ) {
            Text(androidLabel("notifications.title", "通知"), Modifier.semantics { heading() },
                color = colors.foreground, fontSize = PopupDesign.titleSize, fontWeight = AndroidWeights.emphasis)
            if (pausedUntilLabel != null) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
                    UiGlyph(UiIcon.BellOff, colors.secondary, AndroidControlSize.inlineIcon)
                    Text(androidLabel("userStatus.off", "オフ") + " · " + pausedUntilLabel, color = colors.secondary,
                        fontSize = UserStatusDesign.noteSize)
                }
                PauseChoice(androidLabel("userStatus.resume", "通知を再開"), colors, enabled) { choose(null) }
            }
            Text(androidLabel("userStatus.pause", "次の期間、通知を一時停止…"), Modifier.padding(top = PopupDesign.actionGap),
                color = colors.secondary, fontSize = UserStatusDesign.noteSize)
            for (minutes in NotificationPauseMinutes) {
                val label = when (minutes) {
                    30 -> androidLabel("userStatus.minutes30", "30分")
                    60 -> androidLabel("userStatus.hours1", "1時間")
                    else -> androidLabel("userStatus.hours2", "2時間")
                }
                PauseChoice(label, colors, enabled) { choose(minutes) }
            }
        }
    }
}

@Composable
private fun PauseChoice(label: String, colors: AndroidColors, enabled: Boolean, click: () -> Unit) {
    TextAction(label, colors, enabled = enabled, style = TextActionStyle.Neutral, modifier = Modifier.fillMaxWidth(),
        labelWeight = AndroidWeights.label, click = click)
}
