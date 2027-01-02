package zoo.android.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.clickable
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import zoo.StatusDraft
import zoo.StatusExpiry
import zoo.USER_STATUS_MAX_LENGTH
import zoo.UserStatus
import zoo.UserStatuses
import zoo.untilNextMinute
import zoo.zoneClock

/**
 * 表示中のステータス（名簿から読み、期限を過ぎたものは除いたもの）と、絵文字の画像の解決。
 * [image] はカスタム絵文字（`:name:`）とアカウント絵文字（`:@username:`）だけを登録済みの画像に引く。
 */
@Immutable
class UserStatusDisplay(
    val statuses: UserStatuses = UserStatuses.Empty,
    val image: (String) -> String? = { null },
)

val LocalUserStatusDisplay = compositionLocalOf { UserStatusDisplay() }

/** 画像にする絵文字のコード（カスタム・アカウント絵文字と Emoji Kitchen の `kitchen:…`）。 */
fun isStatusEmojiCode(value: String) =
    value.startsWith("kitchen:") || value.length > 2 && value.startsWith(':') && value.endsWith(':')

/**
 * ステータスの絵文字。画像の絵文字は共有の画像キャッシュから読み、未知のコードや取得できない画像は元の文字列を示す。
 * 任意の URL は読まない（解決できるのは登録済みの絵文字とアカウントの画像だけ）。
 */
