package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign

@Composable
private fun TopPageAction(icon: UiIcon, label: String, colors: AndroidColors, onClick: () -> Unit) {
    IconButton(onClick, Modifier.size(AndroidControlSize.target).semantics { contentDescription = label }) {
        UiGlyph(icon, colors.foreground, AndroidControlSize.compactIcon)
    }
}

@Composable
private fun TopPageControls(
    selected: Int,
    colors: AndroidColors,
    tabs: @Composable () -> Unit,
    actions: @Composable () -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxWidth().background(colors.background)) {
        val narrow = maxWidth < OmikujiDesign.narrowTopControlsWidth *
            LocalDensity.current.fontScale.coerceAtLeast(1f)
        val hasOmikuji = LocalOmikujiAction.current != null
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().padding(end = PageHeaderDesign.actionInset),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (selected >= 0) {
                    PrimaryTabRow(
                        selectedTabIndex = selected,
                        modifier = Modifier.weight(1f),
                        containerColor = colors.background,
                        contentColor = colors.foreground,
                        divider = {},
                        tabs = tabs,
                    )
                }
                actions()
                if (!(narrow && hasOmikuji)) OmikujiHeaderAction(colors)
            }
            if (narrow && hasOmikuji) {
                Row(
                    Modifier.fillMaxWidth().padding(end = PageHeaderDesign.actionInset),
                    horizontalArrangement = Arrangement.End,
                ) {
                    OmikujiHeaderAction(colors)
                }
            }
        }
    }
}

@Composable
private fun TopPageTab(
    title: String, selected: Boolean, colors: AndroidColors, modifier: Modifier = Modifier,
    enabled: Boolean = true, onClick: () -> Unit,
) {
    Tab(
        selected = selected,
        onClick = onClick,
        modifier = modifier.heightIn(min = AndroidControlSize.target),
        enabled = enabled,
        unselectedContentColor = colors.secondary,
    ) {
        Text(title, Modifier.fillMaxWidth(), style = MaterialTheme.typography.labelLarge.copy(lineBreak = LineBreak.Heading),
            textAlign = TextAlign.Center,
            fontWeight = if (selected) AndroidWeights.emphasis else AndroidWeights.label)
    }
}

private val timelines = listOf("home" to "ホーム", "local" to "ローカル", "social" to "ソーシャル")
val homeTimelineIds = timelines.map { it.first }

@Composable
fun HomeControls(
    timeline: String?, openZap: (() -> Unit)?, colors: AndroidColors,
    onSelect: (String) -> Unit, dispatch: (AndroidUiAction) -> Unit,
) {
    TopPageControls(homeTimelineIds.indexOf(timeline), colors, tabs = {
        timelines.forEach { (id, title) ->
            TopPageTab(androidLabel("home.timelineLabels.$id", title), id == timeline, colors) {
                onSelect(id)
            }
        }
    }) {
        TopPageAction(UiIcon.Search, androidLabel("home.userSearch", "ユーザーを検索"), colors) {
            dispatch(AndroidUiAction.OpenSetting("people"))
        }
        openZap?.let { TopPageAction(UiIcon.Zap, "ZAP", colors, it) }
    }
}

@Composable
fun ChannelControls(
    filter: ChannelListFilter, availableFilters: List<ChannelListFilter>, colors: AndroidColors,
    onSelect: (ChannelListFilter) -> Unit, dispatch: (AndroidUiAction) -> Unit,
) {
    TopPageControls(filter.ordinal, colors, tabs = {
        ChannelListFilter.entries.forEach { option ->
            val label = when (option) {
                ChannelListFilter.All -> androidLabel("notifications.filterAll", "すべて")
                ChannelListFilter.Unread -> androidLabel("notifications.unreadStatus", "未読")
                ChannelListFilter.JoinedThreads -> androidLabel("android.channels.joinedThreads", "スレッド")
            }
            val tag = if (option == ChannelListFilter.Unread) "channel-unread-only" else "channel-filter-${option.name}"
            TopPageTab(label, filter == option, colors, Modifier.testTag(tag), enabled = option in availableFilters) {
                onSelect(option)
            }
        }
    }) {
        TopPageAction(UiIcon.Search, androidLabel("channels.browseTitle", "チャンネルを探す"), colors) {
            dispatch(AndroidUiAction.Browse)
        }
        TopPageAction(UiIcon.Add, androidLabel("channels.createTitle", "チャンネルを作成"), colors) {
            dispatch(AndroidUiAction.CreateChannel)
        }
    }
}
