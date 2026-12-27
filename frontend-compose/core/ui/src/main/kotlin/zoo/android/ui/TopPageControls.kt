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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign

@Composable
internal fun TopPageAction(icon: UiIcon, label: String, colors: AndroidColors, onClick: () -> Unit) {
    IconButton(onClick, Modifier.size(AndroidControlSize.target).semantics { contentDescription = label }) {
        UiGlyph(icon, colors.foreground)
    }
}

private val timelines = listOf("home" to "ホーム", "local" to "ローカル", "social" to "ソーシャル")

@Composable
internal fun HomeControls(
    timeline: String?, openZap: (() -> Unit)?, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().background(colors.background).padding(end = PageHeaderDesign.actionInset),
        horizontalArrangement = Arrangement.End,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val selected = timelines.indexOfFirst { it.first == timeline }
        if (selected >= 0) {
            PrimaryTabRow(
                selectedTabIndex = selected,
                modifier = Modifier.weight(1f),
                containerColor = colors.background,
                contentColor = colors.foreground,
                divider = {},
            ) {
                timelines.forEach { (id, title) ->
                    Tab(
                        selected = id == timeline,
                        onClick = { dispatch(AndroidUiAction.SelectTimeline(id)) },
                        modifier = Modifier.heightIn(min = AndroidControlSize.target),
                        unselectedContentColor = colors.secondary,
                    ) {
                        Text(androidLabel("home.timelineLabels.$id", title), style = MaterialTheme.typography.labelLarge,
                            textAlign = TextAlign.Center,
                            fontWeight = if (id == timeline) AndroidWeights.emphasis else AndroidWeights.label)
                    }
                }
            }
        }
        TopPageAction(UiIcon.Search, androidLabel("home.userSearch", "ユーザーを検索"), colors) {
            dispatch(AndroidUiAction.OpenSetting("people"))
        }
        openZap?.let { TopPageAction(UiIcon.Zap, "ZAP", colors, it) }
    }
}