@Composable
fun StatusEmoji(emoji: String, size: Dp, color: Color, modifier: Modifier = Modifier) {
    val display = LocalUserStatusDisplay.current
    val url = remember(emoji, display) { display.image(emoji) }
    val kitchen = if (url == null) emoji.takeIf { it.startsWith("kitchen:") } else null
    val cached = LocalCachedTimelineImage.current
    val load = LocalTimelineImage.current
    val kitchenImage = LocalKitchenReactionImage.current
    val initial = remember(url, cached) { url?.let { cached(TimelineMedia(it, emoji, TimelineMediaKind.Image, url = it)) } }
    var bitmap by remember(emoji, url) { mutableStateOf<ImageBitmap?>(initial) }
    // オフラインで取得に失敗した画像は、接続が戻ったら読み直す（同じ絵文字と URL のままでも）。
    val online = LocalTimelineImageOnline.current
    var failed by remember(emoji, url, online) { mutableStateOf(url == null && kitchen == null) }
    if (bitmap == null && !failed) LaunchedEffect(emoji, url, kitchen, online) {
        val source = url ?: kitchen?.let { kitchenImage(it) }
        val media = source?.let { TimelineMedia(it, emoji, TimelineMediaKind.Image, url = it) }
        val loaded = try {
            media?.let { cached(it) ?: load(it) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        if (loaded == null) failed = true else bitmap = loaded
    }
    val image = bitmap
    val glyphSize = with(LocalDensity.current) { (size * 0.9f).toSp() }
    when {
        image != null -> Image(image, emoji, modifier.size(size))
        !failed -> Spacer(modifier.size(size))
        // 画像にできないコードは、元の文字列を小さく示す。API は最長 100 文字を許すので、幅を絵文字の大きさの
        // 倍数までに抑え、名前や本文を押し出さない。
        isStatusEmojiCode(emoji) -> Text(emoji, modifier.widthIn(max = size * UserStatusDesign.textFallbackWidth),
            color = color, fontSize = UserStatusDesign.noteSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
        else -> Text(emoji, modifier.widthIn(max = size * UserStatusDesign.textFallbackWidth), color = color,
            fontSize = glyphSize, lineHeight = glyphSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** 名前の横に置くステータスの絵文字。絵文字のないステータスや未設定では何も置かない。 */
@Composable
fun UserStatusEmoji(userId: String, colors: AndroidColors, modifier: Modifier = Modifier) {
    if (userId.isEmpty()) return
    val status = LocalUserStatusDisplay.current.statuses[userId] ?: return
    if (status.emoji.isEmpty()) return
    val label = androidLabel("userStatus.status", "ステータス") + ": " + status.text.ifEmpty { status.emoji }
    Box(modifier.semantics { contentDescription = label }) {
        StatusEmoji(status.emoji, UserStatusDesign.nameEmoji, colors.secondary)
    }
}

/** 表示の言語（期限・現地時刻の表記）。画面の文字のロケールがなければ端末の設定に従う。 */
@Composable
private fun displayLocale(): Locale {
    val locales = LocalTextStyle.current.localeList
    return if (locales == null || locales.isEmpty()) LocalConfiguration.current.locales[0]
        else Locale.forLanguageTag(locales[0].toLanguageTag())
}

/** 相手の現地時刻の部品（「{{place}} {{time}}（{{zone}}、{{offset}}）」の place・time・offset）。 */
data class LocalTimeParts(
    /** タイムゾーンの地域の名前（日本時間、Pacific Time）。端末が名前を持たなければ空。 */
    val place: String,
    /** そこでの時刻。閲覧者の端末と日付が違えば日付と曜日も付ける。ロケールの 12/24 時間表記に従う。 */
    val time: String,
    val offset: String,
)

/**
 * [now] の瞬間の、[zone]（相手の IANA 名）での時刻。端末が知らない名前なら null（識別子だけを示す）。
 * 夏時間・日付変更線・45 分のずれは端末の tzdb がその瞬間について決める。
 */
fun localTimeParts(now: Long, zone: String, locale: Locale, viewer: ZoneId = ZoneId.systemDefault()): LocalTimeParts? {
    val clock = zoneClock(now, zone, kotlinx.datetime.TimeZone.of(viewer.id)) ?: return null
    val id = try {
        ZoneId.of(zone)
    } catch (_: Exception) {
        return null
    }
    val skeleton = if (clock.sameDay) "jm" else "MMMEdjm"
    val time = DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(locale, skeleton), locale)
        .format(Instant.ofEpochMilli(now).atZone(id))
    // 瞬間を付けない名前は、夏時間によらない地域の名前（Pacific Time）になる。名前がなければ識別子が返るので省く。
    val place = try {
        id.getDisplayName(TextStyle.FULL, locale)
    } catch (_: Exception) {
        null
    }?.takeIf { it.isNotBlank() && it != zone }.orEmpty()
    return LocalTimeParts(place, time, clock.offset)
}

/**
 * 相手の現地時刻の行（Web と同じ「日本時間 14:05（Asia/Tokyo、UTC+09:00）」）。表示している間だけ分の境目で、前面に
 * 戻ったときにも、[clock] で時刻を読み直す。端末が知らない名前は識別子だけを示す。
 */
@Composable
fun MemberLocalTime(zone: String, colors: AndroidColors, clock: () -> Long = System::currentTimeMillis, visible: Boolean = true) {
    val now by produceState(clock(), zone, visible) {
        value = clock()
        while (visible) {
            delay(untilNextMinute(value) + 50)
            val next = clock()
            // 止めた時計（撮影の固定データ）では、同じ時刻を描き直し続けない。
            if (next == value) break
            value = next
        }
    }
    val locale = displayLocale()
    val parts = remember(now, zone, locale) { localTimeParts(now, zone, locale) }
    val text = if (parts == null) zone else androidLabel("userStatus.localTime",
        "${parts.place} ${parts.time}（$zone、${parts.offset}）", "place" to parts.place, "time" to parts.time,
        "zone" to zone, "offset" to parts.offset).trim()
    LocalTimeCard(colors) {
        Text(text, Modifier.weight(1f, fill = false), color = colors.foreground, fontSize = 16.sp,
            fontWeight = AndroidWeights.label)
    }
}

/** 相手のタイムゾーンだけを読んでいる間の現地時刻の行。読み込み中か、失敗（再読み込みはシートの操作）を示す。 */
@Composable
fun PendingLocalTime(failed: Boolean, colors: AndroidColors) {
    LocalTimeCard(colors) {
        if (failed) Text(androidLabel("userStatus.localTimeFailed", "現地時刻を読み込めませんでした。"),
            Modifier.weight(1f, fill = false).semantics { liveRegion = LiveRegionMode.Polite }, color = colors.secondary,
            fontSize = 16.sp)
        else Text(androidLabel("common.loading", "読み込み中…"), Modifier.weight(1f, fill = false), color = colors.secondary,
            fontSize = 16.sp)
    }
}

@Composable
private fun LocalTimeCard(colors: AndroidColors, content: @Composable RowScope.() -> Unit) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(UserStatusDesign.cardCorner)).background(colors.inputSurface)
            .padding(UserStatusDesign.cardInset).semantics(mergeDescendants = true) {}.testTag("user-detail-local-time"),
        verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap),
    ) {
        Text(androidLabel("userStatus.local", "現地時刻"), color = colors.secondary, fontSize = UserStatusDesign.noteSize)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
            UiGlyph(UiIcon.Public, colors.secondary, AndroidControlSize.inlineIcon)
            content()
        }
    }
}

