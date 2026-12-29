package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import java.time.ZoneId
import zoo.zoneClock

private val regionZone = Regex("^(Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)/.+")

/**
 * 手動で選べるタイムゾーン（地域の IANA 名と UTC）。サーバーが拒む固定オフセット（`Etc/GMT-9`）や旧来の別名
 * （`SystemV/…`、`US/…`）は出さない。並びは [current]（今の値）、UTC、名前の順（Web と同じ）。
 */
fun timeZoneChoices(current: String, available: Set<String> = ZoneId.getAvailableZoneIds()): List<String> =
    (listOf(current, "UTC") + available.filter { regionZone.matches(it) }.sorted()).distinct()

/** 検索語に合うタイムゾーン。大文字・小文字と、`_` と空白を区別しない。 */
fun filterTimeZones(zones: List<String>, query: String): List<String> {
    val words = query.trim().lowercase().replace('_', ' ')
    if (words.isEmpty()) return zones
    return zones.filter { it.lowercase().replace('_', ' ').contains(words) }
}

/**
 * 「設定 → アカウントとプロフィール」で、手動のタイムゾーンを選ぶシート。[current] を選択中にして先頭に置く。
 * 選んだらすぐに閉じ、保存は呼び出し元が行う。[enabled] が false（保存中・オフライン）の間は選べない。
 */
@Composable
fun TimeZonePickerSheet(
    current: String, colors: AndroidColors, enabled: Boolean, choose: (String) -> Unit, dismiss: () -> Unit,
    now: Long = remember { System.currentTimeMillis() }, zones: List<String> = remember(current) { timeZoneChoices(current) },
) {
    val title = androidLabel("userStatus.zone", "タイムゾーン")
    var query by remember { mutableStateOf("") }
    val shown = remember(zones, query) { filterTimeZones(zones, query) }
    val list = rememberLazyListState()
    // 絞り込みを変えたら、一覧の先頭から見せる（下までスクロールしてから検索しても、合う行を隠さない）。
    LaunchedEffect(query) { list.requestScrollToItem(0) }
    SelectionSheet(colors, dismiss, Modifier.semantics { paneTitle = title }.testTag("time-zone-picker"), maxWidth = Dp.Unspecified) { finish ->
        Column(Modifier.fillMaxWidth().padding(horizontal = PopupDesign.inset),
            verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
            Text(title, Modifier.semantics { heading() }, color = colors.foreground, fontSize = PopupDesign.titleSize,
                fontWeight = AndroidWeights.emphasis)
            SearchInput(query, { query = it }, androidLabel("android.settings.timeZoneSearch", "タイムゾーンを検索"), colors)
        }
        if (shown.isEmpty()) Text(androidLabel("globalSearch.filters.noMatches", "見つかりません"),
            Modifier.fillMaxWidth().padding(PopupDesign.inset), color = colors.secondary)
        LazyColumn(Modifier.fillMaxWidth().selectableGroup(), state = list,
            contentPadding = PaddingValues(start = PopupDesign.inset, end = PopupDesign.inset, top = PopupDesign.actionGap,
                bottom = PopupDesign.inset)) {
            items(shown, key = { it }) { zone ->
                val chosen = zone == current
                val offset = remember(zone, now) { zoneClock(now, zone)?.offset.orEmpty() }
                Row(
                    Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                        .clip(RoundedCornerShape(UserStatusDesign.fieldCorner))
                        .then(if (chosen) Modifier.background(colors.mentionBackground) else Modifier)
                        .selectable(chosen, enabled = enabled, role = Role.RadioButton) { finish { choose(zone) } }
                        .padding(horizontal = PopupDesign.gap),
                    horizontalArrangement = Arrangement.spacedBy(PopupDesign.actionGap),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(AndroidControlSize.inlineIcon)) {
                        if (chosen) UiGlyph(UiIcon.Check, colors.foreground, AndroidControlSize.inlineIcon)
                    }
                    Text(zone, Modifier.weight(1f), color = if (enabled) colors.foreground else colors.secondary,
                        fontWeight = if (chosen) AndroidWeights.emphasis else AndroidWeights.label,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Text(offset, color = colors.secondary, fontSize = UserStatusDesign.noteSize, maxLines = 1)
                }
            }
        }
    }
}
