package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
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
)

val LocalPresenceDisplay = compositionLocalOf { PresenceDisplay() }

/**
 * アバターの右下に重ねる在席のランプ。アクティブは緑の丸、離席は灰色の輪。未取得・通信失敗は何も出さない。
 * 文字は出さず、読み上げに状態名を渡す。
 */
@Composable
fun PresenceLamp(userId: String, colors: AndroidColors, avatar: Dp, modifier: Modifier = Modifier, channelId: String? = null) {
    if (userId.isEmpty()) return
    val display = LocalPresenceDisplay.current
    val retain = display.retain
    DisposableEffect(userId, channelId, retain) {
        val release = retain(userId, channelId)
        onDispose(release)
    }
    val presence = display.presence[userId] ?: return
    val label = when (presence) {
        Presence.Active -> androidLabel("userStatus.active", "アクティブ")
        Presence.Away -> androidLabel("userStatus.away", "離席中")
    }
    val size = PresenceDesign.lamp(avatar)
    Box(
        modifier.size(size).clip(CircleShape).background(colors.background).padding(PresenceDesign.lampEdge)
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
    ActionSheet(colors, dismiss, Modifier.testTag("notification-pause")) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = PopupDesign.inset).padding(bottom = PopupDesign.inset),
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
    Box(
        Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
            .clip(RoundedCornerShape(UserStatusDesign.fieldCorner)).background(colors.inputSurface)
            .clickable(enabled = enabled, role = Role.Button, onClick = click)
            .padding(horizontal = PopupDesign.gap),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(label, color = if (enabled) colors.foreground else colors.inputHint, fontSize = 16.sp,
            fontWeight = AndroidWeights.label)
    }
}