/** 期限の表示。今日なら時刻だけ、別の日なら日付も付ける。 */
@Composable
fun statusUntilLabel(expiresAt: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val locale = displayLocale()
    val time = remember(expiresAt, now, zone, locale) { statusUntilTime(expiresAt, now, locale, zone) }
    return androidLabel("userStatus.until", "$time まで", "time" to time)
}

/**
 * 期限の時刻の部分。今日なら時刻だけ、別の日なら日付も付け、ロケールの12/24時間表記に従う。
 * 設定の行など Composable の外でも、シートと同じ表記にするために使う。
 */
fun statusUntilTime(expiresAt: Long, now: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String {
    val at = Instant.ofEpochMilli(expiresAt).atZone(zone)
    val today = Instant.ofEpochMilli(now).atZone(zone)
    val skeleton = when {
        at.toLocalDate() == today.toLocalDate() -> "jm"
        at.year == today.year -> "MMMdjm"
        else -> "yMMMdjm"
    }
    return DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(locale, skeleton), locale).format(at)
}

/**
 * 編集中の値。保存に失敗しても入力を残す。[current] は編集を始めたときの本人の値で、「現在の期限を維持」はその期限を指す。
 * [baseRev] はその版（`profile_rev`）で、保存の `base_rev` に送る。
 */
@Stable
class UserStatusEditorState(current: UserStatus, baseRev: Long? = null) {
    private val initial = StatusDraft.from(current)
    var current by mutableStateOf(current)
        private set
    var baseRev: Long? = baseRev
        private set
    var emoji by mutableStateOf(initial.emoji)
    var text by mutableStateOf(initial.text)
    var expiry by mutableStateOf(initial.expiry)
    /** 「日時を指定」で選んだ日時（端末の現地日時から求めた時刻）。まだ選んでいなければ null。 */
    var customAt by mutableStateOf<Long?>(null)
    var saving by mutableStateOf(false)
    var failed by mutableStateOf(false)
    /**
     * 保存されているプロフィールが、編集で読み込んだ版より新しかったため、保存しなかった（409）。
     * いつ・何で更新されたか（別の端末か、応答を待てなかった自分の保存か）は断定しない。
     */
    var conflict by mutableStateOf(false)
    /** 409 で返った、保存されている今のステータス（期限は表示する時点で判定する）。入力に写すまで示す。 */
    var savedNow by mutableStateOf<UserStatus?>(null)
        private set
    /** 解除を送って 409 になったが、保存されている今の値も未設定だった（先の解除が届いていたなど）。 */
    var alreadyCleared by mutableStateOf(false)
    val draft: StatusDraft get() = StatusDraft(emoji, text, expiry, customAt)

    /**
     * 409 で返った、今保存されている値と版を受け取る。入力はそのまま残し、次の保存はこの版を基準にする。
     * 「現在の期限を維持」は編集を始めたときの期限のまま変えない。
     */
    fun adopt(status: UserStatus, rev: Long?) {
        savedNow = status
        baseRev = rev
        failed = false
        alreadyCleared = false
        conflict = true
    }

    /**
     * 解除（空の値）を送って 409 になったときに、今保存されている値と版を受け取る。解除する前の入力は残さず空にする
     * （残すと、そのまま「保存」したときに解除する前の値を新しい版で保存し直してしまう）。今の値を [now] で判定して
     * 未設定なら、解除は済んでいるので [alreadyCleared] を示し、保存されている今のステータスは出さない。
     */
    fun adoptAfterClear(status: UserStatus, rev: Long?, now: Long) {
        emoji = ""
        text = ""
        expiry = StatusExpiry.Never
        customAt = null
        if (status.activeAt(now).isEmpty) {
            current = UserStatus.Empty
            baseRev = rev
            savedNow = null
            failed = false
            conflict = false
            alreadyCleared = true
        } else adopt(status, rev)
    }

    /** 保存されている今のステータスを入力に写す。期限は押した時点で判定し、過ぎていれば未設定とする。期限は維持する。 */
    fun useSaved(now: Long) {
        val live = savedNow?.activeAt(now) ?: return
        current = live
        emoji = live.emoji
        text = live.text
        expiry = if (live.expiresAt != null) StatusExpiry.Keep else StatusExpiry.Never
        customAt = null
        savedNow = null
        conflict = false
        failed = false
        alreadyCleared = false
    }
}

/** 本人のステータスの編集（docs/user-status.md）。絵文字は共通の選択シートで選ぶ。 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun UserStatusEditorSheet(
    state: UserStatusEditorState, colors: AndroidColors, online: Boolean,
    pickEmoji: () -> Unit, dismiss: () -> Unit,
    now: () -> Long = System::currentTimeMillis,
    zone: kotlinx.datetime.TimeZone = kotlinx.datetime.TimeZone.currentSystemDefault(),
    /** 画面が前面にあるか。前面に戻るたびに、その時点の時刻で期限を判定し直す。 */
    visible: Boolean = true,
    save: (UserStatus) -> Unit,
) {
    // 期限の判定は描くたびに今の時刻で行う（端末の時計が戻されたら、期限切れの表示も戻す）。[checks] は描き直しの合図で、
    // 維持する期限と競合欄の期限の到来、前面への復帰、保存を押した時点で増やす。どちらの期限も名簿の共有タイマーとは
    // 別に見る（別の端末が期限なしで保存すると、名簿の本人の値からは消えるため）。待機は端末のスリープや時計の変更で
    // 前後するので、起きるたびに今の時刻で残りを測り直す。
    var checks by remember(state) { mutableIntStateOf(0) }
    // 「日時を指定」の日付と時刻の選択を開いているか。
    var pickingCustom by remember(state) { mutableStateOf(false) }
    val keepUntil = state.current.expiresAt
    val savedUntil = state.savedNow?.expiresAt
    // 指定した日時も、開いている間に過ぎたら保存できないと示す。
    val customUntil = state.customAt.takeIf { state.expiry == StatusExpiry.Custom }
    LaunchedEffect(state, keepUntil, savedUntil, customUntil, visible) {
        checks++
        if (!visible) return@LaunchedEffect
        while (true) {
            val at = now()
            val next = listOfNotNull(keepUntil, savedUntil, customUntil).filter { it > at }.minOrNull() ?: break
            delay((next - at).coerceAtLeast(1))
            checks++
        }
    }
    if (pickingCustom) {
        val at = now()
        val zoneId = ZoneId.of(zone.id)
        // 過ぎた日時（開いたまま日付が変わったなど）から選び直すときは、次の正時から始める。
        // 月名・曜日・見出しなど Material の文言も、端末ではなくアプリの表示言語にする。
        ProvideAppLocale {
            StatusDateTimePicker(state.customAt?.takeIf { it > at } ?: nextWholeHour(at, zoneId), at, now, zoneId, colors,
                { pickingCustom = false }) {
                pickingCustom = false
                state.customAt = it
                state.expiry = StatusExpiry.Custom
                state.failed = false
                checks++
            }
        }
    }
    ActionSheet(colors, dismiss, Modifier.testTag("user-status-editor"), skipPartial = true) {
        val draft = state.draft
        val at = checks.let { now() }
        val chosen = draft.effectiveExpiry(at, state.current)
        val hasStatus = draft.hasStatus
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = PopupDesign.inset).padding(bottom = PopupDesign.inset),
            verticalArrangement = Arrangement.spacedBy(PopupDesign.gap),
        ) {
            Text(androidLabel("userStatus.edit", "ステータスを編集"), Modifier.semantics { heading() },
                color = colors.foreground, fontSize = PopupDesign.titleSize, fontWeight = AndroidWeights.emphasis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
                val emojiLabel = androidLabel("reactions.tabEmoji", "絵文字")
                Box(
                    Modifier.size(AndroidControlSize.target).clip(CircleShape).background(colors.inputSurface)
                        .sheetControlBorder(CircleShape)
                        .clickable(enabled = !state.saving, role = Role.Button, onClick = pickEmoji)
                        .semantics { contentDescription = emojiLabel },
                    contentAlignment = Alignment.Center,
                ) {
                    if (draft.emoji.isNotEmpty()) StatusEmoji(draft.emoji, UserStatusDesign.editorEmoji, colors.foreground)
                    else UiGlyph(UiIcon.Emoji, colors.secondary)
                }
                // 保存の応答を待つ間は入力を変えられないようにする。成功するとシートを閉じるので、その間の変更は
                // 保存されずに消えてしまう。
                StatusTextField(state.text, colors, Modifier.weight(1f), readOnly = state.saving) { state.text = it; state.failed = false }
                if (draft.emoji.isNotEmpty()) UiIconButton(UiIcon.Close, androidLabel("userStatus.removeEmoji", "絵文字を外す"),
                    colors.secondary, { state.emoji = "" }, enabled = !state.saving)
            }
            if (draft.tooLong) Text("${draft.length} / $USER_STATUS_MAX_LENGTH",
                Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.destructive, fontSize = UserStatusDesign.noteSize)
            state.savedNow?.let { saved ->
                // 409 の後は、入力を残したまま、保存されている今のステータスを横に示す（Web・TUI と同じ）。
                val title = androidLabel("userStatus.savedNow", "保存されている今のステータス")
                Column(
                    Modifier.fillMaxWidth().testTag("user-status-saved-now").clip(RoundedCornerShape(UserStatusDesign.cardCorner))
                        .background(colors.inputSurface).padding(UserStatusDesign.cardInset)
                        .semantics { paneTitle = title },
                    verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap),
                ) {
                    Text(title, Modifier.semantics { heading() }, color = colors.secondary, fontSize = UserStatusDesign.noteSize)
                    StatusSummary(saved.activeAt(at), at, colors)
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                        TextAction(androidLabel("userStatus.useSaved", "この内容を編集する"), colors, !state.saving,
                            TextActionStyle.Outlined, icon = UiIcon.Create) { state.useSaved(now()) }
                    }
                }
            }
            Text(androidLabel("userStatus.expiry", "ステータスの解除"), color = colors.secondary, fontSize = UserStatusDesign.noteSize)
            Column(Modifier.selectableGroup()) {
                // 維持する期限が過ぎたら選択肢から消し、選んでいた場合は最初の選択肢（30分後）を選んだ状態で示す。
                for (option in StatusExpiry.options(state.current, at)) {
                    val selected = chosen == option
                    val label = androidLabel(option.key, option.fallback)
                    val detail = when (option) {
                        StatusExpiry.Keep -> state.current.expiresAt?.let { statusUntilLabel(it, at, ZoneId.of(zone.id)) }
                        StatusExpiry.Custom -> state.customAt?.takeIf { selected }?.let { statusUntilLabel(it, at, ZoneId.of(zone.id)) }
                        else -> null
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                            .clip(RoundedCornerShape(UserStatusDesign.fieldCorner))
                            .then(if (selected) Modifier.background(colors.mentionBackground) else Modifier)
                            .selectable(selected, enabled = hasStatus && !state.saving, role = Role.RadioButton) {
                                // 日時の指定は、日付と時刻を選んで決定したときに選ぶ（取り消したら元の選択のまま）。選び直しもここから。
                                if (option == StatusExpiry.Custom) pickingCustom = true
                                else {
                                    state.expiry = option
                                    state.failed = false
                                }
                            }
                            .padding(horizontal = PopupDesign.gap, vertical = PopupDesign.actionGap),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap),
                    ) {
                        // 選択肢名と期限の補足を 1 つの列にまとめ、残りの幅を与える（長い期限や大きな文字でも名前を押し込めない）。
                        Column(Modifier.weight(1f)) {
                            Text(label, color = if (hasStatus) colors.foreground else colors.inputHint,
                                fontWeight = if (selected) AndroidWeights.emphasis else AndroidWeights.label)
                            // 指定した日時が過ぎていたら、保存できない理由として強調する（下に文でも示す）。
                            detail?.let { Text(it, color = if (option == StatusExpiry.Custom && (state.customAt ?: 0) <= at) colors.destructive
                                else colors.secondary, fontSize = UserStatusDesign.noteSize) }
                        }
                        Box(Modifier.size(AndroidControlSize.inlineIcon)) {
                            if (selected) UiGlyph(UiIcon.Check, colors.foreground, AndroidControlSize.inlineIcon)
                        }
                    }
                }
            }
            if (hasStatus && chosen == StatusExpiry.Custom && (state.customAt ?: 0) <= at) Text(
                androidLabel("userStatus.pastExpiry", "指定した日時を過ぎています。日時を選び直してください。"),
                Modifier.testTag("user-status-past-expiry").semantics { liveRegion = LiveRegionMode.Polite },
                color = colors.destructive, fontSize = UserStatusDesign.noteSize)
            Text(androidLabel("userStatus.visibility", "ステータスは zoo のメンバーと、読み取りを許可した App に表示されます。"),
                color = colors.secondary, fontSize = UserStatusDesign.noteSize)
            if (state.conflict) Text(
                androidLabel("userStatus.conflict", "保存されているプロフィールが、この編集で読み込んだものより新しくなっていました。現在の値を確かめて、もう一度保存してください。"),
                Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.destructive, fontSize = 14.sp)
            else if (state.alreadyCleared) Text(androidLabel("userStatus.alreadyCleared", "ステータスはすでに解除されています。"),
                Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.secondary, fontSize = 14.sp)
            else if (state.failed) Text(androidLabel("userStatus.saveFailed", "保存できませんでした。もう一度お試しください。"),
                Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.destructive, fontSize = 14.sp)
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
                if (!state.current.isEmpty) {
                    TextAction(androidLabel("userStatus.clear", "ステータスを解除"), colors, online && !state.saving,
                        TextActionStyle.Outlined, icon = UiIcon.Delete) { save(UserStatus.Empty) }
                }
                TextAction(androidLabel("common.cancel", "キャンセル"), colors, style = TextActionStyle.Neutral,
                    icon = UiIcon.Close, click = dismiss)
                TextAction(androidLabel("common.save", "保存"), colors,
                    online && !state.saving && draft.canSave(at, state.current, zone), icon = UiIcon.Save) {
                    // 描画後に期限が過ぎていることがあるので、押した時刻で保存できるかと送る期限を決める。
                    // 「現在の期限を維持」の期限が過ぎて表示と違う期限になる場合は送らず、選択肢を更新して選び直してもらう。
                    val pressed = now()
                    val shownExpiry = draft.effectiveExpiry(pressed, state.current) == chosen
                    if (shownExpiry && draft.canSave(pressed, state.current, zone)) save(draft.status(pressed, state.current, zone))
                    else checks++
                }
            }
        }
    }
}

private val StatusExpiry.fallback: String
    get() = when (this) {
        StatusExpiry.Keep -> "現在の期限を維持"
        StatusExpiry.HalfHour -> "30分後"
        StatusExpiry.Hour -> "1時間後"
        StatusExpiry.Today -> "今日の終わり"
        StatusExpiry.Custom -> "日時を指定"
        StatusExpiry.Never -> "自動で解除しない"
    }

@Composable
private fun StatusTextField(value: String, colors: AndroidColors, modifier: Modifier, readOnly: Boolean, change: (String) -> Unit) {
    val label = androidLabel("userStatus.status", "ステータス")
    val hint = androidLabel("userStatus.placeholder", "今何をしていますか？")
    val shape = RoundedCornerShape(UserStatusDesign.fieldCorner)
    BasicTextField(value, change,
        modifier.heightIn(min = AndroidControlSize.target).background(colors.inputSurface, shape).sheetControlBorder(shape)
            .padding(horizontal = PopupDesign.gap).semantics { contentDescription = label },
        readOnly = readOnly, singleLine = true,
        textStyle = LocalTextStyle.current.copy(color = colors.inputText, fontSize = 16.sp), cursorBrush = SolidColor(colors.inputText),
        decorationBox = { field ->
            Box(Modifier.heightIn(min = AndroidControlSize.target), contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty()) Text(hint, color = colors.inputHint, fontSize = 16.sp, maxLines = 1)
                field()
            }
        })
}

/** ステータスの絵文字・本文（なければ「未設定」）と期限。メンバーの詳細と、競合後の今のステータスで使う。 */
@Composable
private fun StatusSummary(status: UserStatus?, now: Long, colors: AndroidColors) {
    val shown = status?.takeUnless { it.isEmpty }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
        if (shown != null && shown.emoji.isNotEmpty()) StatusEmoji(shown.emoji, UserStatusDesign.detailEmoji, colors.foreground)
        val text = shown?.text.orEmpty()
        if (text.isNotEmpty() || shown == null || shown.emoji.isEmpty()) {
            Text(text.ifEmpty { androidLabel("userStatus.unset", "未設定") }, Modifier.weight(1f, fill = false),
                color = if (text.isEmpty()) colors.secondary else colors.foreground, fontSize = 16.sp,
                fontWeight = if (text.isEmpty()) AndroidWeights.body else AndroidWeights.label)
        }
    }
    shown?.expiresAt?.let { expiresAt ->
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
            UiGlyph(UiIcon.Calendar, colors.secondary, AndroidControlSize.inlineIcon)
            Text(statusUntilLabel(expiresAt, now), color = colors.secondary, fontSize = UserStatusDesign.noteSize)
        }
    }
}

/** メンバーの詳細のステータスが、名簿から分かったか。 */
enum class MemberStatusLoad { Known, Loading, Failed }

/**
 * メンバーの詳細。ステータスは名簿の値（名簿にいない相手は読んだ値）を示す。[timeZone] があれば、その相手の現地時刻を
 * 添える（未設定・読めていなければ行を出さない）。
 */
@Composable
fun UserDetailSheet(
    name: String, handle: String?, avatar: String?, status: UserStatus?, colors: AndroidColors, dismiss: () -> Unit,
    now: Long = System.currentTimeMillis(), remove: (() -> Unit)? = null,
    /** アバターに在席のランプを重ねる相手。[presenceChannelId] は相手を表示しているチャンネル。 */
    userId: String = "", presenceChannelId: String? = null,
    /** 名簿から相手のステータスが分かったか。分かるまでは「未設定」と区別して、読み込み中か再読み込みを示す。 */
    load: MemberStatusLoad = MemberStatusLoad.Known, retry: () -> Unit = {},
    timeZone: String? = null, clock: () -> Long = System::currentTimeMillis, visible: Boolean = true,
    /** 名簿のステータスを先に示し、タイムゾーンだけを読んでいる間の状態。失敗なら [retry] で読み直す。 */
    zoneLoad: MemberStatusLoad = MemberStatusLoad.Known,
) {
    ActionSheet(colors, dismiss, Modifier.testTag("user-detail")) {
        // 文字の拡大や低い画面でも、全文・期限・末尾の削除まで届くようにスクロールさせる（編集シートと同じ）。
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = PopupDesign.inset).padding(bottom = PopupDesign.inset),
            verticalArrangement = Arrangement.spacedBy(PopupDesign.inset),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PopupDesign.gap)) {
                TimelineAvatar(name, avatar, colors, size = UserStatusDesign.detailAvatar, presenceUserId = userId,
                    presenceChannelId = presenceChannelId)
                Column(Modifier.weight(1f)) {
                    Text(name, Modifier.semantics { heading() }, color = colors.foreground, fontSize = UserStatusDesign.detailNameSize,
                        fontWeight = AndroidWeights.emphasis, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    if (!handle.isNullOrEmpty()) Text(handle, color = colors.secondary, fontSize = 14.sp, maxLines = 1,
                        overflow = TextOverflow.Ellipsis)
                }
            }
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(UserStatusDesign.cardCorner)).background(colors.inputSurface)
                    .padding(UserStatusDesign.cardInset).semantics(mergeDescendants = true) {},
                verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap),
            ) {
                Text(androidLabel("userStatus.status", "ステータス"), color = colors.secondary, fontSize = UserStatusDesign.noteSize)
                when (load) {
                    MemberStatusLoad.Known -> StatusSummary(status, now, colors)
                    MemberStatusLoad.Loading -> Text(androidLabel("common.loading", "読み込み中…"), Modifier.testTag("user-detail-loading"),
                        color = colors.secondary, fontSize = 16.sp)
                    MemberStatusLoad.Failed -> Text(androidLabel("userStatus.loadFailed", "ステータスを読み込めませんでした。"),
                        Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.secondary, fontSize = 16.sp)
                }
            }
            if (zoneLoad != MemberStatusLoad.Known) PendingLocalTime(zoneLoad == MemberStatusLoad.Failed, colors)
            else if (timeZone != null) MemberLocalTime(timeZone, colors, clock, visible)
            if (load == MemberStatusLoad.Failed || zoneLoad == MemberStatusLoad.Failed) Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                TextAction(androidLabel("dms.reload", "再読み込み"), colors, style = TextActionStyle.Outlined,
                    icon = UiIcon.Refresh, click = retry)
            }
            if (remove != null) Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                TextAction(androidLabel("android.members.removeTitle", "チャンネルから削除"), colors,
                    style = TextActionStyle.Destructive, icon = UiIcon.Delete, click = remove)
            }
        }
    }
}

/**
 * 「日時を指定」で選んだ現地日時 [local] の時刻。夏時間の終わりで同じ現地時刻が 2 回あるときは、[now] より後になる
 * 方（なければ後の方）を使う（標準時に戻った後の 1:10 に当日の 1:30 を選んだら、20 分後の 1:30）。夏時間の始まりで
 * 存在しない時刻は、その分だけ後にずらす。
 */
internal fun customExpiryAt(local: java.time.LocalDateTime, zone: ZoneId, now: Long): Long {
    val times = zone.rules.getValidOffsets(local).map { local.toInstant(it).toEpochMilli() }.sorted()
    return times.firstOrNull { it > now } ?: times.lastOrNull() ?: local.atZone(zone).toInstant().toEpochMilli()
}

/** 「日時を指定」の初期値。[now] の、端末の現地時刻 [zone] での次の正時（1時間以内）。 */
private fun nextWholeHour(now: Long, zone: ZoneId): Long =
    Instant.ofEpochMilli(now).atZone(zone).truncatedTo(java.time.temporal.ChronoUnit.HOURS).plusHours(1).toInstant().toEpochMilli()

/**
 * 「日時を指定」の選択。Material の日付の選択（今日以降）の後に時刻の選択を出し、端末の現地日時 [zone] から求めた時刻を
 * [pick] に渡す。[now] は開いた時刻（選べる最初の日付）、[clock] は決定を押した時刻を返す。過去の時刻を選んだ場合は、
 * 編集で保存できないことを示す（docs/user-status.md）。
 */
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun StatusDateTimePicker(initial: Long, now: Long, clock: () -> Long, zone: ZoneId, colors: AndroidColors, dismiss: () -> Unit, pick: (Long) -> Unit) {
    val start = remember(initial, zone) { Instant.ofEpochMilli(initial).atZone(zone) }
    val today = remember(now, zone) { Instant.ofEpochMilli(now).atZone(zone).toLocalDate() }
    var day by remember { mutableStateOf<java.time.LocalDate?>(null) }
    val title = androidLabel("userStatus.custom", "日時を指定")
    val chosen = day
    if (chosen == null) {
        // Material の日付の選択は UTC の 0 時で日付を表す。
        val dates = remember(today) {
            object : androidx.compose.material3.SelectableDates {
                override fun isSelectableDate(utcTimeMillis: Long) =
                    !Instant.ofEpochMilli(utcTimeMillis).atZone(java.time.ZoneOffset.UTC).toLocalDate().isBefore(today)
                override fun isSelectableYear(year: Int) = year >= today.year
            }
        }
        val picker = androidx.compose.material3.rememberDatePickerState(
            initialSelectedDateMillis = start.toLocalDate().atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli(),
            selectableDates = dates,
        )
        val palette = androidx.compose.material3.DatePickerDefaults.colors(
            containerColor = colors.background, selectedDayContainerColor = colors.accent,
            selectedDayContentColor = Color.Black,
            todayContentColor = colors.reactionSelectedBoundary, todayDateBorderColor = colors.reactionSelectedBoundary,
        )
        androidx.compose.material3.DatePickerDialog(
            onDismissRequest = dismiss,
            shape = PopupDesign.shape,
            modifier = Modifier.border(PopupDesign.border(colors), PopupDesign.shape).testTag("user-status-custom-date"),
            colors = palette,
            confirmButton = {
                // 初期値に過ぎた日付が入っても、今日より前の日付では進めない。
                val selected = picker.selectedDateMillis?.let { Instant.ofEpochMilli(it).atZone(java.time.ZoneOffset.UTC).toLocalDate() }
                TextAction(androidLabel("common.ok", "OK"), colors, selected != null && !selected.isBefore(today), icon = UiIcon.Check) {
                    day = selected?.takeUnless { it.isBefore(today) }
                }
            },
            dismissButton = {
                TextAction(androidLabel("common.cancel", "キャンセル"), colors, style = TextActionStyle.Neutral,
                    icon = UiIcon.Close, click = dismiss)
            },
        ) {
            DialogScrim(colors)
            // ダイアログは自分の LocalConfiguration・LocalContext を持つので、見出しと読み上げの説明のために中でも渡す。
            ProvideAppLocale {
                androidx.compose.material3.DatePicker(picker, colors = palette,
                    title = { Text(title, Modifier.padding(start = PopupDesign.inset, top = PopupDesign.inset)) })
            }
        }
    } else {
        val context = androidx.compose.ui.platform.LocalContext.current
        val time = androidx.compose.material3.rememberTimePickerState(start.hour, start.minute,
            android.text.format.DateFormat.is24HourFormat(context))
        val palette = androidx.compose.material3.TimePickerDefaults.colors(
            containerColor = colors.background, clockDialColor = colors.inputSurface, selectorColor = colors.accent,
            clockDialSelectedContentColor = Color.Black, clockDialUnselectedContentColor = colors.foreground,
            timeSelectorSelectedContainerColor = colors.accent, timeSelectorSelectedContentColor = Color.Black,
            timeSelectorUnselectedContainerColor = colors.inputSurface, timeSelectorUnselectedContentColor = colors.foreground,
            periodSelectorSelectedContainerColor = colors.accent, periodSelectorSelectedContentColor = Color.Black,
            periodSelectorUnselectedContentColor = colors.foreground, periodSelectorBorderColor = colors.inputBoundary,
        )
        ZooDialog(colors, dismiss, title = { Text(title) }, text = {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                ProvideAppLocale {
                    androidx.compose.material3.TimePicker(time, Modifier.testTag("user-status-custom-time"), colors = palette)
                }
            }
        }, dismissButton = {
            DialogAction(androidLabel("common.cancel", "キャンセル"), UiIcon.Close, click = dismiss)
        }) {
            DialogAction(androidLabel("common.ok", "OK"), UiIcon.Check) {
                // 重なる時刻のどちらを使うかは、開いた時刻ではなく決定を押した時刻で決める。
                pick(customExpiryAt(chosen.atTime(time.hour, time.minute), zone, clock()))
            }
        }
    }
}
